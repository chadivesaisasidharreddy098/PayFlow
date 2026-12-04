/**
 * PayFlow FinTech API — Node.js Native Test Suite (node --test)
 * Exercises real HTTP endpoints against the exported app handler, plus MySqlStore SQL/locking verification.
 */

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { EventEmitter } = require('node:events');
const { createApp } = require('../src/app');
const { MemoryStore, IDEMPOTENCY_TTL_MS } = require('../src/db/memoryStore');
const { MySqlStore } = require('../src/db/mysqlDriver');
const { signJwt } = require('../src/auth/jwt');
const {
  computeUserBaseline,
  countRecentTransfers,
  evaluateTransferRisk
} = require('../src/fraud/fraudEngine');
const { calculateGstSplit, generateGstInvoicePdf } = require('../src/invoices/gstInvoice');
const {
  parseReconciliationCsv,
  reconcileTransactions
} = require('../src/reconciliation/reconcileEngine');
const { computeRoundUpDelta } = require('../src/vaults/vaultEngine');
const { computeGreedySettlement } = require('../src/groups/splitEngine');
const { startLockScheduler } = require('../src/locks/lockScheduler');

function startTestServer(app) {
  return new Promise((resolve) => {
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      resolve({
        server,
        baseUrl: `http://127.0.0.1:${addr.port}`,
        close: () => new Promise((res) => server.close(res))
      });
    });
  });
}

async function httpReq(baseUrl, method, path, { headers = {}, body = null } = {}) {
  const isRawString = typeof body === 'string';
  const res = await fetch(`${baseUrl}${path}`, {
    method,
    headers: {
      ...(isRawString ? {} : { 'Content-Type': 'application/json' }),
      ...headers
    },
    body: isRawString ? body : (body !== null ? JSON.stringify(body) : undefined)
  });
  const buf = Buffer.from(await res.arrayBuffer());
  const text = buf.toString('utf8');
  let json = null;
  try {
    json = JSON.parse(text);
  } catch (_) {}
  return { status: res.status, headers: res.headers, body: json, text, buffer: buf };
}

test('1. JWT Authentication & Role-Based Access Control (customer, merchant, compliance)', async (t) => {
  const store = new MemoryStore();
  const app = createApp({ store });
  const srv = await startTestServer(app);
  t.after(() => srv.close());

  const login = async (username, password) => {
    const res = await httpReq(srv.baseUrl, 'POST', '/api/v1/auth/login', {
      body: { username, password }
    });
    assert.equal(res.status, 200);
    return res.body.data.accessToken;
  };

  const customer1Token = await login('saisasidhar', 'Password#2026');
  const customer2Token = await login('priyasharma', 'Password#2026');
  const merchantToken = await login('merchant_aws', 'Password#2026');
  const complianceToken = await login('compliance_officer', 'Password#2026');

  await t.test('rejects unauthenticated access to all wallet, transfer, and payment routes with 401', async () => {
    const endpoints = [
      ['GET', '/api/v1/wallets'],
      ['GET', '/api/v1/wallets/201'],
      ['POST', '/api/v1/wallets/201/deposit', { amount: 100 }],
      ['POST', '/api/v1/wallets/201/withdraw', { amount: 100 }],
      ['POST', '/api/v1/wallets/201/status', { status: 'BLOCKED' }],
      ['POST', '/api/v1/transfers', { sourceWalletId: 201, targetWalletId: 202, amount: 100 }],
      ['POST', '/api/v1/payments/charge', { walletId: 201, amount: 100 }],
      ['POST', '/api/v1/payments/refund', { paymentRef: 'PAY-SEED-1003', amount: 100 }],
      ['GET', '/api/v1/transactions'],
      ['GET', '/api/v1/fraud/radar'],
      ['GET', '/api/v1/sms']
    ];

    for (const [method, path, body] of endpoints) {
      const res = await httpReq(srv.baseUrl, method, path, {
        headers: { 'Idempotency-Key': 'unauth-key' },
        body: body || null
      });
      assert.equal(res.status, 401, `Expected 401 for ${method} ${path}, got ${res.status}`);
    }
  });

  await t.test('rejects tampered and expired JWT tokens', async () => {
    const tampered = customer1Token.slice(0, -4) + 'AAAA';
    const r1 = await httpReq(srv.baseUrl, 'GET', '/api/v1/wallets/201', {
      headers: { Authorization: `Bearer ${tampered}` }
    });
    assert.equal(r1.status, 401);

    const expired = signJwt({ userId: 3, customerId: 101, role: 'customer' }, { expiresIn: -60 });
    const r2 = await httpReq(srv.baseUrl, 'GET', '/api/v1/wallets/201', {
      headers: { Authorization: `Bearer ${expired}` }
    });
    assert.equal(r2.status, 401);
  });

  await t.test('enforces customer ownership (BOLA) and forbids admin/merchant routes for customers', async () => {
    const r1 = await httpReq(srv.baseUrl, 'GET', '/api/v1/wallets/202', {
      headers: { Authorization: `Bearer ${customer1Token}` }
    });
    assert.equal(r1.status, 403);

    const r2 = await httpReq(srv.baseUrl, 'POST', '/api/v1/transfers', {
      headers: { Authorization: `Bearer ${customer1Token}`, 'Idempotency-Key': 'bola-1' },
      body: { sourceWalletId: 202, targetWalletId: 201, amount: 100 }
    });
    assert.equal(r2.status, 403);

    const r3 = await httpReq(srv.baseUrl, 'POST', '/api/v1/wallets/201/status', {
      headers: { Authorization: `Bearer ${customer1Token}` },
      body: { status: 'BLOCKED' }
    });
    assert.equal(r3.status, 403);

    const r4 = await httpReq(srv.baseUrl, 'POST', '/api/v1/payments/refund', {
      headers: { Authorization: `Bearer ${customer1Token}`, 'Idempotency-Key': 'cust-ref-1' },
      body: { paymentRef: 'PAY-SEED-1003', amount: 100 }
    });
    assert.equal(r4.status, 403);

    const r5 = await httpReq(srv.baseUrl, 'GET', '/api/v1/fraud/radar', {
      headers: { Authorization: `Bearer ${customer1Token}` }
    });
    assert.equal(r5.status, 403);
  });

  await t.test('enforces merchant and compliance role permissions accurately', async () => {
    // Merchant cannot read wallets or initiate P2P transfers
    const mw = await httpReq(srv.baseUrl, 'GET', '/api/v1/wallets', {
      headers: { Authorization: `Bearer ${merchantToken}` }
    });
    assert.equal(mw.status, 403);

    const mt = await httpReq(srv.baseUrl, 'POST', '/api/v1/transfers', {
      headers: { Authorization: `Bearer ${merchantToken}`, 'Idempotency-Key': 'm-xfer' },
      body: { sourceWalletId: 201, targetWalletId: 202, amount: 100 }
    });
    assert.equal(mt.status, 403);

    // Merchant can charge and refund
    const mc = await httpReq(srv.baseUrl, 'POST', '/api/v1/payments/charge', {
      headers: { Authorization: `Bearer ${merchantToken}`, 'Idempotency-Key': 'm-chg-1' },
      body: { walletId: 201, amount: 1000, merchant: 'AWS Cloud Infrastructure' }
    });
    assert.equal(mc.status, 200);

    // Compliance can list all wallets, freeze/unfreeze, resolve fraud, and refund, but not initiate customer transfers
    const cw = await httpReq(srv.baseUrl, 'GET', '/api/v1/wallets', {
      headers: { Authorization: `Bearer ${complianceToken}` }
    });
    assert.equal(cw.status, 200);
    assert.ok(cw.body.data.length >= 4);

    const ct = await httpReq(srv.baseUrl, 'POST', '/api/v1/transfers', {
      headers: { Authorization: `Bearer ${complianceToken}`, 'Idempotency-Key': 'c-xfer' },
      body: { sourceWalletId: 201, targetWalletId: 202, amount: 100 }
    });
    assert.equal(ct.status, 403);

    const cf = await httpReq(srv.baseUrl, 'POST', '/api/v1/wallets/202/status', {
      headers: { Authorization: `Bearer ${complianceToken}` },
      body: { status: 'FROZEN' }
    });
    assert.equal(cf.status, 200);
    assert.equal(cf.body.data.status, 'FROZEN');

    // Also verify customer2 cannot transfer while frozen
    const frozenXfer = await httpReq(srv.baseUrl, 'POST', '/api/v1/transfers', {
      headers: { Authorization: `Bearer ${customer2Token}`, 'Idempotency-Key': 'frozen-xfer' },
      body: { sourceWalletId: 202, targetWalletId: 201, amount: 100 }
    });
    assert.equal(frozenXfer.status, 403);
  });
});

