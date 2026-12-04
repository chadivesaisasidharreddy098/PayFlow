/**
 * PayFlow — 500-Concurrent P2P Transfer Load & Conservation Verification Runner
 * Executes 500 concurrent HTTP POST /api/v1/transfers of 1.00 INR from Wallet 201 -> Wallet 202
 * using a Promise.all runner, measures latency/throughput, and asserts exact balance conservation.
 */

const assert = require('node:assert/strict');
const crypto = require('node:crypto');
const http = require('node:http');
const { performance } = require('node:perf_hooks');
const { createApp } = require('../src/app');
const { MemoryStore } = require('../src/db/memoryStore');

const CONCURRENT_TRANSFERS = 500;
const TRANSFER_AMOUNT = 1;
const WALLET_A = 201;
const WALLET_B = 202;

function percentile(sorted, p) {
  if (sorted.length === 0) return 0;
  const idx = Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1);
  return Number(sorted[idx].toFixed(2));
}

function roundMoney(val) {
  return Math.round((Number(val) + Number.EPSILON) * 100) / 100;
}

async function jsonRequest(baseUrl, method, path, { headers = {}, body = null, agent = undefined } = {}) {
  const url = new URL(path, baseUrl);
  const payload = body !== null ? JSON.stringify(body) : null;

  return new Promise((resolve, reject) => {
    const req = http.request(
      {
        hostname: url.hostname,
        port: url.port,
        path: url.pathname + url.search,
        method,
        agent,
        headers: {
          'Content-Type': 'application/json',
          ...(payload !== null ? { 'Content-Length': Buffer.byteLength(payload) } : {}),
          ...headers
        }
      },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => {
          const raw = Buffer.concat(chunks).toString('utf8');
          let data = null;
          try {
            data = JSON.parse(raw);
          } catch (_) {}
          resolve({ status: res.statusCode, data });
        });
      }
    );
    req.on('error', reject);
    if (payload !== null) {
      req.write(payload);
    }
    req.end();
  });
}

