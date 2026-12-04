/**
 * PayFlow FinTech API — Jest + Supertest Integration & Security Test Suite
 * Covers:
 *  1. JWT Authentication & RBAC (customer, merchant, compliance)
 *  2. 24-hour Idempotency-Key storage, replay, conflict, and expiration
 *  3. Transactional P2P Transfers with ascending SELECT ... FOR UPDATE locking
 */

const fs = require('fs');
const path = require('path');
const request = require('supertest');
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
const { computeRoundUpDelta } = require('../src/vaults/vaultEngine');
const { computeGreedySettlement } = require('../src/groups/splitEngine');
const { startLockScheduler } = require('../src/locks/lockScheduler');

describe('PayFlow FinTech API — Auth, Idempotency & Locking', () => {
  let app;
  let store;
  let nowMs;
  let customer1Token;
  let customer2Token;
  let merchantToken;
  let complianceToken;

  beforeEach(async () => {
    nowMs = 1_796_200_000_000;
    store = new MemoryStore({ now: () => nowMs });
    app = createApp({ store });

    const login = async (username, password) => {
      const res = await request(app)
        .post('/api/v1/auth/login')
        .send({ username, password });
      expect(res.status).toBe(200);
      return res.body.data.accessToken;
    };

    customer1Token = await login('saisasidhar', 'Password#2026');
    customer2Token = await login('priyasharma', 'Password#2026');
    merchantToken = await login('merchant_aws', 'Password#2026');
    complianceToken = await login('compliance_officer', 'Password#2026');
  });

  describe('1. JWT Authentication & RBAC', () => {
    test('rejects unauthenticated requests on all protected wallet, transfer, and payment routes', async () => {
      const checks = [
        request(app).get('/api/v1/wallets'),
        request(app).get('/api/v1/wallets/201'),
        request(app).post('/api/v1/wallets/201/deposit').set('Idempotency-Key', 'k1').send({ amount: 100 }),
        request(app).post('/api/v1/wallets/201/withdraw').set('Idempotency-Key', 'k2').send({ amount: 100 }),
        request(app).post('/api/v1/wallets/201/status').send({ status: 'BLOCKED' }),
        request(app).post('/api/v1/transfers').set('Idempotency-Key', 'k3').send({ sourceWalletId: 201, targetWalletId: 202, amount: 100 }),
        request(app).post('/api/v1/payments/charge').set('Idempotency-Key', 'k4').send({ walletId: 201, amount: 100 }),
        request(app).post('/api/v1/payments/refund').set('Idempotency-Key', 'k5').send({ paymentRef: 'PAY-SEED-1003', amount: 100 }),
        request(app).get('/api/v1/transactions'),
        request(app).get('/api/v1/fraud/radar'),
        request(app).get('/api/v1/sms')
      ];

      const responses = await Promise.all(checks);
      responses.forEach((res) => {
        expect(res.status).toBe(401);
      });
    });

    test('rejects tampered and expired JWT tokens', async () => {
      const tampered = customer1Token.slice(0, -4) + 'AAAA';
      const tamperedRes = await request(app)
        .get('/api/v1/wallets/201')
        .set('Authorization', `Bearer ${tampered}`);
      expect(tamperedRes.status).toBe(401);

      const expired = signJwt({ userId: 3, customerId: 101, role: 'customer' }, { expiresIn: -10 });
      const expiredRes = await request(app)
        .get('/api/v1/wallets/201')
        .set('Authorization', `Bearer ${expired}`);
      expect(expiredRes.status).toBe(401);
    });

    test('enforces customer ownership (BOLA) and forbids admin/merchant actions for customers', async () => {
      // Customer 1 cannot read or debit Customer 2 wallet (202)
      const otherWallet = await request(app)
        .get('/api/v1/wallets/202')
        .set('Authorization', `Bearer ${customer1Token}`);
      expect(otherWallet.status).toBe(403);

      const otherTransfer = await request(app)
        .post('/api/v1/transfers')
        .set('Authorization', `Bearer ${customer1Token}`)
        .set('Idempotency-Key', 'bola-xfer-1')
        .send({ sourceWalletId: 202, targetWalletId: 201, amount: 500 });
      expect(otherTransfer.status).toBe(403);

      // Customer cannot freeze wallets, resolve fraud, or issue refunds
      const freezeRes = await request(app)
        .post('/api/v1/wallets/201/status')
        .set('Authorization', `Bearer ${customer1Token}`)
        .send({ status: 'BLOCKED' });
      expect(freezeRes.status).toBe(403);

      const refundRes = await request(app)
        .post('/api/v1/payments/refund')
        .set('Authorization', `Bearer ${customer1Token}`)
        .set('Idempotency-Key', 'cust-ref-1')
        .send({ paymentRef: 'PAY-SEED-1003', amount: 100 });
      expect(refundRes.status).toBe(403);
    });

    test('enforces merchant and compliance role boundaries', async () => {
      // Merchant can charge and refund, but cannot inspect customer wallets or run P2P transfers
      const merchantWallets = await request(app)
        .get('/api/v1/wallets')
        .set('Authorization', `Bearer ${merchantToken}`);
      expect(merchantWallets.status).toBe(403);

      const merchantTransfer = await request(app)
        .post('/api/v1/transfers')
        .set('Authorization', `Bearer ${merchantToken}`)
        .set('Idempotency-Key', 'merch-xfer-1')
        .send({ sourceWalletId: 201, targetWalletId: 202, amount: 100 });
      expect(merchantTransfer.status).toBe(403);

      const chargeRes = await request(app)
        .post('/api/v1/payments/charge')
        .set('Authorization', `Bearer ${merchantToken}`)
        .set('Idempotency-Key', 'merch-chg-1')
        .send({ walletId: 201, amount: 1000, merchant: 'AWS Cloud Infrastructure' });
      expect(chargeRes.status).toBe(200);

      // Compliance can inspect wallets, freeze/unfreeze, resolve fraud, and refund, but not transfer customer funds
      const allWallets = await request(app)
        .get('/api/v1/wallets')
        .set('Authorization', `Bearer ${complianceToken}`);
      expect(allWallets.status).toBe(200);
      expect(allWallets.body.data.length).toBeGreaterThanOrEqual(3);

      const complianceTransfer = await request(app)
        .post('/api/v1/transfers')
        .set('Authorization', `Bearer ${complianceToken}`)
        .set('Idempotency-Key', 'comp-xfer-1')
        .send({ sourceWalletId: 201, targetWalletId: 202, amount: 100 });
      expect(complianceTransfer.status).toBe(403);

      const complianceFreeze = await request(app)
        .post('/api/v1/wallets/202/status')
        .set('Authorization', `Bearer ${complianceToken}`)
        .send({ status: 'FROZEN' });
      expect(complianceFreeze.status).toBe(200);
      expect(complianceFreeze.body.data.status).toBe('FROZEN');
    });
  });

  describe('2. Idempotency-Key & 24-Hour Replay Protection', () => {
    test('requires Idempotency-Key on /transfers, /payments/charge, and /payments/refund', async () => {
      const r1 = await request(app)
        .post('/api/v1/transfers')
        .set('Authorization', `Bearer ${customer1Token}`)
        .send({ sourceWalletId: 201, targetWalletId: 202, amount: 1000 });
      expect(r1.status).toBe(400);
      expect(r1.body.errorCode).toBe('MISSING_IDEMPOTENCY_KEY');

      const r2 = await request(app)
        .post('/api/v1/payments/charge')
        .set('Authorization', `Bearer ${customer1Token}`)
        .send({ walletId: 201, amount: 500 });
      expect(r2.status).toBe(400);

      const r3 = await request(app)
        .post('/api/v1/payments/refund')
        .set('Authorization', `Bearer ${merchantToken}`)
        .send({ paymentRef: 'PAY-SEED-1003', amount: 500 });
      expect(r3.status).toBe(400);
    });

    test('replays stored response within 24 hours without double-charging on /transfers, /charge, and /refund', async () => {
      const initial201 = (await store.getWalletById(201)).balance;
      const initial202 = (await store.getWalletById(202)).balance;

      // 1) Transfer replay
      const xfer1 = await request(app)
        .post('/api/v1/transfers')
        .set('Authorization', `Bearer ${customer1Token}`)
        .set('Idempotency-Key', 'idem-xfer-001')
        .send({ sourceWalletId: 201, targetWalletId: 202, amount: 5000 });
      expect(xfer1.status).toBe(200);
      expect(xfer1.headers['idempotent-replayed']).toBe('false');

      const xfer2 = await request(app)
        .post('/api/v1/transfers')
        .set('Authorization', `Bearer ${customer1Token}`)
        .set('Idempotency-Key', 'idem-xfer-001')
        .send({ sourceWalletId: 201, targetWalletId: 202, amount: 5000 });
      expect(xfer2.status).toBe(200);
      expect(xfer2.headers['idempotent-replayed']).toBe('true');
      expect(xfer2.body.transaction.ref).toBe(xfer1.body.transaction.ref);
      expect((await store.getWalletById(201)).balance).toBe(initial201 - 5000);
      expect((await store.getWalletById(202)).balance).toBe(initial202 + 5000);

      // 2) Conflict if same Idempotency-Key is used with different payload
      const conflict = await request(app)
        .post('/api/v1/transfers')
        .set('Authorization', `Bearer ${customer1Token}`)
        .set('Idempotency-Key', 'idem-xfer-001')
        .send({ sourceWalletId: 201, targetWalletId: 202, amount: 9999 });
      expect(conflict.status).toBe(409);

      // 3) Charge replay
      const chg1 = await request(app)
        .post('/api/v1/payments/charge')
        .set('Authorization', `Bearer ${customer1Token}`)
        .set('Idempotency-Key', 'idem-chg-001')
        .send({ walletId: 201, amount: 2000, merchant: 'AWS Cloud Infrastructure' });
      const chg2 = await request(app)
        .post('/api/v1/payments/charge')
        .set('Authorization', `Bearer ${customer1Token}`)
        .set('Idempotency-Key', 'idem-chg-001')
        .send({ walletId: 201, amount: 2000, merchant: 'AWS Cloud Infrastructure' });
      expect(chg1.status).toBe(200);
      expect(chg2.headers['idempotent-replayed']).toBe('true');
      expect(chg2.body.payment.paymentRef).toBe(chg1.body.payment.paymentRef);
      expect((await store.getWalletById(201)).balance).toBe(initial201 - 5000 - 2000);

      // 4) Refund replay
      const paymentRef = chg1.body.payment.paymentRef;
      const rfd1 = await request(app)
        .post('/api/v1/payments/refund')
        .set('Authorization', `Bearer ${merchantToken}`)
        .set('Idempotency-Key', 'idem-rfd-001')
        .send({ paymentRef, amount: 1500 });
      const rfd2 = await request(app)
        .post('/api/v1/payments/refund')
        .set('Authorization', `Bearer ${merchantToken}`)
        .set('Idempotency-Key', 'idem-rfd-001')
        .send({ paymentRef, amount: 1500 });
      expect(rfd1.status).toBe(200);
      expect(rfd2.headers['idempotent-replayed']).toBe('true');
      expect((await store.getWalletById(201)).balance).toBe(initial201 - 5000 - 2000 + 1500);
    });

    test('expires stored idempotency records after 24 hours', async () => {
      const first = await request(app)
        .post('/api/v1/transfers')
        .set('Authorization', `Bearer ${customer1Token}`)
        .set('Idempotency-Key', 'idem-ttl-24h')
        .send({ sourceWalletId: 201, targetWalletId: 202, amount: 100 });
      expect(first.status).toBe(200);
      expect(first.headers['idempotent-replayed']).toBe('false');

      // Advance 23h59m -> still replayed
      nowMs += IDEMPOTENCY_TTL_MS - 60_000;
      const stillCached = await request(app)
        .post('/api/v1/transfers')
        .set('Authorization', `Bearer ${customer1Token}`)
        .set('Idempotency-Key', 'idem-ttl-24h')
        .send({ sourceWalletId: 201, targetWalletId: 202, amount: 100 });
      expect(stillCached.headers['idempotent-replayed']).toBe('true');

      // Advance past 24h -> executed fresh
      nowMs += 120_000;
      const afterExpiry = await request(app)
        .post('/api/v1/transfers')
        .set('Authorization', `Bearer ${customer1Token}`)
        .set('Idempotency-Key', 'idem-ttl-24h')
        .send({ sourceWalletId: 201, targetWalletId: 202, amount: 100 });
      expect(afterExpiry.headers['idempotent-replayed']).toBe('false');
      expect(afterExpiry.body.transaction.ref).not.toBe(first.body.transaction.ref);
    });
  });

  describe('3. Transactional Transfers, SELECT ... FOR UPDATE & Deadlock Prevention', () => {
    test('acquires wallet locks in strictly ascending ID order even when sourceWalletId > targetWalletId', async () => {
      store.lockAcquisitionLog = [];

      // Customer 2 transfers from wallet 202 -> wallet 201 (202 > 201)
      const res = await request(app)
        .post('/api/v1/transfers')
        .set('Authorization', `Bearer ${customer2Token}`)
        .set('Idempotency-Key', 'lock-order-desc')
        .send({ sourceWalletId: 202, targetWalletId: 201, amount: 2500 });

      expect(res.status).toBe(200);
      const lockedOrder = store.lockAcquisitionLog.map((e) => e.walletId);
      expect(lockedOrder).toEqual([201, 202]);
      expect(res.body.transaction.type).toBe('TRANSFER_DEBIT');
      expect(res.body.creditTransaction.type).toBe('TRANSFER_CREDIT');
    });

    test('handles concurrent opposing transfers (201->202 and 202->201) without deadlock and preserves total funds', async () => {
      const startTotal = (await store.getWalletById(201)).balance + (await store.getWalletById(202)).balance;

      const [r1, r2] = await Promise.all([
        request(app)
          .post('/api/v1/transfers')
          .set('Authorization', `Bearer ${customer1Token}`)
          .set('Idempotency-Key', 'conc-1')
          .send({ sourceWalletId: 201, targetWalletId: 202, amount: 3000 }),
        request(app)
          .post('/api/v1/transfers')
          .set('Authorization', `Bearer ${customer2Token}`)
          .set('Idempotency-Key', 'conc-2')
          .send({ sourceWalletId: 202, targetWalletId: 201, amount: 1000 })
      ]);

      expect(r1.status).toBe(200);
      expect(r2.status).toBe(200);

      const endTotal = (await store.getWalletById(201)).balance + (await store.getWalletById(202)).balance;
      expect(endTotal).toBe(startTotal);
    });

    test('MySqlStore executes parameterized SELECT ... FOR UPDATE in ascending wallet_id order inside single transaction', async () => {
      const executedQueries = [];
      let committed = false;
      let rolledBack = false;

      let nextInsertId = 9000;
      const mockConn = {
        beginTransaction: async () => { executedQueries.push({ sql: 'BEGIN' }); },
        execute: async (sql, params = []) => {
          executedQueries.push({ sql: sql.replace(/\s+/g, ' ').trim(), params });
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
        note: 'Ascending lock test',
        idempotency: {
          key: 'mysql-idemp-1',
          userId: 4,
          method: 'POST',
          path: '/api/v1/transfers',
          requestHash: 'abc'
        }
      });

      expect(committed).toBe(true);
      expect(rolledBack).toBe(false);

      const lockQueries = executedQueries.filter((q) => q.sql.includes('FROM wallets WHERE wallet_id = ? FOR UPDATE'));
      expect(lockQueries.map((q) => q.params[0])).toEqual([201, 202]);
      expect(executedQueries.some((q) => q.sql.includes('INSERT INTO idempotency_keys'))).toBe(true);
      expect(executedQueries.some((q) => q.sql.includes('UPDATE transactions SET row_hash = ?'))).toBe(true);
    });
  });

  describe('4. Cryptographic Ledger Hash Chain & GET /api/v1/ledger/verify', () => {
    test('returns { valid: true } on intact hash chain across deposits, transfers, charges, and refunds', async () => {
      // Unauthenticated -> 401; Customer -> 403
      const unauth = await request(app).get('/api/v1/ledger/verify');
      expect(unauth.status).toBe(401);

      const custRes = await request(app)
        .get('/api/v1/ledger/verify')
        .set('Authorization', `Bearer ${customer1Token}`);
      expect(custRes.status).toBe(403);

      // Perform several ledger mutations
      await request(app)
        .post('/api/v1/wallets/201/deposit')
        .set('Authorization', `Bearer ${customer1Token}`)
        .set('Idempotency-Key', 'chain-dep-1')
        .send({ amount: 10000 });

      await request(app)
        .post('/api/v1/transfers')
        .set('Authorization', `Bearer ${customer1Token}`)
        .set('Idempotency-Key', 'chain-xfer-1')
        .send({ sourceWalletId: 201, targetWalletId: 202, amount: 2500 });

      const chg = await request(app)
        .post('/api/v1/payments/charge')
        .set('Authorization', `Bearer ${customer1Token}`)
        .set('Idempotency-Key', 'chain-chg-1')
        .send({ walletId: 201, amount: 1200, merchant: 'AWS Cloud Infrastructure' });

      await request(app)
        .post('/api/v1/payments/refund')
        .set('Authorization', `Bearer ${merchantToken}`)
        .set('Idempotency-Key', 'chain-rfd-1')
        .send({ paymentRef: chg.body.payment.paymentRef, amount: 600 });

      const verifyRes = await request(app)
        .get('/api/v1/ledger/verify')
        .set('Authorization', `Bearer ${complianceToken}`);

      expect(verifyRes.status).toBe(200);
      expect(verifyRes.body).toEqual({ valid: true });
    });

    test('detects manual row corruption and returns { valid: false, firstBrokenId }', async () => {
      const xfer = await request(app)
        .post('/api/v1/transfers')
        .set('Authorization', `Bearer ${customer1Token}`)
        .set('Idempotency-Key', 'chain-corrupt-1')
        .send({ sourceWalletId: 201, targetWalletId: 202, amount: 4000 });

      const targetId = xfer.body.transaction.id;

      // Manually tamper with the transaction amount in the ledger (simulating DB tampering)
      const corruptedRow = store.transactions.find((t) => t.id === targetId);
      expect(corruptedRow).toBeDefined();
      corruptedRow.amount = 999999.00;

      const verifyRes = await request(app)
        .get('/api/v1/ledger/verify')
        .set('Authorization', `Bearer ${complianceToken}`);

      expect(verifyRes.status).toBe(200);
      expect(verifyRes.body).toEqual({
        valid: false,
        firstBrokenId: targetId
      });
    });
  });

  describe('Per-User Baseline & Velocity Fraud Engine (Fixed Fixtures & Integration)', () => {
    const DAY_MS = 24 * 60 * 60 * 1000;
    const MIN_MS = 60 * 1000;
    const FIXTURE_NOW_MS = 1_796_200_000_000;

    const baselineFixture = [
      { id: 1, amount: 1000, type: 'TRANSFER_DEBIT', status: 'SUCCESS', createdAt: new Date(FIXTURE_NOW_MS - 2 * DAY_MS).toISOString() },
      { id: 2, amount: 1200, type: 'TRANSFER_DEBIT', status: 'SUCCESS', createdAt: new Date(FIXTURE_NOW_MS - 5 * DAY_MS).toISOString() },
      { id: 3, amount: 800, type: 'PAYMENT', status: 'SUCCESS', createdAt: new Date(FIXTURE_NOW_MS - 10 * DAY_MS).toISOString() },
      { id: 4, amount: 1000, type: 'DEPOSIT', status: 'SUCCESS', createdAt: new Date(FIXTURE_NOW_MS - 20 * DAY_MS).toISOString() },
      { id: 5, amount: 900000, type: 'TRANSFER_DEBIT', status: 'SUCCESS', createdAt: new Date(FIXTURE_NOW_MS - 31 * DAY_MS).toISOString() },
      { id: 6, amount: 500000, type: 'TRANSFER_DEBIT', status: 'FAILED', createdAt: new Date(FIXTURE_NOW_MS - 1 * DAY_MS).toISOString() }
    ];

    test('computes exact 30-day mean, stdDev, and 3σ threshold while excluding >30d and FAILED rows', () => {
      const baseline = computeUserBaseline(baselineFixture, FIXTURE_NOW_MS);
      expect(baseline.sampleCount).toBe(4);
      expect(baseline.meanAmount).toBe(1000);
      expect(baseline.stdDevAmount).toBe(141.42);
      expect(baseline.threeSigmaThreshold).toBe(1424.26);
    });

    test('flags >3σ transfer amounts with 0..100 riskScore, reasons, and metrics', () => {
      const normal = evaluateTransferRisk({
        userTransactions: baselineFixture,
        amount: 1100,
        nowMs: FIXTURE_NOW_MS
      });
      expect(normal.flagged).toBe(false);
      expect(normal.riskScore).toBe(0);

      const outlier = evaluateTransferRisk({
        userTransactions: baselineFixture,
        amount: 2000,
        nowMs: FIXTURE_NOW_MS
      });
      expect(outlier.flagged).toBe(true);
      expect(outlier.riskScore).toBe(60);
      expect(outlier.riskScore).toBeLessThanOrEqual(100);
      expect(outlier.reasons[0]).toMatch(/7\.07 standard deviations above 30-day mean/);
      expect(outlier.metrics.zScore).toBe(7.07);
    });

    test('flags transfer velocity (>5 transfers in 10 minutes) and ignores >10m transfers', () => {
      const recentFive = [1, 2, 3, 4, 5].map((m, idx) => ({
        id: 20 + idx,
        amount: 1000,
        type: 'TRANSFER_DEBIT',
        status: 'SUCCESS',
        createdAt: new Date(FIXTURE_NOW_MS - m * MIN_MS).toISOString()
      }));
      const stale = {
        id: 29,
        amount: 1000,
        type: 'TRANSFER_DEBIT',
        status: 'SUCCESS',
        createdAt: new Date(FIXTURE_NOW_MS - 11 * MIN_MS).toISOString()
      };

      expect(countRecentTransfers([...recentFive.slice(0, 4), stale], FIXTURE_NOW_MS)).toBe(4);

      const sixth = evaluateTransferRisk({
        userTransactions: [...baselineFixture, ...recentFive, stale],
        amount: 1000,
        nowMs: FIXTURE_NOW_MS
      });
      expect(sixth.flagged).toBe(true);
      expect(sixth.riskScore).toBe(35);
      expect(sixth.metrics.transfersIn10Min).toBe(6);
      expect(sixth.reasons[0]).toMatch(/6 transfers within 10 minutes \(limit: 5\)/);
    });

    test('POST /api/v1/transfers attaches fraudEvaluation and compliance GET /api/v1/fraud/radar exposes reasons & baselines', async () => {
      for (let i = 1; i <= 5; i++) {
        const res = await request(app)
          .post('/api/v1/transfers')
          .set('Authorization', `Bearer ${customer1Token}`)
          .set('Idempotency-Key', `jest-vel-${i}`)
          .send({ sourceWalletId: 201, targetWalletId: 202, amount: 1000 });
        expect(res.status).toBe(200);
        expect(res.body.fraudEvaluation.flagged).toBe(false);
        expect(res.body.fraudEvaluation.metrics.transfersIn10Min).toBe(i);
      }

      const flaggedRes = await request(app)
        .post('/api/v1/transfers')
        .set('Authorization', `Bearer ${customer1Token}`)
        .set('Idempotency-Key', 'jest-vel-6')
        .send({ sourceWalletId: 201, targetWalletId: 202, amount: 700000 });

      expect(flaggedRes.status).toBe(200);
      expect(flaggedRes.body.fraudEvaluation.flagged).toBe(true);
      expect(flaggedRes.body.fraudEvaluation.reasons.length).toBeGreaterThanOrEqual(2);
      expect(flaggedRes.body.fraudAlert).toBeDefined();

      const radarRes = await request(app)
        .get('/api/v1/fraud/radar')
        .set('Authorization', `Bearer ${complianceToken}`);
      expect(radarRes.status).toBe(200);
      expect(radarRes.body.fraudScore).toBeGreaterThan(0);
      expect(radarRes.body.alerts[0].reasons.length).toBeGreaterThanOrEqual(1);
      expect(Array.isArray(radarRes.body.baselines)).toBe(true);
    });
  });

  describe('VPA Addresses, QR Payloads & GST Split Math', () => {
    test('calculates 9% CGST + 9% SGST for intra-state and 18% IGST for inter-state', () => {
      const intra = calculateGstSplit({
        taxableAmount: 1000,
        supplierStateCode: '36',
        recipientStateCode: '36',
        gstRate: 18
      });
      expect(intra.supplyType).toBe('INTRA_STATE');
      expect(intra.cgstRate).toBe(9);
      expect(intra.sgstRate).toBe(9);
      expect(intra.igstRate).toBe(0);
      expect(intra.cgstAmount).toBe(90);
      expect(intra.sgstAmount).toBe(90);
      expect(intra.igstAmount).toBe(0);
      expect(intra.totalTax).toBe(180);
      expect(intra.totalAmount).toBe(1180);

      const inter = calculateGstSplit({
        taxableAmount: 1000,
        supplierStateCode: '29',
        recipientStateCode: '36',
        gstRate: 18
      });
      expect(inter.supplyType).toBe('INTER_STATE');
      expect(inter.cgstRate).toBe(0);
      expect(inter.sgstRate).toBe(0);
      expect(inter.igstRate).toBe(18);
      expect(inter.cgstAmount).toBe(0);
      expect(inter.sgstAmount).toBe(0);
      expect(inter.igstAmount).toBe(180);
      expect(inter.totalTax).toBe(180);
      expect(inter.totalAmount).toBe(1180);
    });

    test('GET /api/v1/addresses/:vpa, QR payload, and GST PDF generation work end-to-end', async () => {
      const vpaRes = await request(app)
        .get('/api/v1/addresses/aws@payflow')
        .set('Authorization', `Bearer ${customer1Token}`);
      expect(vpaRes.status).toBe(200);
      expect(vpaRes.body.data.vpa).toBe('aws@payflow');
      expect(vpaRes.body.data.gstin).toBe('29AABCA1234D1Z5');

      const qrRes = await request(app)
        .get('/api/v1/addresses/sai@payflow/qr?amount=750.25')
        .set('Authorization', `Bearer ${customer1Token}`);
      expect(qrRes.status).toBe(200);
      const parsed = new URL(qrRes.body.payload);
      expect(parsed.searchParams.get('pa')).toBe('sai@payflow');
      expect(parsed.searchParams.get('am')).toBe('750.25');

      const pdfRes = await request(app)
        .post('/api/v1/invoices/gst')
        .set('Authorization', `Bearer ${merchantToken}`)
        .send({
          invoiceNumber: 'INV-JEST-01',
          merchantName: 'AWS Cloud Infrastructure',
          gstin: '36AABCA1234D1Z5',
          supplierStateCode: '36',
          recipientStateCode: '36',
          customerName: 'Sai Sasidhar',
          taxableAmount: 5000
        });
      expect(pdfRes.status).toBe(200);
      expect(pdfRes.headers['content-type']).toBe('application/pdf');

      const { invoice } = await generateGstInvoicePdf({
        invoiceNumber: 'INV-JEST-02',
        merchantGstin: '29AABCA1234D1Z5',
        supplierStateCode: '29',
        recipientStateCode: '36',
        taxableAmount: 2000
      });
      expect(invoice.gst.supplyType).toBe('INTER_STATE');
      expect(invoice.gst.igstAmount).toBe(360);
    });
  });

  describe('CSV Settlement Reconciliation', () => {
    test('POST /api/v1/reconciliation/upload classifies matched, missing_internal, missing_external, amount_mismatch, and duplicates', async () => {
      const sampleCsvPath = path.resolve(__dirname, '..', 'postman', 'fixtures', 'reconciliation_sample.csv');
      const sampleCsv = fs.readFileSync(sampleCsvPath, 'utf8');

      const res = await request(app)
        .post('/api/v1/reconciliation/upload')
        .set('Authorization', `Bearer ${complianceToken}`)
        .set('Content-Type', 'text/csv')
        .send(sampleCsv);

      expect(res.status).toBe(200);
      expect(res.body.matched).toHaveLength(1);
      expect(res.body.amount_mismatch).toHaveLength(1);
      expect(res.body.duplicates).toHaveLength(1);
      expect(res.body.missing_internal).toHaveLength(1);
      expect(res.body.missing_external).toHaveLength(1);
      expect(res.body.matched[0].reference).toBe('TXN-20261015-DEP01');
      expect(res.body.amount_mismatch[0].reference).toBe('TXN-20261015-XFER01');
      expect(res.body.missing_internal[0].reference).toBe('TXN-EXT-99901');
      expect(res.body.missing_external[0].reference).toBe('TXN-20261015-PAY01');
    });
  });

  describe('Unique FinTech Features (Vaults, Group Split, Time Locks, Preflight, Requests & Disputes)', () => {
    test('round-up savings vault adds remainder to next whole unit in transfer transaction and computes projections', async () => {
      expect(computeRoundUpDelta(100.25)).toBe(0.75);
      expect(computeRoundUpDelta(250)).toBe(0);

      const vaultRes = await request(app)
        .post('/api/v1/vaults')
        .set('Authorization', `Bearer ${customer1Token}`)
        .send({ walletId: 201, goalAmount: 10 });
      expect(vaultRes.status).toBe(201);
      const vaultId = vaultRes.body.data.id;

      const xferRes = await request(app)
        .post('/api/v1/transfers')
        .set('Authorization', `Bearer ${customer1Token}`)
        .set('Idempotency-Key', 'jest-vault-ru-1')
        .send({ sourceWalletId: 201, targetWalletId: 202, amount: 100.25 });
      expect(xferRes.status).toBe(200);
      expect(xferRes.body.vaultRoundUp.roundUpDelta).toBe(0.75);
      expect(xferRes.body.vaultRoundUp.transaction.type).toBe('VAULT_ROUNDUP');

      const getVault = await request(app)
        .get(`/api/v1/vaults/${vaultId}`)
        .set('Authorization', `Bearer ${customer1Token}`);
      expect(getVault.status).toBe(200);
      expect(getVault.body.data.progressPercent).toBe(7.5);
      expect(getVault.body.data.estimatedCompletionDate).toBeTruthy();
    });

    test('4-person group expense greedy settlement returns at most members - 1 payments', async () => {
      const members = [
        { id: 1, displayName: 'Alice' },
        { id: 2, displayName: 'Bob' },
        { id: 3, displayName: 'Charlie' },
        { id: 4, displayName: 'Diana' }
      ];
      const settlement = computeGreedySettlement(members, [
        { paidByMemberId: 1, totalAmount: 400, shares: members.map((m) => ({ memberId: m.id, shareAmount: 100 })) },
        { paidByMemberId: 2, totalAmount: 200, shares: members.map((m) => ({ memberId: m.id, shareAmount: 50 })) }
      ]);
      expect(settlement.payments.length).toBeLessThanOrEqual(members.length - 1);

      const grpRes = await request(app)
        .post('/api/v1/groups')
        .set('Authorization', `Bearer ${customer1Token}`)
        .send({ name: 'Team Retreat', members: ['Alice', 'Bob', 'Charlie', 'Diana'] });
      expect(grpRes.status).toBe(201);
      const grpId = grpRes.body.data.id;
      await request(app)
        .post(`/api/v1/groups/${grpId}/expenses`)
        .set('Authorization', `Bearer ${customer1Token}`)
        .send({ paidByMemberId: grpRes.body.data.members[0].id, description: 'Dinner', totalAmount: 1000 });
      const settleRes = await request(app)
        .get(`/api/v1/groups/${grpId}/settlement`)
        .set('Authorization', `Bearer ${customer1Token}`);
      expect(settleRes.status).toBe(200);
      expect(settleRes.body.payments.length).toBeLessThanOrEqual(3);
    });

    test('time-locked funds return 422 on transfer over available balance and preflight predicts denial without mutating', async () => {
      const lockRes = await request(app)
        .post('/api/v1/locks')
        .set('Authorization', `Bearer ${customer1Token}`)
        .send({ walletId: 201, amount: 1248000, unlockAt: new Date(nowMs + 60_000).toISOString() });
      expect(lockRes.status).toBe(201);

      const preflight = await request(app)
        .post('/api/v1/transfers/preflight')
        .set('Authorization', `Bearer ${customer1Token}`)
        .send({ sourceWalletId: 201, targetWalletId: 202, amount: 1000 });
      expect(preflight.status).toBe(200);
      expect(preflight.body.allowed).toBe(false);

      const blocked = await request(app)
        .post('/api/v1/transfers')
        .set('Authorization', `Bearer ${customer1Token}`)
        .set('Idempotency-Key', 'jest-lock-422')
        .send({ sourceWalletId: 201, targetWalletId: 202, amount: 1000 });
      expect(blocked.status).toBe(422);

      nowMs += 120_000;
      const sched = startLockScheduler(store);
      const released = await sched.runNow();
      sched.stop();
      expect(released.releasedCount).toBe(1);
      expect(released.releasedLocks[0].transaction.type).toBe('LOCK_RELEASE');
    });

    test('payment request links reject expired, exhausted, and already-paid requests', async () => {
      const reqRes = await request(app)
        .post('/api/v1/requests')
        .set('Authorization', `Bearer ${customer1Token}`)
        .send({ walletId: 201, amount: 250, expiresInMinutes: 10, maxUses: 1 });
      expect(reqRes.status).toBe(201);
      const reqId = reqRes.body.data.id;

      const pay1 = await request(app)
        .post(`/api/v1/requests/${reqId}/pay`)
        .set('Authorization', `Bearer ${customer2Token}`)
        .send({ payerWalletId: 202 });
      expect(pay1.status).toBe(200);
      expect(pay1.body.request.payers[0].payerWalletId).toBe(202);

      const pay2 = await request(app)
        .post(`/api/v1/requests/${reqId}/pay`)
        .set('Authorization', `Bearer ${customer2Token}`)
        .send({ payerWalletId: 202 });
      expect(pay2.status).toBe(409);

      const expReq = await request(app)
        .post('/api/v1/requests')
        .set('Authorization', `Bearer ${customer1Token}`)
        .send({ walletId: 201, amount: 100, expiresInMinutes: 1 });
      nowMs += 120_000;
      const payExp = await request(app)
        .post(`/api/v1/requests/${expReq.body.data.id}/pay`)
        .set('Authorization', `Bearer ${customer2Token}`)
        .send({ payerWalletId: 202 });
      expect(payExp.status).toBe(410);
    });

    test('dispute workflow rejects invalid transitions with 409 + allowedNextStates and enforces compliance role', async () => {
      const created = await request(app)
        .post('/api/v1/disputes')
        .set('Authorization', `Bearer ${customer1Token}`)
        .send({ transactionId: 1003, reason: 'Billing issue' });
      expect(created.status).toBe(201);
      const id = created.body.data.id;

      const badTransition = await request(app)
        .post(`/api/v1/disputes/${id}/transition`)
        .set('Authorization', `Bearer ${complianceToken}`)
        .send({ targetStatus: 'refunded' });
      expect(badTransition.status).toBe(409);
      expect(badTransition.body.allowedNextStates).toEqual(['disputed']);

      await request(app)
        .post(`/api/v1/disputes/${id}/transition`)
        .set('Authorization', `Bearer ${customer1Token}`)
        .send({ targetStatus: 'disputed' });
      await request(app)
        .post(`/api/v1/disputes/${id}/transition`)
        .set('Authorization', `Bearer ${customer1Token}`)
        .send({ targetStatus: 'under_review' });

      const forbidden = await request(app)
        .post(`/api/v1/disputes/${id}/transition`)
        .set('Authorization', `Bearer ${customer1Token}`)
        .send({ targetStatus: 'rejected' });
      expect(forbidden.status).toBe(403);

      const resolved = await request(app)
        .post(`/api/v1/disputes/${id}/transition`)
        .set('Authorization', `Bearer ${complianceToken}`)
        .send({ targetStatus: 'rejected', notes: 'Valid merchant proof' });
      expect(resolved.status).toBe(200);
      expect(resolved.body.dispute.status).toBe('rejected');
    });
  });
});