test('2. Idempotency-Key enforcement, 24h storage, replay, conflict & expiration', async (t) => {
  let nowMs = 1_796_200_000_000;
  const store = new MemoryStore({ now: () => nowMs });
  const app = createApp({ store });
  const srv = await startTestServer(app);
  t.after(() => srv.close());

  const loginRes = await httpReq(srv.baseUrl, 'POST', '/api/v1/auth/login', {
    body: { username: 'saisasidhar', password: 'Password#2026' }
  });
  const token = loginRes.body.data.accessToken;

  const merchRes = await httpReq(srv.baseUrl, 'POST', '/api/v1/auth/login', {
    body: { username: 'merchant_aws', password: 'Password#2026' }
  });
  const merchantToken = merchRes.body.data.accessToken;

  await t.test('rejects missing Idempotency-Key on /transfers, /payments/charge, /payments/refund', async () => {
    const r1 = await httpReq(srv.baseUrl, 'POST', '/api/v1/transfers', {
      headers: { Authorization: `Bearer ${token}` },
      body: { sourceWalletId: 201, targetWalletId: 202, amount: 500 }
    });
    assert.equal(r1.status, 400);
    assert.equal(r1.body.errorCode, 'MISSING_IDEMPOTENCY_KEY');

    const r2 = await httpReq(srv.baseUrl, 'POST', '/api/v1/payments/charge', {
      headers: { Authorization: `Bearer ${token}` },
      body: { walletId: 201, amount: 500 }
    });
    assert.equal(r2.status, 400);

    const r3 = await httpReq(srv.baseUrl, 'POST', '/api/v1/payments/refund', {
      headers: { Authorization: `Bearer ${merchantToken}` },
      body: { paymentRef: 'PAY-SEED-1003', amount: 500 }
    });
    assert.equal(r3.status, 400);
  });

  await t.test('replays exact stored response and prevents double execution on /transfers, /charge, /refund', async () => {
    const start201 = (await store.getWalletById(201)).balance;
    const start202 = (await store.getWalletById(202)).balance;

    // Transfer replay
    const x1 = await httpReq(srv.baseUrl, 'POST', '/api/v1/transfers', {
      headers: { Authorization: `Bearer ${token}`, 'Idempotency-Key': 'replay-xfer-1' },
      body: { sourceWalletId: 201, targetWalletId: 202, amount: 5000 }
    });
    const x2 = await httpReq(srv.baseUrl, 'POST', '/api/v1/transfers', {
      headers: { Authorization: `Bearer ${token}`, 'Idempotency-Key': 'replay-xfer-1' },
      body: { sourceWalletId: 201, targetWalletId: 202, amount: 5000 }
    });
    assert.equal(x1.status, 200);
    assert.equal(x1.headers.get('idempotent-replayed'), 'false');
    assert.equal(x2.status, 200);
    assert.equal(x2.headers.get('idempotent-replayed'), 'true');
    assert.equal(x2.body.transaction.ref, x1.body.transaction.ref);
    assert.equal((await store.getWalletById(201)).balance, start201 - 5000);
    assert.equal((await store.getWalletById(202)).balance, start202 + 5000);

    // Payload mismatch conflict (409)
    const conflict = await httpReq(srv.baseUrl, 'POST', '/api/v1/transfers', {
      headers: { Authorization: `Bearer ${token}`, 'Idempotency-Key': 'replay-xfer-1' },
      body: { sourceWalletId: 201, targetWalletId: 202, amount: 9000 }
    });
    assert.equal(conflict.status, 409);

    // Charge replay
    const c1 = await httpReq(srv.baseUrl, 'POST', '/api/v1/payments/charge', {
      headers: { Authorization: `Bearer ${token}`, 'Idempotency-Key': 'replay-chg-1' },
      body: { walletId: 201, amount: 2000, merchant: 'AWS Cloud Infrastructure' }
    });
    const c2 = await httpReq(srv.baseUrl, 'POST', '/api/v1/payments/charge', {
      headers: { Authorization: `Bearer ${token}`, 'Idempotency-Key': 'replay-chg-1' },
      body: { walletId: 201, amount: 2000, merchant: 'AWS Cloud Infrastructure' }
    });
    assert.equal(c1.status, 200);
    assert.equal(c2.headers.get('idempotent-replayed'), 'true');
    assert.equal(c2.body.payment.paymentRef, c1.body.payment.paymentRef);
    assert.equal((await store.getWalletById(201)).balance, start201 - 5000 - 2000);

    // Refund replay
    const paymentRef = c1.body.payment.paymentRef;
    const f1 = await httpReq(srv.baseUrl, 'POST', '/api/v1/payments/refund', {
      headers: { Authorization: `Bearer ${merchantToken}`, 'Idempotency-Key': 'replay-rfd-1' },
      body: { paymentRef, amount: 1500 }
    });
    const f2 = await httpReq(srv.baseUrl, 'POST', '/api/v1/payments/refund', {
      headers: { Authorization: `Bearer ${merchantToken}`, 'Idempotency-Key': 'replay-rfd-1' },
      body: { paymentRef, amount: 1500 }
    });
    assert.equal(f1.status, 200);
    assert.equal(f2.headers.get('idempotent-replayed'), 'true');
    assert.equal((await store.getWalletById(201)).balance, start201 - 5000 - 2000 + 1500);

    // Over-refund guard
    const over = await httpReq(srv.baseUrl, 'POST', '/api/v1/payments/refund', {
      headers: { Authorization: `Bearer ${merchantToken}`, 'Idempotency-Key': 'over-rfd-1' },
      body: { paymentRef, amount: 1000 }
    });
    assert.equal(over.status, 400);
  });

  await t.test('expires stored idempotency records after 24 hours', async () => {
    const first = await httpReq(srv.baseUrl, 'POST', '/api/v1/transfers', {
      headers: { Authorization: `Bearer ${token}`, 'Idempotency-Key': 'ttl-24h' },
      body: { sourceWalletId: 201, targetWalletId: 202, amount: 100 }
    });
    assert.equal(first.status, 200);
    assert.equal(first.headers.get('idempotent-replayed'), 'false');

    // Within 24h window -> replayed
    nowMs += IDEMPOTENCY_TTL_MS - 60_000;
    const withinWindow = await httpReq(srv.baseUrl, 'POST', '/api/v1/transfers', {
      headers: { Authorization: `Bearer ${token}`, 'Idempotency-Key': 'ttl-24h' },
      body: { sourceWalletId: 201, targetWalletId: 202, amount: 100 }
    });
    assert.equal(withinWindow.headers.get('idempotent-replayed'), 'true');

    // Past 24h window -> re-executed
    nowMs += 120_000;
    const expired = await httpReq(srv.baseUrl, 'POST', '/api/v1/transfers', {
      headers: { Authorization: `Bearer ${token}`, 'Idempotency-Key': 'ttl-24h' },
      body: { sourceWalletId: 201, targetWalletId: 202, amount: 100 }
    });
    assert.equal(expired.headers.get('idempotent-replayed'), 'false');
    assert.notEqual(expired.body.transaction.ref, first.body.transaction.ref);
  });
});