async function runLoadTest() {
  const store = new MemoryStore();
  const app = createApp({ store });
  const server = http.createServer(app);
  const agent = new http.Agent({ keepAlive: true, maxSockets: 64 });

  await new Promise((resolve) => server.listen({ port: 0, host: '127.0.0.1', backlog: 1024 }, resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const loginRes = await jsonRequest(baseUrl, 'POST', '/api/v1/auth/login', {
      agent,
      body: { username: 'saisasidhar', password: 'Password#2026' }
    });
    assert.strictEqual(loginRes.status, 200, 'Customer login failed');
    const token = loginRes.data.data.accessToken;

    const compLogin = await jsonRequest(baseUrl, 'POST', '/api/v1/auth/login', {
      agent,
      body: { username: 'compliance_officer', password: 'Password#2026' }
    });
    assert.strictEqual(compLogin.status, 200, 'Compliance login failed');
    const compToken = compLogin.data.data.accessToken;

    const initARes = await jsonRequest(baseUrl, 'GET', `/api/v1/wallets/${WALLET_A}`, {
      agent,
      headers: { Authorization: `Bearer ${token}` }
    });
    const initBRes = await jsonRequest(baseUrl, 'GET', `/api/v1/wallets/${WALLET_B}`, {
      agent,
      headers: { Authorization: `Bearer ${compToken}` }
    });

    const initialA = Number(initARes.data.data.balance);
    const initialB = Number(initBRes.data.data.balance);
    const expectedA = roundMoney(initialA - CONCURRENT_TRANSFERS * TRANSFER_AMOUNT);
    const expectedB = roundMoney(initialB + CONCURRENT_TRANSFERS * TRANSFER_AMOUNT);

    const runId = crypto.randomUUID().slice(0, 8);
    const latencies = [];
    const errorCounts = new Map();
    let succeeded = 0;
    let failed = 0;

    const tStart = performance.now();

    const tasks = Array.from({ length: CONCURRENT_TRANSFERS }, (_, i) => (async () => {
      const reqStart = performance.now();
      try {
        const r = await jsonRequest(baseUrl, 'POST', '/api/v1/transfers', {
          agent,
          headers: {
            Authorization: `Bearer ${token}`,
            'Idempotency-Key': `loadtest-${runId}-${i + 1}`
          },
          body: {
            sourceWalletId: WALLET_A,
            targetWalletId: WALLET_B,
            amount: TRANSFER_AMOUNT,
            note: `Loadtest #${i + 1}`
          }
        });
        latencies.push(performance.now() - reqStart);
        if (r.status === 200) {
          succeeded += 1;
        } else {
          failed += 1;
          const k = `HTTP_${r.status}:${r.data?.message || ''}`;
          errorCounts.set(k, (errorCounts.get(k) || 0) + 1);
        }
      } catch (err) {
        latencies.push(performance.now() - reqStart);
        failed += 1;
        const k = `ERR:${err.code || err.cause?.code || err.message}`;
        errorCounts.set(k, (errorCounts.get(k) || 0) + 1);
      }
    })());

    await Promise.all(tasks);
    const totalMs = performance.now() - tStart;
    if (errorCounts.size > 0) {
      console.error('Loadtest error breakdown:', Object.fromEntries(errorCounts));
    }

    const finalARes = await jsonRequest(baseUrl, 'GET', `/api/v1/wallets/${WALLET_A}`, {
      agent,
      headers: { Authorization: `Bearer ${token}` }
    });
    const finalBRes = await jsonRequest(baseUrl, 'GET', `/api/v1/wallets/${WALLET_B}`, {
      agent,
      headers: { Authorization: `Bearer ${compToken}` }
    });
    const verifyRes = await jsonRequest(baseUrl, 'GET', '/api/v1/ledger/verify', {
      agent,
      headers: { Authorization: `Bearer ${compToken}` }
    });

    const finalA = Number(finalARes.data.data.balance);
    const finalB = Number(finalBRes.data.data.balance);

    const sorted = [...latencies].sort((a, b) => a - b);
    const avgMs = sorted.reduce((acc, v) => acc + v, 0) / (sorted.length || 1);
    const throughputRps = (CONCURRENT_TRANSFERS / (totalMs / 1000));

    // Exact balance conservation assertions
    assert.strictEqual(succeeded, CONCURRENT_TRANSFERS, `Expected ${CONCURRENT_TRANSFERS} HTTP 200 responses, got ${succeeded}`);
    assert.strictEqual(failed, 0, `Expected 0 failed transfers, got ${failed}`);
    assert.strictEqual(finalA, expectedA, `Wallet ${WALLET_A} balance mismatch: expected ${expectedA}, got ${finalA}`);
    assert.strictEqual(finalB, expectedB, `Wallet ${WALLET_B} balance mismatch: expected ${expectedB}, got ${finalB}`);
    assert.strictEqual(
      roundMoney(finalA + finalB),
      roundMoney(initialA + initialB),
      'Combined system balance mismatch'
    );
    assert.deepStrictEqual(verifyRes.data, { valid: true }, 'Hash chain verification failed after load test');

    const resultRows = [
      { Metric: 'Concurrent Transfers', Value: CONCURRENT_TRANSFERS },
      { Metric: 'Amount / Transfer (INR)', Value: TRANSFER_AMOUNT.toFixed(2) },
      { Metric: 'HTTP 200 Succeeded / Failed', Value: `${succeeded} / ${failed}` },
      { Metric: 'Total Elapsed Time (ms)', Value: totalMs.toFixed(2) },
      { Metric: 'Throughput (req/sec)', Value: throughputRps.toFixed(2) },
      { Metric: 'Latency Min / Avg (ms)', Value: `${sorted[0].toFixed(2)} / ${avgMs.toFixed(2)}` },
      { Metric: 'Latency p50 / p95 / p99 / Max (ms)', Value: `${percentile(sorted, 50)} / ${percentile(sorted, 95)} / ${percentile(sorted, 99)} / ${sorted[sorted.length - 1].toFixed(2)}` },
      { Metric: `Wallet ${WALLET_A} (Initial -> Final)`, Value: `${initialA.toFixed(2)} -> ${finalA.toFixed(2)} (Expected: ${expectedA.toFixed(2)})` },
      { Metric: `Wallet ${WALLET_B} (Initial -> Final)`, Value: `${initialB.toFixed(2)} -> ${finalB.toFixed(2)} (Expected: ${expectedB.toFixed(2)})` },
      { Metric: 'Balance Conservation & Ledger Hash Chain', Value: 'PASS (valid: true)' }
    ];

    console.log('\nPayFlow 500-Concurrent P2P Transfer Load Test Results');
    console.table(resultRows);

    return {
      totalMs: Number(totalMs.toFixed(2)),
      throughputRps: Number(throughputRps.toFixed(2)),
      p50Ms: percentile(sorted, 50),
      p95Ms: percentile(sorted, 95),
      p99Ms: percentile(sorted, 99),
      maxMs: Number(sorted[sorted.length - 1].toFixed(2)),
      avgMs: Number(avgMs.toFixed(2)),
      succeeded,
      failed,
      initialA,
      finalA,
      initialB,
      finalB
    };
  } finally {
    agent.destroy();
    await new Promise((resolve) => server.close(resolve));
  }
}

if (require.main === module) {
  runLoadTest().catch((err) => {
    console.error('Load test failed:', err);
    process.exit(1);
  });
}

module.exports = { runLoadTest };
