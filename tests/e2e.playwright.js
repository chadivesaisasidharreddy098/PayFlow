/**
 * PayFlow — Playwright End-to-End Frontend Verification Suite
 * Covers:
 *  1. Login by role (customer, merchant, compliance) + in-memory JWT + role control scoping
 *  2. P2P transfer with duplicate-click lock, Idempotency-Key replay notice & balance/hash feedback
 *  3. Ledger integrity badge states ("Ledger verified" -> "Chain broken at row #N")
 *  4. Fraud Radar alert expansion (score, reasons, metrics) & Approve/Lock resolution
 *  5. Keyboard ledger navigation & mobile (<768px) bottom tab bar
 */

const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const test = require('node:test');
const assert = require('node:assert/strict');
const { createApp } = require('../src/app');
const { MemoryStore } = require('../src/db/memoryStore');

function loadPlaywright() {
  for (const candidate of ['playwright', 'playwright-core']) {
    try {
      return require(candidate);
    } catch (_) {}
  }

  const npxRoot = path.join(process.env.LOCALAPPDATA || '', 'npm-cache', '_npx');
  if (fs.existsSync(npxRoot)) {
    for (const dir of fs.readdirSync(npxRoot)) {
      const pwPath = path.join(npxRoot, dir, 'node_modules', 'playwright');
      if (fs.existsSync(pwPath)) {
        return require(pwPath);
      }
    }
  }
  throw new Error('Playwright package could not be located');
}

function findChromeExecutable() {
  const candidates = [
    process.env.PLAYWRIGHT_CHROMIUM_EXECUTABLE_PATH,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe'
  ].filter(Boolean);
  return candidates.find((p) => fs.existsSync(p));
}

async function startServer() {
  const store = new MemoryStore();
  const app = createApp({ store });
  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  return {
    store,
    baseUrl: `http://127.0.0.1:${port}`,
    close: () => new Promise((resolve) => server.close(resolve))
  };
}