test('3. Transactional Transfers, Ascending SELECT ... FOR UPDATE Locking & Negative/Safety Guards', async (t) => {
  const store = new MemoryStore();
  const app = createApp({ store });
  const srv = await startTestServer(app);
  t.after(() => srv.close());

  const login = async (username) => {
    const r = await httpReq(srv.baseUrl, 'POST', '/api/v1/auth/login', {
      body: { username, password: 'Password#2026' }
    });
    return r.body.data.accessToken;
  };

  const t1 = await login('saisasidhar');
  const t2 = await login('priyasharma');

  await t.test('locks wallets in ascending ID order (201 then 202) when transferring 202 -> 201', async () => {
    store.lockAcquisitionLog = [];
    const res = await httpReq(srv.baseUrl, 'POST', '/api/v1/transfers', {
      headers: { Authorization: `Bearer ${t2}`, 'Idempotency-Key': 'asc-lock-1' },
      body: { sourceWalletId: 202, targetWalletId: 201, amount: 2500 }
    });
    assert.equal(res.status, 200);
    assert.deepEqual(store.lockAcquisitionLog.map((e) => e.walletId), [201, 202]);
    assert.equal(res.body.transaction.type, 'TRANSFER_DEBIT');
    assert.equal(res.body.creditTransaction.type, 'TRANSFER_CREDIT');
  });

  await t.test('executes concurrent opposing transfers without deadlock and conserves total balance', async () => {
    const startSum = (await store.getWalletById(201)).balance + (await store.getWalletById(202)).balance;

    const [r1, r2] = await Promise.all([
      httpReq(srv.baseUrl, 'POST', '/api/v1/transfers', {
        headers: { Authorization: `Bearer ${t1}`, 'Idempotency-Key': 'oppose-1' },
        body: { sourceWalletId: 201, targetWalletId: 202, amount: 3000 }
      }),
      httpReq(srv.baseUrl, 'POST', '/api/v1/transfers', {
        headers: { Authorization: `Bearer ${t2}`, 'Idempotency-Key': 'oppose-2' },
        body: { sourceWalletId: 202, targetWalletId: 201, amount: 1000 }
      })
    ]);

    assert.equal(r1.status, 200);
    assert.equal(r2.status, 200);
    const endSum = (await store.getWalletById(201)).balance + (await store.getWalletById(202)).balance;
    assert.equal(endSum, startSum);
  });

  await t.test('blocks self-transfer, blocked receiver, and negative amounts', async () => {
    const self = await httpReq(srv.baseUrl, 'POST', '/api/v1/transfers', {
      headers: { Authorization: `Bearer ${t1}`, 'Idempotency-Key': 'self-1' },
      body: { sourceWalletId: 201, targetWalletId: 201, amount: 100 }
    });
    assert.equal(self.status, 400);

    const blockedTarget = await httpReq(srv.baseUrl, 'POST', '/api/v1/transfers', {
      headers: { Authorization: `Bearer ${t1}`, 'Idempotency-Key': 'blk-1' },
      body: { sourceWalletId: 201, targetWalletId: 203, amount: 100 }
    });
    assert.equal(blockedTarget.status, 403);

    const negCharge = await httpReq(srv.baseUrl, 'POST', '/api/v1/payments/charge', {
      headers: { Authorization: `Bearer ${t1}`, 'Idempotency-Key': 'neg-chg-1' },
      body: { walletId: 201, amount: -5000 }
    });
    assert.equal(negCharge.status, 400);
  });

  await t.test('MySqlStore issues parameterized SELECT ... FOR UPDATE in ascending order inside single transaction and rolls back on error', async () => {
    const queries = [];
    let committed = false;
    let rolledBack = false;

    let nextInsertId = 9000;
    const mockConn = {
      beginTransaction: async () => { queries.push({ sql: 'BEGIN', params: [] }); },
      execute: async (sql, params = []) => {
        queries.push({ sql: sql.replace(/\s+/g, ' ').trim(), params });
        if (sql.includes('FROM wallets WHERE wallet_id = ? FOR UPDATE')) {
          const id = params[0];
          return [[{
            walletId: id,
            customerId: id === 201 ? 101 : 102,
            walletNumber: `WLT-${id}`,
            balance: 50000,
            currency: 'INR',
            dailyLimit: 100000,
            status: 'ACTIVE'
          }]];
        }
        if (sql.includes('SELECT row_hash FROM transactions')) {
          return [[{ row_hash: '0'.repeat(64) }]];
        }
        if (sql.includes('SUM(amount)')) return [[{ spentToday: 0 }]];
        if (sql.includes('INSERT INTO transactions')) return [{ insertId: ++nextInsertId }];
        return [{ affectedRows: 1 }];
      },
      commit: async () => { committed = true; },
      rollback: async () => { rolledBack = true; },
      release: () => {}
    };

    const mysqlStore = new MySqlStore({ getConnection: async () => mockConn, execute: mockConn.execute });
    await mysqlStore.executeTransfer({
      sourceWalletId: 202,
      targetWalletId: 201,
      amount: 1500,
      note: 'MySQL ascending lock verification',
      idempotency: {
        key: 'mysql-key-1',
        userId: 4,
        method: 'POST',
        path: '/api/v1/transfers',
        requestHash: 'hash123'
      }
    });

    assert.equal(committed, true);
    assert.equal(rolledBack, false);
    const lockIds = queries
      .filter((q) => q.sql.includes('FROM wallets WHERE wallet_id = ? FOR UPDATE'))
      .map((q) => q.params[0]);
    assert.deepEqual(lockIds, [201, 202]);
    assert.ok(queries.some((q) => q.sql.includes('INSERT INTO idempotency_keys') && q.params.includes(24)));
    assert.ok(queries.some((q) => q.sql.includes('UPDATE transactions SET row_hash = ?')));

    // Verify rollback on insufficient balance
    let failRolledBack = false;
    let failCommitted = false;
    const failConn = {
      ...mockConn,
      execute: async (sql, params = []) => {
        if (sql.includes('FROM wallets WHERE wallet_id = ? FOR UPDATE')) {
          const id = params[0];
          return [[{
            walletId: id,
            customerId: id === 201 ? 101 : 102,
            walletNumber: `WLT-${id}`,
            balance: id === 202 ? 100 : 50000,
            currency: 'INR',
            dailyLimit: 100000,
            status: 'ACTIVE'
          }]];
        }
        return [[{ spentToday: 0 }]];
      },
      commit: async () => { failCommitted = true; },
      rollback: async () => { failRolledBack = true; }
    };
    const failStore = new MySqlStore({ getConnection: async () => failConn, execute: failConn.execute });
    await assert.rejects(
      () => failStore.executeTransfer({ sourceWalletId: 202, targetWalletId: 201, amount: 5000 }),
      /Insufficient balance/
    );
    assert.equal(failRolledBack, true);
    assert.equal(failCommitted, false);
  });
});

test('4. Cryptographic Ledger Hash Chain & GET /api/v1/ledger/verify', async (t) => {
  const store = new MemoryStore();
  const app = createApp({ store });
  const srv = await startTestServer(app);
  t.after(() => srv.close());

  const login = async (username) => {
    const r = await httpReq(srv.baseUrl, 'POST', '/api/v1/auth/login', {
      body: { username, password: 'Password#2026' }
    });
    return r.body.data.accessToken;
  };

  const customerToken = await login('saisasidhar');
  const merchantToken = await login('merchant_aws');
  const complianceToken = await login('compliance_officer');

  await t.test('enforces JWT & compliance role on GET /api/v1/ledger/verify', async () => {
    const unauth = await httpReq(srv.baseUrl, 'GET', '/api/v1/ledger/verify');
    assert.equal(unauth.status, 401);

    const cust = await httpReq(srv.baseUrl, 'GET', '/api/v1/ledger/verify', {
      headers: { Authorization: `Bearer ${customerToken}` }
    });
    assert.equal(cust.status, 403);
  });

  await t.test('verifies intact hash chain across deposit, transfer, charge, and refund as { valid: true }', async () => {
    await httpReq(srv.baseUrl, 'POST', '/api/v1/wallets/201/deposit', {
      headers: { Authorization: `Bearer ${customerToken}`, 'Idempotency-Key': 'hc-dep-1' },
      body: { amount: 10000 }
    });
    await httpReq(srv.baseUrl, 'POST', '/api/v1/transfers', {
      headers: { Authorization: `Bearer ${customerToken}`, 'Idempotency-Key': 'hc-xfer-1' },
      body: { sourceWalletId: 201, targetWalletId: 202, amount: 2500 }
    });
    const chg = await httpReq(srv.baseUrl, 'POST', '/api/v1/payments/charge', {
      headers: { Authorization: `Bearer ${customerToken}`, 'Idempotency-Key': 'hc-chg-1' },
      body: { walletId: 201, amount: 1200, merchant: 'AWS Cloud Infrastructure' }
    });
    await httpReq(srv.baseUrl, 'POST', '/api/v1/payments/refund', {
      headers: { Authorization: `Bearer ${merchantToken}`, 'Idempotency-Key': 'hc-rfd-1' },
      body: { paymentRef: chg.body.payment.paymentRef, amount: 600 }
    });

    const verifyRes = await httpReq(srv.baseUrl, 'GET', '/api/v1/ledger/verify', {
      headers: { Authorization: `Bearer ${complianceToken}` }
    });
    assert.equal(verifyRes.status, 200);
    assert.deepEqual(verifyRes.body, { valid: true });
  });

  await t.test('manually corrupting a row causes GET /api/v1/ledger/verify to return { valid: false, firstBrokenId }', async () => {
    const xfer = await httpReq(srv.baseUrl, 'POST', '/api/v1/transfers', {
      headers: { Authorization: `Bearer ${customerToken}`, 'Idempotency-Key': 'hc-tamper-1' },
      body: { sourceWalletId: 201, targetWalletId: 202, amount: 4000 }
    });
    const brokenId = xfer.body.transaction.id;

    // Manually tamper with the amount of the debit row without updating hashes
    const row = store.transactions.find((entry) => entry.id === brokenId);
    assert.ok(row, 'Target transaction row must exist');
    row.amount = 999999.00;

    const verifyRes = await httpReq(srv.baseUrl, 'GET', '/api/v1/ledger/verify', {
      headers: { Authorization: `Bearer ${complianceToken}` }
    });
    assert.equal(verifyRes.status, 200);
    assert.deepEqual(verifyRes.body, { valid: false, firstBrokenId: brokenId });
  });
});

test('5. Per-User Baseline & Velocity Fraud Engine (Fixed Fixtures & HTTP Integration)', async (t) => {
  const DAY_MS = 24 * 60 * 60 * 1000;
  const MIN_MS = 60 * 1000;
  const NOW_MS = 1_796_200_000_000;

  const baselineFixture = [
    { id: 1, amount: 1000, type: 'TRANSFER_DEBIT', status: 'SUCCESS', createdAt: new Date(NOW_MS - 2 * DAY_MS).toISOString() },
    { id: 2, amount: 1200, type: 'TRANSFER_DEBIT', status: 'SUCCESS', createdAt: new Date(NOW_MS - 5 * DAY_MS).toISOString() },
    { id: 3, amount: 800, type: 'PAYMENT', status: 'SUCCESS', createdAt: new Date(NOW_MS - 10 * DAY_MS).toISOString() },
    { id: 4, amount: 1000, type: 'DEPOSIT', status: 'SUCCESS', createdAt: new Date(NOW_MS - 20 * DAY_MS).toISOString() },
    // Excluded from 30-day window (>30 days ago) and failed transactions
    { id: 5, amount: 900000, type: 'TRANSFER_DEBIT', status: 'SUCCESS', createdAt: new Date(NOW_MS - 31 * DAY_MS).toISOString() },
    { id: 6, amount: 500000, type: 'TRANSFER_DEBIT', status: 'FAILED', createdAt: new Date(NOW_MS - 1 * DAY_MS).toISOString() }
  ];

  await t.test('computes exact 30-day mean, stdDev, and 3σ threshold while excluding >30d and FAILED rows', () => {
    const baseline = computeUserBaseline(baselineFixture, NOW_MS);
    assert.equal(baseline.sampleCount, 4);
    assert.equal(baseline.meanAmount, 1000);
    assert.equal(baseline.stdDevAmount, 141.42);
    assert.equal(baseline.threeSigmaThreshold, 1424.26);
  });

  await t.test('does not flag transfer within baseline and keeps z <= 1 at riskScore 0', () => {
    const withinOneSigma = evaluateTransferRisk({
      userTransactions: baselineFixture,
      amount: 1100,
      nowMs: NOW_MS
    });
    assert.equal(withinOneSigma.flagged, false);
    assert.equal(withinOneSigma.riskScore, 0);
    assert.equal(withinOneSigma.decision, 'NORMAL');
    assert.deepEqual(withinOneSigma.reasons, []);

    const withinThreeSigma = evaluateTransferRisk({
      userTransactions: baselineFixture,
      amount: 1300,
      nowMs: NOW_MS
    });
    assert.equal(withinThreeSigma.flagged, false);
    assert.equal(withinThreeSigma.decision, 'NORMAL');
    assert.deepEqual(withinThreeSigma.reasons, []);
    assert.equal(withinThreeSigma.metrics.meanAmount, 1000);
    assert.equal(withinThreeSigma.metrics.stdDevAmount, 141.42);
    assert.equal(withinThreeSigma.metrics.threeSigmaThreshold, 1424.26);
  });

  await t.test('flags >3σ transfer with score in 0..100, human-readable reasons, and metrics', () => {
    const result = evaluateTransferRisk({
      userTransactions: baselineFixture,
      amount: 2000,
      nowMs: NOW_MS
    });
    assert.equal(result.flagged, true);
    assert.equal(result.riskScore, 60);
    assert.ok(result.riskScore >= 1 && result.riskScore <= 100);
    assert.equal(result.decision, 'SUSPICIOUS');
    assert.equal(result.reasons.length, 1);
    assert.match(result.reasons[0], /7\.07 standard deviations above 30-day mean/);
    assert.equal(result.metrics.zScore, 7.07);
    assert.equal(result.metrics.threeSigmaThreshold, 1424.26);
  });

  await t.test('allows 5 transfers in 10 minutes and flags on 6th (>5) while ignoring >10m old transfers', () => {
    const recentFour = [1, 2, 3, 4].map((m, idx) => ({
      id: 20 + idx,
      amount: 1000,
      type: 'TRANSFER_DEBIT',
      status: 'SUCCESS',
      createdAt: new Date(NOW_MS - m * MIN_MS).toISOString()
    }));
    const staleTransfer = {
      id: 29,
      amount: 1000,
      type: 'TRANSFER_DEBIT',
      status: 'SUCCESS',
      createdAt: new Date(NOW_MS - 11 * MIN_MS).toISOString()
    };

    assert.equal(countRecentTransfers([...recentFour, staleTransfer], NOW_MS), 4);

    // 5th transfer within 10 minutes -> NOT flagged
    const fifth = evaluateTransferRisk({
      userTransactions: [...baselineFixture, ...recentFour, staleTransfer],
      amount: 1000,
      nowMs: NOW_MS
    });
    assert.equal(fifth.flagged, false);
    assert.equal(fifth.metrics.transfersIn10Min, 5);

    // Add 5th prior transfer -> candidate becomes 6th (>5) -> FLAGGED
    const recentFive = [
      ...recentFour,
      { id: 24, amount: 1000, type: 'TRANSFER_DEBIT', status: 'SUCCESS', createdAt: new Date(NOW_MS - 5 * MIN_MS).toISOString() }
    ];
    const sixth = evaluateTransferRisk({
      userTransactions: [...baselineFixture, ...recentFive, staleTransfer],
      amount: 1000,
      nowMs: NOW_MS
    });
    assert.equal(sixth.flagged, true);
    assert.equal(sixth.riskScore, 35);
    assert.equal(sixth.decision, 'SUSPICIOUS');
    assert.equal(sixth.metrics.transfersIn10Min, 6);
    assert.match(sixth.reasons[0], /6 transfers within 10 minutes \(limit: 5\)/);

    // Combined >3σ + velocity flags both reasons with capped 0..100 HIGH_RISK score
    const combined = evaluateTransferRisk({
      userTransactions: [...baselineFixture, ...recentFive],
      amount: 5000,
      nowMs: NOW_MS
    });
    assert.equal(combined.flagged, true);
    assert.equal(combined.decision, 'HIGH_RISK');
    assert.ok(combined.riskScore >= 70 && combined.riskScore <= 100);
    assert.equal(combined.reasons.length, 2);
  });

  await t.test('POST /api/v1/transfers flags statistical anomalies and GET /api/v1/fraud/radar exposes reasons & baselines', async () => {
    const store = new MemoryStore();
    const app = createApp({ store });
    const srv = await startTestServer(app);
    t.after(() => srv.close());

    const login = async (username) => {
      const r = await httpReq(srv.baseUrl, 'POST', '/api/v1/auth/login', {
        body: { username, password: 'Password#2026' }
      });
      return r.body.data.accessToken;
    };

    const customerToken = await login('saisasidhar');
    const complianceToken = await login('compliance_officer');

    // Execute 5 normal transfers within 10 min limit (count reaches 5, <= 5)
    for (let i = 1; i <= 5; i++) {
      const r = await httpReq(srv.baseUrl, 'POST', '/api/v1/transfers', {
        headers: { Authorization: `Bearer ${customerToken}`, 'Idempotency-Key': `vel-norm-${i}` },
        body: { sourceWalletId: 201, targetWalletId: 202, amount: 1000 }
      });
      assert.equal(r.status, 200);
      assert.equal(r.body.fraudEvaluation.flagged, false);
      assert.equal(r.body.fraudEvaluation.metrics.transfersIn10Min, i);
    }

    // 6th transfer triggers >5 velocity AND (at 700000) >3σ anomaly above seeded 30-day baseline
    const flaggedRes = await httpReq(srv.baseUrl, 'POST', '/api/v1/transfers', {
      headers: { Authorization: `Bearer ${customerToken}`, 'Idempotency-Key': 'vel-spike-6' },
      body: { sourceWalletId: 201, targetWalletId: 202, amount: 700000 }
    });
    assert.equal(flaggedRes.status, 200);
    assert.equal(flaggedRes.body.fraudEvaluation.flagged, true);
    assert.ok(flaggedRes.body.fraudEvaluation.riskScore >= 70 && flaggedRes.body.fraudEvaluation.riskScore <= 100);
    assert.ok(Array.isArray(flaggedRes.body.fraudEvaluation.reasons));
    assert.ok(flaggedRes.body.fraudEvaluation.reasons.length >= 2);
    assert.ok(flaggedRes.body.fraudAlert);

    const radarRes = await httpReq(srv.baseUrl, 'GET', '/api/v1/fraud/radar', {
      headers: { Authorization: `Bearer ${complianceToken}` }
    });
    assert.equal(radarRes.status, 200);
    assert.ok(radarRes.body.fraudScore > 0);
    assert.ok(radarRes.body.alerts.length >= 1);
    assert.ok(Array.isArray(radarRes.body.alerts[0].reasons));
    assert.ok(radarRes.body.alerts[0].reasons.length >= 1);
    assert.ok(Array.isArray(radarRes.body.baselines));
    assert.ok(radarRes.body.baselines.some((b) => b.customerId === 101 && b.sampleCount >= 6));
  });
});