test('PayFlow Redesigned Frontend — Playwright E2E Suite', async (t) => {
  const pw = loadPlaywright();
  const executablePath = findChromeExecutable();
  const browser = await pw.chromium.launch({
    ...(executablePath ? { executablePath } : {}),
    headless: true,
    args: ['--no-sandbox', '--disable-gpu']
  });
  t.after(async () => browser.close());

  async function loginViaUi(page, baseUrl, username, password = 'Password#2026') {
    await page.goto(baseUrl, { waitUntil: 'networkidle' });
    await page.fill('#login-username', username);
    await page.fill('#login-password', password);
    await page.click('#login-submit-btn');
    await page.waitForSelector('#app-shell:not([hidden])');
  }

  await t.test('1. Login by role stores JWT in memory only and hides unauthorized controls', async () => {
    const srv = await startServer();
    const context = await browser.newContext();
    const page = await context.newPage();

    try {
      // Customer login
      await loginViaUi(page, srv.baseUrl, 'saisasidhar');
      assert.equal(await page.textContent('#current-role-badge'), 'CUSTOMER');
      assert.equal(await page.isVisible('#transfer-form'), true);
      assert.equal(await page.isVisible('#merchant-invoice-form'), false);
      assert.equal(await page.isVisible('#btn-verify-ledger'), false);
      assert.equal(await page.isVisible('#fraud-alerts-list'), false);

      // Verify zero Web Storage JWT persistence
      const storageCounts = await page.evaluate(() => ({
        local: window.localStorage.length,
        session: window.sessionStorage.length
      }));
      assert.deepEqual(storageCounts, { local: 0, session: 0 });

      // Reload clears in-memory session and returns to login screen
      await page.reload({ waitUntil: 'networkidle' });
      assert.equal(await page.isVisible('#login-screen'), true);
      assert.equal(await page.isVisible('#app-shell'), false);

      // Merchant login
      await loginViaUi(page, srv.baseUrl, 'merchant_aws');
      assert.equal(await page.textContent('#current-role-badge'), 'MERCHANT');
      assert.equal(await page.isVisible('#merchant-invoice-form'), true);
      assert.equal(await page.isVisible('#transfer-form'), false);
      assert.equal(await page.isVisible('#btn-verify-ledger'), false);

      // Compliance login
      await page.click('#btn-logout');
      await loginViaUi(page, srv.baseUrl, 'compliance_officer');
      assert.equal(await page.textContent('#current-role-badge'), 'COMPLIANCE');
      await page.waitForSelector('#fraud-empty:not([hidden])');
      assert.equal(await page.isVisible('#btn-verify-ledger'), true);
      assert.equal(await page.isVisible('#fraud-peak-score'), true);
      assert.equal(await page.isVisible('#btn-refresh-fraud'), true);
      assert.equal(await page.isVisible('#transfer-form'), false);
    } finally {
      await context.close();
      await srv.close();
    }
  });

  await t.test('2. Transfer duplicate-click lock, Idempotency replay message, animated balances & row hash highlight', async () => {
    const srv = await startServer();
    const context = await browser.newContext();
    const page = await context.newPage();

    try {
      await loginViaUi(page, srv.baseUrl, 'saisasidhar');
      await page.waitForSelector('#wallet-bal-201');
      assert.match(await page.textContent('#wallet-bal-201'), /12,48,500\.00/);

      // Hold the first POST /api/v1/transfers briefly to assert disabled state while pending
      let releaseRoute;
      const routeHeld = new Promise((r) => {
        releaseRoute = r;
      });
      let intercepted = false;
      await page.route('**/api/v1/transfers', async (route) => {
        if (!intercepted) {
          intercepted = true;
          setTimeout(() => releaseRoute(), 180);
          await routeHeld;
        }
        await route.continue();
      });

      await page.fill('#transfer-amount', '250');
      await page.fill('#transfer-target', '202');

      // Check budget preflight confirmation UI step without mutating state
      await page.click('#btn-preflight-transfer');
      await page.waitForSelector('#preflight-confirm-card:not([hidden])');
      assert.equal(await page.textContent('#preflight-status-pill'), 'ALLOWED');
      assert.match(await page.textContent('#preflight-metrics'), /Remaining Budget:/);
      assert.match(await page.textContent('#wallet-bal-201'), /12,48,500\.00/);
      await page.click('#btn-dismiss-preflight');

      const clickPromise = page.click('#btn-submit-transfer');
      await page.waitForFunction(() => document.getElementById('btn-submit-transfer')?.disabled === true);
      const busyAttr = await page.getAttribute('#btn-submit-transfer', 'aria-busy');
      assert.equal(busyAttr, 'true');
      await clickPromise;

      await page.waitForSelector('#transfer-feedback:not([hidden])');
      await page.waitForFunction(
        () => document.getElementById('wallet-bal-201')?.textContent?.includes('12,48,250.00'),
        null,
        { timeout: 2000 }
      );
      await page.waitForFunction(
        () => document.getElementById('wallet-bal-202')?.textContent?.includes('6,42,250.00'),
        null,
        { timeout: 2000 }
      );

      // Highlighted ledger row shows shortened hash with full 64-char hash in tooltip
      await page.waitForSelector('tr.ledger-row--highlight .hash-pill');
      const shortHash = await page.textContent('tr.ledger-row--highlight .hash-pill');
      const fullHashTitle = await page.getAttribute('tr.ledger-row--highlight .hash-pill', 'title');
      assert.ok(shortHash.includes('…'));
      assert.match(fullHashTitle, /^[a-f0-9]{64}$/);
      assert.match(await page.getAttribute('tr.ledger-row--highlight .fx-pill', 'title'), /Locked at transaction time/);

      // Keyboard navigation (ArrowDown + Enter opens dialog)
      const firstRow = page.locator('#ledger-tbody tr.ledger-row').first();
      await firstRow.focus();
      await page.keyboard.press('Enter');
      await page.waitForSelector('#tx-detail-dialog[open]');
      assert.match(await page.textContent('#tx-detail-body'), /fixed at transaction time/);
      await page.click('#btn-close-dialog');

      // Second identical submission triggers server Idempotent-Replayed: true banner
      await page.unroute('**/api/v1/transfers');
      await page.click('#btn-submit-transfer');
      await page.waitForFunction(
        () => document.getElementById('transfer-feedback')?.textContent?.includes('Duplicate request blocked, original result returned')
      );
      // Balance must NOT debit twice
      assert.match(await page.textContent('#wallet-bal-201'), /12,48,250\.00/);
    } finally {
      await context.close();
      await srv.close();
    }
  });

  await t.test('3. Ledger verify badge displays "Ledger verified" and detects corruption as "Chain broken at row #N"', async () => {
    const srv = await startServer();
    const context = await browser.newContext();
    const page = await context.newPage();

    try {
      await loginViaUi(page, srv.baseUrl, 'compliance_officer');
      await page.waitForFunction(
        () => document.getElementById('ledger-integrity-text')?.textContent === 'Ledger verified'
      );
      const verifiedClass = await page.getAttribute('#ledger-integrity-badge', 'class');
      assert.match(verifiedClass, /status-badge--verified/);

      // Corrupt seeded transaction 1002 on the backend store
      const targetRow = srv.store.transactions.find((txn) => txn.id === 1002);
      assert.ok(targetRow);
      targetRow.amount = 999999.00;

      await page.click('#btn-verify-ledger');
      await page.waitForFunction(
        () => document.getElementById('ledger-integrity-text')?.textContent === 'Chain broken at row #1002'
      );
      const flaggedClass = await page.getAttribute('#ledger-integrity-badge', 'class');
      assert.match(flaggedClass, /status-badge--flagged/);
    } finally {
      await context.close();
      await srv.close();
    }
  });

  await t.test('4. Fraud Radar expands flagged item and Approve/Lock calls POST /api/v1/fraud/resolve', async () => {
    const srv = await startServer();
    const context = await browser.newContext();
    const page = await context.newPage();

    try {
      // Seed an active flagged anomaly via customer transfer API (>3σ above seeded baseline)
      const custLogin = await fetch(`${srv.baseUrl}/api/v1/auth/login`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ username: 'saisasidhar', password: 'Password#2026' })
      });
      const custJwt = (await custLogin.json()).data.accessToken;

      const xferRes = await fetch(`${srv.baseUrl}/api/v1/transfers`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${custJwt}`,
          'Idempotency-Key': 'pw-fraud-seed-1'
        },
        body: JSON.stringify({ sourceWalletId: 201, targetWalletId: 202, amount: 900000 })
      });
      assert.equal(xferRes.status, 200);

      await loginViaUi(page, srv.baseUrl, 'compliance_officer');
      await page.waitForSelector('.fraud-card .fraud-expand-btn');

      // Expand flagged card -> verify risk score, human-readable reasons & metrics
      await page.click('.fraud-card .fraud-expand-btn');
      assert.equal(await page.getAttribute('.fraud-card .fraud-expand-btn', 'aria-expanded'), 'true');
      const cardDetails = await page.textContent('.fraud-card-details');
      assert.match(cardDetails, /standard deviations above 30-day mean/);
      assert.match(cardDetails, /30d Mean:/);

      // Click Approve -> resolves alert via POST /api/v1/fraud/resolve
      await page.click('.fraud-card .btn-resolve-fraud[data-resolution="APPROVED"]');
      await page.waitForSelector('#fraud-empty:not([hidden])');
      assert.equal(await page.textContent('#fraud-peak-score'), 'Score: 0');

      // Trigger a 2nd flagged alert via 10-min velocity (>5 transfers in 10 minutes) and test Lock resolution
      for (let i = 1; i <= 5; i++) {
        const vRes = await fetch(`${srv.baseUrl}/api/v1/transfers`, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${custJwt}`,
            'Idempotency-Key': `pw-fraud-vel-${i}`
          },
          body: JSON.stringify({ sourceWalletId: 201, targetWalletId: 202, amount: 100 })
        });
        assert.equal(vRes.status, 200);
      }
      await page.click('#btn-refresh-fraud');
      await page.waitForSelector('.fraud-card .fraud-expand-btn');
      await page.click('.fraud-card .fraud-expand-btn');
      await page.click('.fraud-card .btn-resolve-fraud[data-resolution="LOCKED"]');
      await page.waitForSelector('#fraud-empty:not([hidden])');

      // Verify responsive mobile bottom tab bar (<768px)
      await page.setViewportSize({ width: 375, height: 812 });
      assert.equal(await page.isVisible('#mobile-tabbar'), true);
      await page.click('.tabbar-btn[data-tab="ledger"]');
      assert.equal(await page.isVisible('#panel-ledger'), true);
      assert.equal(await page.isVisible('#panel-wallets'), false);

      // Verify newly added feature UI tabs & controls render and work end-to-end
      await page.setViewportSize({ width: 1280, height: 900 });
      await page.click('[data-center-tab="reconcile"]');
      await page.click('#btn-load-sample-recon');
      await page.click('#btn-upload-recon');
      await page.waitForSelector('#recon-summary-grid:not([hidden])');
      assert.match(await page.textContent('#recon-summary-grid'), /Matched: 1/);

      await page.click('[data-center-tab="disputes"]');
      await page.click('#btn-open-dispute');
      await page.waitForSelector('#disputes-list .fraud-card');

      await page.click('[data-left-tab="groups"]');
      await page.click('#btn-create-group');
      await page.waitForFunction(() => document.getElementById('group-id-input')?.value?.length > 0);
      await page.click('#btn-add-group-expense');
      await page.click('#btn-settle-group');
      await page.waitForFunction(() => document.getElementById('group-output')?.textContent?.includes('Minimal Settlement'));

      await page.click('[data-left-tab="requests"]');
      await page.click('#btn-lookup-vpa');
      await page.waitForFunction(() => document.getElementById('vpa-output')?.textContent?.includes('aws@payflow'));
      await page.click('#btn-generate-qr');
      await page.waitForFunction(() => document.getElementById('vpa-output')?.textContent?.includes('payflow://pay'));
    } finally {
      await context.close();
      await srv.close();
    }
  });
});