test('6. VPA Addresses, QR Payloads & GST Invoice PDF Split Math', async (t) => {
  await t.test('calculates exact 9% CGST + 9% SGST split for intra-state supply', () => {
    const intra = calculateGstSplit({
      taxableAmount: 1000,
      supplierStateCode: '36',
      recipientStateCode: '36',
      gstRate: 18
    });
    assert.equal(intra.supplyType, 'INTRA_STATE');
    assert.equal(intra.cgstRate, 9);
    assert.equal(intra.sgstRate, 9);
    assert.equal(intra.igstRate, 0);
    assert.equal(intra.cgstAmount, 90);
    assert.equal(intra.sgstAmount, 90);
    assert.equal(intra.igstAmount, 0);
    assert.equal(intra.totalTax, 180);
    assert.equal(intra.totalAmount, 1180);

    // Fractional amount rounding verification
    const fractional = calculateGstSplit({
      taxableAmount: 333.33,
      supplierStateCode: '29',
      recipientStateCode: '29'
    });
    assert.equal(fractional.cgstAmount, 30);
    assert.equal(fractional.sgstAmount, 30);
    assert.equal(fractional.totalTax, 60);
    assert.equal(fractional.totalAmount, 393.33);
  });

  await t.test('calculates exact 18% IGST split for inter-state supply and rejects invalid inputs', () => {
    const inter = calculateGstSplit({
      taxableAmount: 1000,
      supplierStateCode: '29',
      recipientStateCode: '36',
      gstRate: 18
    });
    assert.equal(inter.supplyType, 'INTER_STATE');
    assert.equal(inter.cgstRate, 0);
    assert.equal(inter.sgstRate, 0);
    assert.equal(inter.igstRate, 18);
    assert.equal(inter.cgstAmount, 0);
    assert.equal(inter.sgstAmount, 0);
    assert.equal(inter.igstAmount, 180);
    assert.equal(inter.totalTax, 180);
    assert.equal(inter.totalAmount, 1180);

    const customRate = calculateGstSplit({
      taxableAmount: 500,
      supplierStateCode: '27',
      recipientStateCode: '36',
      gstRate: 28
    });
    assert.equal(customRate.igstRate, 28);
    assert.equal(customRate.igstAmount, 140);
    assert.equal(customRate.totalAmount, 640);

    assert.throws(() => calculateGstSplit({
      taxableAmount: -100,
      supplierStateCode: '36',
      recipientStateCode: '36'
    }), /positive/);
    assert.throws(() => calculateGstSplit({
      taxableAmount: 100,
      supplierStateCode: 'KA',
      recipientStateCode: '36'
    }), /2-digit/);
  });

  await t.test('generateGstInvoicePdf streams PDF content through pdfkit PDFDocument contract', async () => {
    const capturedTexts = [];
    class MockPdfDocument extends EventEmitter {
      constructor(opts) {
        super();
        this.opts = opts;
      }
      fontSize() { return this; }
      moveDown() { return this; }
      text(str) {
        capturedTexts.push(String(str));
        return this;
      }
      end() {
        this.emit('data', Buffer.from(`%PDF-1.4\n${capturedTexts.join('\n')}\n%%EOF`, 'utf8'));
        this.emit('end');
      }
    }

    const { pdfBuffer, invoice, engine } = await generateGstInvoicePdf({
      invoiceNumber: 'INV-TEST-2026-01',
      merchantName: 'PayFlow Cloud Pvt Ltd',
      merchantGstin: '36AABCP9999K1Z2',
      customerName: 'Sai Sasidhar',
      recipientStateCode: '36',
      taxableAmount: 2000
    }, { PDFDocument: MockPdfDocument });

    assert.equal(engine, 'pdfkit');
    assert.equal(invoice.gst.supplyType, 'INTRA_STATE');
    assert.equal(invoice.gst.cgstAmount, 180);
    assert.equal(invoice.gst.sgstAmount, 180);
    assert.ok(pdfBuffer.toString('utf8').startsWith('%PDF-1.4'));
    assert.ok(capturedTexts.some((line) => line.includes('INV-TEST-2026-01')));
    assert.ok(capturedTexts.some((line) => line.includes('36AABCP9999K1Z2')));
    assert.ok(capturedTexts.some((line) => line.includes('CGST (9%): 180.00')));
    assert.ok(capturedTexts.some((line) => line.includes('SGST (9%): 180.00')));
  });

  await t.test('HTTP endpoints: VPA lookup, QR payload (with/without amount), and GST invoice PDFs', async () => {
    const store = new MemoryStore();
    const app = createApp({ store });
    const srv = await startTestServer(app);
    t.after(() => srv.close());

    const login = async (username) => {
      const r = await httpReq(srv.baseUrl, 'POST', '/api/v1/auth/login', {
        body: { username, password: 'Password#2026' }
      });
      return r.body.data.accessToken;
    };

    const customerToken = await login('saisasidhar');
    const customer2Token = await login('priyasharma');
    const merchantToken = await login('merchant_aws');

    // 1. VPA lookup GET /api/v1/addresses/:vpa
    const unauthAddr = await httpReq(srv.baseUrl, 'GET', '/api/v1/addresses/sai@payflow');
    assert.equal(unauthAddr.status, 401);

    const invalidVpa = await httpReq(srv.baseUrl, 'GET', '/api/v1/addresses/bad-format', {
      headers: { Authorization: `Bearer ${customerToken}` }
    });
    assert.equal(invalidVpa.status, 400);

    const missingVpa = await httpReq(srv.baseUrl, 'GET', '/api/v1/addresses/nobody@payflow', {
      headers: { Authorization: `Bearer ${customerToken}` }
    });
    assert.equal(missingVpa.status, 404);

    const validVpa = await httpReq(srv.baseUrl, 'GET', '/api/v1/addresses/aws@payflow', {
      headers: { Authorization: `Bearer ${customerToken}` }
    });
    assert.equal(validVpa.status, 200);
    assert.equal(validVpa.body.data.vpa, 'aws@payflow');
    assert.equal(validVpa.body.data.gstin, '29AABCA1234D1Z5');
    assert.equal(validVpa.body.data.stateCode, '29');

    // 2. QR payload endpoint with and without optional amount
    const qrNoAmt = await httpReq(srv.baseUrl, 'GET', '/api/v1/addresses/sai@payflow/qr', {
      headers: { Authorization: `Bearer ${customerToken}` }
    });
    assert.equal(qrNoAmt.status, 200);
    assert.equal(qrNoAmt.body.amount, null);
    const parsedNoAmt = new URL(qrNoAmt.body.payload);
    assert.equal(parsedNoAmt.searchParams.get('pa'), 'sai@payflow');
    assert.equal(parsedNoAmt.searchParams.get('am'), null);

    const qrWithAmt = await httpReq(srv.baseUrl, 'GET', '/api/v1/qr?vpa=aws@payflow&amount=2499.5', {
      headers: { Authorization: `Bearer ${customerToken}` }
    });
    assert.equal(qrWithAmt.status, 200);
    assert.equal(qrWithAmt.body.amount, 2499.5);
    const parsedWithAmt = new URL(qrWithAmt.body.payload);
    assert.equal(parsedWithAmt.searchParams.get('pa'), 'aws@payflow');
    assert.equal(parsedWithAmt.searchParams.get('am'), '2499.50');

    const qrInactive = await httpReq(srv.baseUrl, 'GET', '/api/v1/addresses/rahul@payflow/qr', {
      headers: { Authorization: `Bearer ${customerToken}` }
    });
    assert.equal(qrInactive.status, 403);

    // 3. GST Invoice PDF endpoints
    const forbiddenInv = await httpReq(srv.baseUrl, 'GET', '/api/v1/invoices/PAY-SEED-1003/pdf', {
      headers: { Authorization: `Bearer ${customer2Token}` }
    });
    assert.equal(forbiddenInv.status, 403);

    const interInv = await httpReq(srv.baseUrl, 'GET', '/api/v1/invoices/PAY-SEED-1003/pdf', {
      headers: { Authorization: `Bearer ${customerToken}` }
    });
    const interText = interInv.text.replace(/\\([()])/g, '$1');
    assert.equal(interInv.status, 200);
    assert.equal(interInv.headers.get('content-type'), 'application/pdf');
    assert.ok(interText.startsWith('%PDF-1.'));
    assert.ok(interText.includes('INV-PAY-SEED-1003'));
    assert.ok(interText.includes('29AABCA1234D1Z5'));
    assert.ok(interText.includes('IGST (18%)'));

    const intraInv = await httpReq(srv.baseUrl, 'POST', '/api/v1/invoices/gst', {
      headers: { Authorization: `Bearer ${merchantToken}` },
      body: {
        invoiceNumber: 'INV-INTRA-9001',
        merchantName: 'AWS Cloud Infrastructure',
        gstin: '36AABCA1234D1Z5',
        supplierStateCode: '36',
        recipientStateCode: '36',
        customerName: 'Sai Sasidhar',
        taxableAmount: 5000
      }
    });
    const intraText = intraInv.text.replace(/\\([()])/g, '$1');
    assert.equal(intraInv.status, 200);
    assert.equal(intraInv.headers.get('content-type'), 'application/pdf');
    assert.ok(intraText.includes('INV-INTRA-9001'));
    assert.ok(intraText.includes('CGST (9%): 450.00'));
    assert.ok(intraText.includes('SGST (9%): 450.00'));

    // 4. Verify MySqlStore queries payee_addresses parameterized
    const executedSql = [];
    const mockMysql = new MySqlStore({
      execute: async (sql, params) => {
        executedSql.push({ sql, params });
        return [[{ addressId: 1, vpa: 'sai@payflow', walletId: 201, stateCode: '36', status: 'ACTIVE' }]];
      }
    });
    const row = await mockMysql.getPayeeAddressByVpa('Sai@PayFlow');
    assert.equal(row.vpa, 'sai@payflow');
    assert.match(executedSql[0].sql, /FROM payee_addresses\s+WHERE vpa = \?/i);
    assert.deepEqual(executedSql[0].params, ['sai@payflow']);
  });
});

test('7. CSV Settlement Reconciliation Upload & Categorization', async (t) => {
  const sampleCsvPath = path.resolve(__dirname, '..', 'postman', 'fixtures', 'reconciliation_sample.csv');
  const sampleCsv = fs.readFileSync(sampleCsvPath, 'utf8');

  await t.test('parses sample CSV and classifies matched, missing_internal, missing_external, amount_mismatch, duplicates', () => {
    const csvRows = parseReconciliationCsv(sampleCsv);
    assert.equal(csvRows.length, 4);

    const internalTxns = [
      { id: 1001, ref: 'TXN-20261015-DEP01', amount: 500000, status: 'SUCCESS', walletId: 201 },
      { id: 1002, ref: 'TXN-20261015-XFER01', amount: 15000, status: 'SUCCESS', walletId: 201 },
      { id: 1003, ref: 'TXN-20261015-PAY01', amount: 3499, status: 'SUCCESS', walletId: 201 }
    ];

    const report = reconcileTransactions(csvRows, internalTxns);
    assert.equal(report.matched.length, 1);
    assert.equal(report.matched[0].reference, 'TXN-20261015-DEP01');

    assert.equal(report.amount_mismatch.length, 1);
    assert.equal(report.amount_mismatch[0].reference, 'TXN-20261015-XFER01');
    assert.equal(report.amount_mismatch[0].externalAmount, 14500);
    assert.equal(report.amount_mismatch[0].internalAmount, 15000);
    assert.equal(report.amount_mismatch[0].difference, -500);

    assert.equal(report.duplicates.length, 1);
    assert.equal(report.duplicates[0].reference, 'TXN-20261015-DEP01');
    assert.equal(report.duplicates[0].rowNumber, 4);

    assert.equal(report.missing_internal.length, 1);
    assert.equal(report.missing_internal[0].reference, 'TXN-EXT-99901');

    assert.equal(report.missing_external.length, 1);
    assert.equal(report.missing_external[0].reference, 'TXN-20261015-PAY01');
  });

  await t.test('POST /api/v1/reconciliation/upload accepts text/csv, validates columns, and enforces JWT', async () => {
    const store = new MemoryStore();
    const app = createApp({ store });
    const srv = await startTestServer(app);
    t.after(() => srv.close());

    const login = async (username) => {
      const r = await httpReq(srv.baseUrl, 'POST', '/api/v1/auth/login', {
        body: { username, password: 'Password#2026' }
      });
      return r.body.data.accessToken;
    };

    const complianceToken = await login('compliance_officer');

    const unauth = await httpReq(srv.baseUrl, 'POST', '/api/v1/reconciliation/upload', {
      headers: { 'Content-Type': 'text/csv' },
      body: sampleCsv
    });
    assert.equal(unauth.status, 401);

    const badCols = await httpReq(srv.baseUrl, 'POST', '/api/v1/reconciliation/upload', {
      headers: { Authorization: `Bearer ${complianceToken}`, 'Content-Type': 'text/csv' },
      body: 'reference,amount\nTXN-1,100.00\n'
    });
    assert.equal(badCols.status, 400);

    const res = await httpReq(srv.baseUrl, 'POST', '/api/v1/reconciliation/upload', {
      headers: { Authorization: `Bearer ${complianceToken}`, 'Content-Type': 'text/csv' },
      body: sampleCsv
    });
    assert.equal(res.status, 200);
    assert.equal(res.body.matched.length, 1);
    assert.equal(res.body.amount_mismatch.length, 1);
    assert.equal(res.body.duplicates.length, 1);
    assert.equal(res.body.missing_internal.length, 1);
    assert.equal(res.body.missing_external.length, 1);
  });
});

test('8. Round-up Savings Vaults, Group Split, Time-Locked Funds, Preflight, Requests & Disputes', async (t) => {
  await t.test('round-up vault credits remainder to next whole unit on transfer and projects completion date', async () => {
    let nowMs = 1_796_200_000_000;
    const store = new MemoryStore({ now: () => nowMs });
    const app = createApp({ store });
    const srv = await startTestServer(app);
    t.after(() => srv.close());

    const login = async (username) => {
      const r = await httpReq(srv.baseUrl, 'POST', '/api/v1/auth/login', {
        body: { username, password: 'Password#2026' }
      });
      return r.body.data.accessToken;
    };

    const customerToken = await login('saisasidhar');
    const complianceToken = await login('compliance_officer');

    assert.equal(computeRoundUpDelta(100.25), 0.75);
    assert.equal(computeRoundUpDelta(100.00), 0);

    const createVault = await httpReq(srv.baseUrl, 'POST', '/api/v1/vaults', {
      headers: { Authorization: `Bearer ${customerToken}` },
      body: { walletId: 201, goalAmount: 10.00 }
    });
    assert.equal(createVault.status, 201);
    const vaultId = createVault.body.data.id;

    // Transfer 100.25 -> debits 100.25 + 0.75 round-up = 101.00 total, credits 0.75 to vault
    const xfer = await httpReq(srv.baseUrl, 'POST', '/api/v1/transfers', {
      headers: { Authorization: `Bearer ${customerToken}`, 'Idempotency-Key': 'vault-ru-1' },
      body: { sourceWalletId: 201, targetWalletId: 202, amount: 100.25 }
    });
    assert.equal(xfer.status, 200);
    assert.equal(xfer.body.vaultRoundUp.roundUpDelta, 0.75);
    assert.equal(xfer.body.vaultRoundUp.savedAmount, 0.75);
    assert.equal(xfer.body.vaultRoundUp.transaction.type, 'VAULT_ROUNDUP');
    assert.equal(xfer.body.sourceWallet.balance, 1248500 - 101);

    const getVault = await httpReq(srv.baseUrl, 'GET', `/api/v1/vaults/${vaultId}`, {
      headers: { Authorization: `Bearer ${customerToken}` }
    });
    assert.equal(getVault.status, 200);
    assert.equal(getVault.body.data.progressPercent, 7.5);
    assert.ok(getVault.body.data.averageRoundUpPerDay > 0);
    assert.ok(getVault.body.data.estimatedCompletionDate);

    // Ledger hash chain remains completely valid across VAULT_ROUNDUP entry
    const verify = await httpReq(srv.baseUrl, 'GET', '/api/v1/ledger/verify', {
      headers: { Authorization: `Bearer ${complianceToken}` }
    });
    assert.deepEqual(verify.body, { valid: true });
  });

  await t.test('4-person group expense greedy settlement produces <= members - 1 minimal payments', async () => {
    const members = [
      { id: 1, displayName: 'Alice' },
      { id: 2, displayName: 'Bob' },
      { id: 3, displayName: 'Charlie' },
      { id: 4, displayName: 'Diana' }
    ];
    // 4-person dinner (400 paid by Alice -> 100 each) + cab (200 paid by Bob -> 50 each)
    const unitSettlement = computeGreedySettlement(members, [
      { paidByMemberId: 1, totalAmount: 400, shares: members.map((m) => ({ memberId: m.id, shareAmount: 100 })) },
      { paidByMemberId: 2, totalAmount: 200, shares: members.map((m) => ({ memberId: m.id, shareAmount: 50 })) }
    ]);
    // Alice +250, Bob +50, Charlie -150, Diana -150 -> at most 3 transfers
    assert.ok(unitSettlement.payments.length <= members.length - 1);
    const totalSettled = unitSettlement.payments.reduce((s, p) => s + p.amount, 0);
    assert.equal(totalSettled, 300);

    const store = new MemoryStore();
    const app = createApp({ store });
    const srv = await startTestServer(app);
    t.after(() => srv.close());

    const loginRes = await httpReq(srv.baseUrl, 'POST', '/api/v1/auth/login', {
      body: { username: 'saisasidhar', password: 'Password#2026' }
    });
    const token = loginRes.body.data.accessToken;

    const grp = await httpReq(srv.baseUrl, 'POST', '/api/v1/groups', {
      headers: { Authorization: `Bearer ${token}` },
      body: { name: 'Goa Trip', members: ['Alice', 'Bob', 'Charlie', 'Diana'] }
    });
    assert.equal(grp.status, 201);
    const gId = grp.body.data.id;
    const aliceId = grp.body.data.members[0].id;

    const exp = await httpReq(srv.baseUrl, 'POST', `/api/v1/groups/${gId}/expenses`, {
      headers: { Authorization: `Bearer ${token}` },
      body: { paidByMemberId: aliceId, description: 'Villa booking', totalAmount: 1000 }
    });
    assert.equal(exp.status, 201);

    const settle = await httpReq(srv.baseUrl, 'GET', `/api/v1/groups/${gId}/settlement`, {
      headers: { Authorization: `Bearer ${token}` }
    });
    assert.equal(settle.status, 200);
    assert.ok(settle.body.payments.length <= 3);
    assert.equal(settle.body.payments.length, 3);
  });

  await t.test('time-locked funds return 422 on transfer excess and scheduler releases due locks with ledger entry', async () => {
    let nowMs = 1_796_200_000_000;
    const store = new MemoryStore({ now: () => nowMs });
    const app = createApp({ store });
    const srv = await startTestServer(app);
    t.after(() => srv.close());

    const login = async (username) => {
      const r = await httpReq(srv.baseUrl, 'POST', '/api/v1/auth/login', {
        body: { username, password: 'Password#2026' }
      });
      return r.body.data.accessToken;
    };

    const customerToken = await login('saisasidhar');
    const complianceToken = await login('compliance_officer');

    // Lock 1,248,000 leaving only 500 available on wallet 201 (1,248,500 balance)
    const lockRes = await httpReq(srv.baseUrl, 'POST', '/api/v1/locks', {
      headers: { Authorization: `Bearer ${customerToken}` },
      body: {
        walletId: 201,
        amount: 1248000,
        unlockAt: new Date(nowMs + 60_000).toISOString()
      }
    });
    assert.equal(lockRes.status, 201);
    assert.equal(lockRes.body.wallet.availableBalance, 500);

    // Preflight must return allowed: false without mutating
    const preflightBad = await httpReq(srv.baseUrl, 'POST', '/api/v1/transfers/preflight', {
      headers: { Authorization: `Bearer ${customerToken}` },
      body: { sourceWalletId: 201, targetWalletId: 202, amount: 1000 }
    });
    assert.equal(preflightBad.status, 200);
    assert.equal(preflightBad.body.allowed, false);
    assert.ok(preflightBad.body.reasons.some((r) => /available balance/i.test(r)));

    // Actual transfer exceeding availableBalance returns 422
    const blockedXfer = await httpReq(srv.baseUrl, 'POST', '/api/v1/transfers', {
      headers: { Authorization: `Bearer ${customerToken}`, 'Idempotency-Key': 'lock-422-check' },
      body: { sourceWalletId: 201, targetWalletId: 202, amount: 1000 }
    });
    assert.equal(blockedXfer.status, 422);

    // Advance clock past unlockAt and trigger scheduler job
    nowMs += 120_000;
    const scheduler = startLockScheduler(store);
    const released = await scheduler.runNow();
    scheduler.stop();
    assert.equal(released.releasedCount, 1);
    assert.equal(released.releasedLocks[0].transaction.type, 'LOCK_RELEASE');

    const walletAfter = await httpReq(srv.baseUrl, 'GET', '/api/v1/wallets/201', {
      headers: { Authorization: `Bearer ${customerToken}` }
    });
    assert.equal(walletAfter.body.data.availableBalance, 1248500);

    const verify = await httpReq(srv.baseUrl, 'GET', '/api/v1/ledger/verify', {
      headers: { Authorization: `Bearer ${complianceToken}` }
    });
    assert.deepEqual(verify.body, { valid: true });
  });

  await t.test('payment request links record payer and reject expired, exhausted, and already-paid links', async () => {
    let nowMs = 1_796_200_000_000;
    const store = new MemoryStore({ now: () => nowMs });
    const app = createApp({ store });
    const srv = await startTestServer(app);
    t.after(() => srv.close());

    const login = async (username) => {
      const r = await httpReq(srv.baseUrl, 'POST', '/api/v1/auth/login', {
        body: { username, password: 'Password#2026' }
      });
      return r.body.data.accessToken;
    };

    const saiToken = await login('saisasidhar');
    const priyaToken = await login('priyasharma');

    // 1. Single-use link -> paid by Priya -> 2nd pay rejected as already paid
    const req1 = await httpReq(srv.baseUrl, 'POST', '/api/v1/requests', {
      headers: { Authorization: `Bearer ${saiToken}` },
      body: { walletId: 201, amount: 250, description: 'Coffee split', expiresInMinutes: 60, maxUses: 1 }
    });
    assert.equal(req1.status, 201);
    const reqId = req1.body.data.id;

    const pay1 = await httpReq(srv.baseUrl, 'POST', `/api/v1/requests/${reqId}/pay`, {
      headers: { Authorization: `Bearer ${priyaToken}`, 'Idempotency-Key': 'pay-req-1' },
      body: { payerWalletId: 202 }
    });
    assert.equal(pay1.status, 200);
    assert.equal(pay1.body.request.status, 'PAID');
    assert.equal(pay1.body.request.payers[0].payerWalletId, 202);

    const payAgain = await httpReq(srv.baseUrl, 'POST', `/api/v1/requests/${reqId}/pay`, {
      headers: { Authorization: `Bearer ${priyaToken}`, 'Idempotency-Key': 'pay-req-2' },
      body: { payerWalletId: 202 }
    });
    assert.equal(payAgain.status, 409);
    assert.match(payAgain.body.message, /already been paid/i);

    // 2. Expired link rejection
    const reqExpired = await httpReq(srv.baseUrl, 'POST', '/api/v1/requests', {
      headers: { Authorization: `Bearer ${saiToken}` },
      body: { walletId: 201, amount: 100, expiresInMinutes: 1, maxUses: 2 }
    });
    nowMs += 120_000;
    const payExp = await httpReq(srv.baseUrl, 'POST', `/api/v1/requests/${reqExpired.body.data.id}/pay`, {
      headers: { Authorization: `Bearer ${priyaToken}` },
      body: { payerWalletId: 202 }
    });
    assert.equal(payExp.status, 410);
    assert.match(payExp.body.message, /expired/i);

    // 3. Multi-use link exhaustion
    const reqMulti = await httpReq(srv.baseUrl, 'POST', '/api/v1/requests', {
      headers: { Authorization: `Bearer ${saiToken}` },
      body: { walletId: 201, amount: 50, expiresInMinutes: 30, maxUses: 2 }
    });
    await httpReq(srv.baseUrl, 'POST', `/api/v1/requests/${reqMulti.body.data.id}/pay`, {
      headers: { Authorization: `Bearer ${priyaToken}` },
      body: { payerWalletId: 202 }
    });
    await httpReq(srv.baseUrl, 'POST', `/api/v1/requests/${reqMulti.body.data.id}/pay`, {
      headers: { Authorization: `Bearer ${priyaToken}` },
      body: { payerWalletId: 202 }
    });
    const payThird = await httpReq(srv.baseUrl, 'POST', `/api/v1/requests/${reqMulti.body.data.id}/pay`, {
      headers: { Authorization: `Bearer ${priyaToken}` },
      body: { payerWalletId: 202 }
    });
    assert.equal(payThird.status, 409);
    assert.match(payThird.body.message, /maximum uses/i);
  });

  await t.test('dispute workflow enforces valid state transitions (409 with allowedNextStates) and compliance RBAC (403)', async () => {
    const store = new MemoryStore();
    const app = createApp({ store });
    const srv = await startTestServer(app);
    t.after(() => srv.close());

    const login = async (username) => {
      const r = await httpReq(srv.baseUrl, 'POST', '/api/v1/auth/login', {
        body: { username, password: 'Password#2026' }
      });
      return r.body.data.accessToken;
    };

    const customerToken = await login('saisasidhar');
    const complianceToken = await login('compliance_officer');

    const created = await httpReq(srv.baseUrl, 'POST', '/api/v1/disputes', {
      headers: { Authorization: `Bearer ${customerToken}` },
      body: { transactionId: 1003, reason: 'Unauthorized charge' }
    });
    assert.equal(created.status, 201);
    const disputeId = created.body.data.id;
    assert.equal(created.body.data.status, 'completed');

    // Invalid transition completed -> refunded returns 409 + allowedNextStates
    const invalid1 = await httpReq(srv.baseUrl, 'POST', `/api/v1/disputes/${disputeId}/transition`, {
      headers: { Authorization: `Bearer ${complianceToken}` },
      body: { targetStatus: 'refunded' }
    });
    assert.equal(invalid1.status, 409);
    assert.deepEqual(invalid1.body.allowedNextStates, ['disputed']);

    // Valid: completed -> disputed -> under_review
    const step1 = await httpReq(srv.baseUrl, 'POST', `/api/v1/disputes/${disputeId}/transition`, {
      headers: { Authorization: `Bearer ${customerToken}` },
      body: { targetStatus: 'disputed' }
    });
    assert.equal(step1.status, 200);
    assert.equal(step1.body.dispute.status, 'disputed');

    const step2 = await httpReq(srv.baseUrl, 'POST', `/api/v1/disputes/${disputeId}/transition`, {
      headers: { Authorization: `Bearer ${customerToken}` },
      body: { targetStatus: 'under_review' }
    });
    assert.equal(step2.status, 200);

    // Non-compliance cannot move under_review -> refunded or rejected (403)
    const custResolve = await httpReq(srv.baseUrl, 'POST', `/api/v1/disputes/${disputeId}/transition`, {
      headers: { Authorization: `Bearer ${customerToken}` },
      body: { targetStatus: 'refunded' }
    });
    assert.equal(custResolve.status, 403);

    // Compliance moves under_review -> refunded (and credits refund)
    const compResolve = await httpReq(srv.baseUrl, 'POST', `/api/v1/disputes/${disputeId}/transition`, {
      headers: { Authorization: `Bearer ${complianceToken}` },
      body: { targetStatus: 'refunded', notes: 'Approved refund' }
    });
    assert.equal(compResolve.status, 200);
    assert.equal(compResolve.body.dispute.status, 'refunded');
    assert.equal(compResolve.body.refundTransaction.type, 'REFUND');
  });
});
