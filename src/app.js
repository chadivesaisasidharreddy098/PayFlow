/**
 * PayFlow — Core FinTech REST API & Static Application Handler
 * Implements:
 *  - Zero-Trust HS256 JWT Authentication & RBAC (customer, merchant, compliance)
 *  - 24-Hour Idempotency-Key Replay Protection (`idempotency_keys`)
 *  - Transactional Transfers with Ascending Wallet Row Locking (`SELECT ... FOR UPDATE`)
 */

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const {
  signJwt,
  verifyJwt,
  verifyPassword,
  extractBearerToken,
  normalizeRole
} = require('./auth/jwt');
const { MemoryStore } = require('./db/memoryStore');
const { MySqlStore } = require('./db/mysqlDriver');
const { isValidPayflowVpa, buildQrPayload } = require('./addresses/vpaService');
const { generateGstInvoicePdf } = require('./invoices/gstInvoice');
const {
  extractCsvText,
  parseReconciliationCsv,
  reconcileTransactions
} = require('./reconciliation/reconcileEngine');
const { processDueLocks } = require('./locks/lockScheduler');

const STATIC_DIR = path.resolve(__dirname, '..', 'frontend');

const MIME_TYPES = {
  '.html': 'text/html; charset=UTF-8',
  '.css': 'text/css; charset=UTF-8',
  '.js': 'application/javascript; charset=UTF-8',
  '.json': 'application/json; charset=UTF-8',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon'
};

const VALID_WALLET_STATUSES = ['ACTIVE', 'FROZEN', 'BLOCKED', 'CLOSED'];

function readRawBody(req, maxBytes = 5 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    if (typeof req.body === 'string') {
      resolve(req.body);
      return;
    }
    if (req.body && typeof req.body === 'object') {
      resolve(JSON.stringify(req.body));
      return;
    }

    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      total += buf.length;
      if (total > maxBytes) {
        req.destroy();
        const err = new Error('Payload too large');
        err.statusCode = 413;
        reject(err);
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', (err) => reject(err));
  });
}

function parseRequestBody(req) {
  return new Promise((resolve, reject) => {
    if (req.body && typeof req.body === 'object') {
      resolve(req.body);
      return;
    }

    let body = '';
    req.on('data', (chunk) => {
      body += chunk.toString();
      if (body.length > 1e6) {
        req.destroy();
        const err = new Error('Payload too large');
        err.statusCode = 413;
        reject(err);
      }
    });
    req.on('end', () => {
      if (!body || !body.trim()) {
        resolve({});
        return;
      }
      try {
        resolve(JSON.parse(body));
      } catch (_) {
        const err = new Error('Malformed JSON payload');
        err.statusCode = 400;
        err.errorCode = 'INVALID_JSON';
        reject(err);
      }
    });
    req.on('error', (err) => reject(err));
  });
}

function sendJson(res, statusCode, data, extraHeaders = {}) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/json; charset=UTF-8',
    'Access-Control-Allow-Origin': '*',
    'Access-Control-Allow-Methods': 'GET, POST, PUT, DELETE, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, Idempotency-Key, X-Correlation-ID',
    'Access-Control-Expose-Headers': 'Idempotent-Replayed, X-Correlation-ID',
    ...extraHeaders
  });
  res.end(JSON.stringify(data, null, 2));
}

function sendPdf(res, statusCode, pdfBuffer, filename, correlationId) {
  res.writeHead(statusCode, {
    'Content-Type': 'application/pdf',
    'Content-Disposition': `attachment; filename="${filename}"`,
    'Content-Length': Buffer.byteLength(pdfBuffer),
    'X-Correlation-ID': correlationId,
    'Access-Control-Allow-Origin': '*'
  });
  res.end(pdfBuffer);
}

function hashPayload(body) {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify(body || {}))
    .digest('hex');
}

function parsePositiveAmount(raw) {
  const num = Number(raw);
  if (!Number.isFinite(num) || num <= 0) return null;
  return Math.round((num + Number.EPSILON) * 100) / 100;
}

function createApp(options = {}) {
  const store = options.store || (process.env.USE_MYSQL === 'true' ? MySqlStore.createFromEnv() : new MemoryStore());
  const jwtSecret = options.jwtSecret;
  const inFlightIdempotency = new Map();

  async function runWithIdempotency({ req, res, user, pathname, body, required, correlationId, handler }) {
    const rawKey = req.headers['idempotency-key'] || req.headers['Idempotency-Key'];
    const idempotencyKey = typeof rawKey === 'string' ? rawKey.trim() : '';

    if (required && !idempotencyKey) {
      return sendJson(res, 400, {
        status: 'ERROR',
        errorCode: 'MISSING_IDEMPOTENCY_KEY',
        message: 'Idempotency-Key header is required on this POST route',
        correlationId
      });
    }

    if (!idempotencyKey) {
      const result = await handler(null);
      return sendJson(res, result.statusCode || 200, { correlationId, ...result.body });
    }

    const requestHash = hashPayload(body);
    const flightKey = `${user.userId}:${req.method}:${pathname}:${idempotencyKey}`;

    // Wait for any concurrent in-flight request with the identical key
    while (inFlightIdempotency.has(flightKey)) {
      try {
        await inFlightIdempotency.get(flightKey);
      } catch (_) {}
    }

    const execPromise = (async () => {
      const cached = await store.checkIdempotency({
        key: idempotencyKey,
        userId: user.userId,
        method: req.method,
        path: pathname,
        requestHash
      });

      if (cached && cached.conflict) {
        return {
          statusCode: 409,
          replayed: false,
          body: {
            status: 'ERROR',
            errorCode: 'IDEMPOTENCY_CONFLICT',
            message: 'Idempotency-Key was already used with a different request payload'
          }
        };
      }

      if (cached && cached.replayed) {
        return {
          statusCode: cached.statusCode,
          replayed: true,
          body: cached.body
        };
      }

      const idempotencyMeta = {
        key: idempotencyKey,
        userId: user.userId,
        method: req.method,
        path: pathname,
        requestHash
      };

      const result = await handler(idempotencyMeta);
      const statusCode = result.statusCode || 200;
      const bodyWithCorr = { correlationId, ...result.body };

      // Ensure response is persisted even if handler didn't embed it in a DB txn
      if (!result.savedInTxn && typeof store.saveIdempotency === 'function') {
        await store.saveIdempotency({
          ...idempotencyMeta,
          statusCode,
          responseBody: bodyWithCorr
        });
      }

      return {
        statusCode,
        replayed: false,
        body: bodyWithCorr
      };
    })();

    inFlightIdempotency.set(flightKey, execPromise);
    try {
      const outcome = await execPromise;
      return sendJson(res, outcome.statusCode, outcome.body, {
        'Idempotent-Replayed': outcome.replayed ? 'true' : 'false',
        'X-Correlation-ID': correlationId
      });
    } finally {
      inFlightIdempotency.delete(flightKey);
    }
  }

  function requireAuth(req, res, correlationId) {
    const token = extractBearerToken(req);
    if (!token) {
      sendJson(res, 401, {
        status: 'ERROR',
        errorCode: 'UNAUTHORIZED',
        message: 'Missing or invalid Authorization Bearer token',
        correlationId
      });
      return null;
    }

    try {
      return verifyJwt(token, { secret: jwtSecret });
    } catch (err) {
      sendJson(res, 401, {
        status: 'ERROR',
        errorCode: 'INVALID_TOKEN',
        message: err.message || 'Invalid or expired JWT token',
        correlationId
      });
      return null;
    }
  }

  function requireRoles(user, allowedRoles, res, correlationId) {
    if (!allowedRoles.includes(user.role)) {
      sendJson(res, 403, {
        status: 'ERROR',
        errorCode: 'FORBIDDEN',
        message: `Role '${user.role}' is not authorized to access this resource`,
        correlationId
      });
      return false;
    }
    return true;
  }

  async function app(req, res) {
    const correlationId = req.headers['x-correlation-id'] || `pf-${Date.now().toString(36)}`;

    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Idempotency-Key, X-Correlation-ID');
    res.setHeader('Access-Control-Expose-Headers', 'Idempotent-Replayed, X-Correlation-ID');
    res.setHeader('X-Correlation-ID', correlationId);

    if (req.method === 'OPTIONS') {
      res.writeHead(204);
      res.end();
      return;
    }

    const urlObj = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
    const pathname = urlObj.pathname;

    // ==========================================
    // --- REST API Endpoints (/api/v1/...) ---
    // ==========================================

    if (pathname.startsWith('/api/v1/')) {
      try {
        // 0. Public Health Probe
        if (pathname === '/api/v1/health' && req.method === 'GET') {
          return sendJson(res, 200, {
            status: 'UP',
            engine: 'PayFlow Sovereign FinTech Transaction Core',
            version: '2.4.0',
            correlationId,
            timestamp: new Date().toISOString()
          });
        }

        // 1. Public Authentication Endpoints
        if (pathname === '/api/v1/auth/login' && req.method === 'POST') {
          const body = await parseRequestBody(req);
          const identifier = (body.username || body.email || '').trim();
          const password = body.password || '';

          if (!identifier || !password) {
            return sendJson(res, 400, {
              status: 'ERROR',
              errorCode: 'VALIDATION_ERROR',
              message: 'Username/email and password are required',
              correlationId
            });
          }

          const user = await store.findUserByUsername(identifier);
          if (!user || !verifyPassword(password, user.passwordHash || user.password_hash)) {
            return sendJson(res, 401, {
              status: 'ERROR',
              errorCode: 'INVALID_CREDENTIALS',
              message: 'Invalid username or password',
              correlationId
            });
          }

          if (user.status && user.status !== 'ACTIVE') {
            return sendJson(res, 403, {
              status: 'ERROR',
              errorCode: 'ACCOUNT_LOCKED',
              message: `User account is ${user.status}`,
              correlationId
            });
          }

          const role = normalizeRole(user.role);
          const token = signJwt(
            {
              sub: `user_${user.userId || user.user_id}`,
              userId: user.userId || user.user_id,
              customerId: user.customerId !== undefined ? user.customerId : user.customer_id,
              merchantId: user.merchantId || null,
              role,
              email: user.email
            },
            { secret: jwtSecret, expiresIn: 3600 }
          );

          return sendJson(res, 200, {
            status: 'SUCCESS',
            correlationId,
            data: {
              accessToken: token,
              tokenType: 'Bearer',
              expiresIn: 3600,
              role,
              userId: user.userId || user.user_id,
              customerId: user.customerId !== undefined ? user.customerId : user.customer_id
            }
          });
        }

        if (pathname === '/api/v1/auth/register' && req.method === 'POST') {
          const body = await parseRequestBody(req);
          const username = (body.username || '').trim();
          const email = (body.email || '').trim();
          const password = body.password || '';
          const fullName = (body.fullName || `${body.firstName || ''} ${body.lastName || ''}`).trim();

          if (!username || !email || password.length < 8) {
            return sendJson(res, 422, {
              status: 'ERROR',
              errorCode: 'VALIDATION_ERROR',
              message: 'Valid username, email, and password (min 8 chars) are required',
              correlationId
            });
          }

          if (typeof store.createCustomerUser !== 'function') {
            return sendJson(res, 501, { status: 'ERROR', message: 'Registration unavailable', correlationId });
          }

          const { user, wallet } = await store.createCustomerUser({ username, email, password, fullName });
          const token = signJwt(
            {
              sub: `user_${user.userId}`,
              userId: user.userId,
              customerId: user.customerId,
              role: 'customer',
              email: user.email
            },
            { secret: jwtSecret, expiresIn: 3600 }
          );

          return sendJson(res, 201, {
            status: 'SUCCESS',
            correlationId,
            data: {
              accessToken: token,
              tokenType: 'Bearer',
              expiresIn: 3600,
              role: 'customer',
              userId: user.userId,
              customerId: user.customerId,
              wallet
            }
          });
        }

        // --- All routes below require valid JWT authentication ---
        const user = requireAuth(req, res, correlationId);
        if (!user) return;

        // 2. Wallets List & Inquiry
        if (pathname === '/api/v1/wallets' && req.method === 'GET') {
          if (!requireRoles(user, ['customer', 'compliance'], res, correlationId)) return;
          const scopedCustomerId = user.role === 'customer' ? user.customerId : null;
          const data = await store.getWallets(scopedCustomerId);
          return sendJson(res, 200, { status: 'SUCCESS', correlationId, data });
        }

        const walletMatch = pathname.match(/^\/api\/v1\/wallets\/(\d+)$/);
        if (walletMatch && req.method === 'GET') {
          if (!requireRoles(user, ['customer', 'compliance'], res, correlationId)) return;
          const walletId = parseInt(walletMatch[1], 10);
          const wallet = await store.getWalletById(walletId);
          if (!wallet) {
            return sendJson(res, 404, { status: 'ERROR', message: `Wallet ${walletId} not found`, correlationId });
          }
          if (user.role === 'customer' && wallet.customerId !== user.customerId) {
            return sendJson(res, 403, {
              status: 'ERROR',
              errorCode: 'ACCESS_DENIED',
              message: 'Cannot access another customer wallet',
              correlationId
            });
          }
          return sendJson(res, 200, { status: 'SUCCESS', correlationId, data: wallet });
        }

        // 3. Wallet Status Toggle (Compliance Only)
        const statusMatch = pathname.match(/^\/api\/v1\/wallets\/(\d+)\/status$/);
        if (statusMatch && req.method === 'POST') {
          if (!requireRoles(user, ['compliance'], res, correlationId)) return;
          const walletId = parseInt(statusMatch[1], 10);
          const body = await parseRequestBody(req);

          return await runWithIdempotency({
            req,
            res,
            user,
            pathname,
            body,
            required: false,
            correlationId,
            handler: async () => {
              const existing = await store.getWalletById(walletId);
              if (!existing) {
                return { statusCode: 404, body: { status: 'ERROR', message: `Wallet ${walletId} not found` } };
              }
              const requestedStatus = body.status
                ? String(body.status).toUpperCase()
                : (existing.status === 'ACTIVE' ? 'BLOCKED' : 'ACTIVE');

              if (!VALID_WALLET_STATUSES.includes(requestedStatus)) {
                return {
                  statusCode: 400,
                  body: { status: 'ERROR', message: `Invalid wallet status '${requestedStatus}'` }
                };
              }

              const updated = await store.updateWalletStatus(walletId, requestedStatus);
              return {
                statusCode: 200,
                body: {
                  status: 'SUCCESS',
                  message: `Wallet ${updated.walletNumber} status updated to ${updated.status}`,
                  data: updated
                }
              };
            }
          });
        }

        // 4. Deposit Funds into Wallet (Customer Owner Only + Required Idempotency-Key)
        const depositMatch = pathname.match(/^\/api\/v1\/wallets\/(\d+)\/deposit$/);
        if (depositMatch && req.method === 'POST') {
          if (!requireRoles(user, ['customer'], res, correlationId)) return;
          const walletId = parseInt(depositMatch[1], 10);
          const body = await parseRequestBody(req);

          return await runWithIdempotency({
            req,
            res,
            user,
            pathname,
            body,
            required: true,
            correlationId,
            handler: async (idempotencyMeta) => {
              const wallet = await store.getWalletById(walletId);
              if (!wallet) {
                return { statusCode: 404, body: { status: 'ERROR', message: `Wallet ${walletId} not found` } };
              }
              if (wallet.customerId !== user.customerId) {
                return {
                  statusCode: 403,
                  body: { status: 'ERROR', errorCode: 'ACCESS_DENIED', message: 'Cannot deposit into another customer wallet' }
                };
              }

              const amount = parsePositiveAmount(body.amount);
              if (!amount) {
                return { statusCode: 400, body: { status: 'ERROR', message: 'Amount must be greater than zero' } };
              }

              const rail = body.rail || 'UPI 2.0 Instant';
              const result = await store.executeDeposit({
                walletId,
                amount,
                rail,
                idempotency: idempotencyMeta ? { ...idempotencyMeta } : null
              });
              return { statusCode: 200, savedInTxn: true, body: result };
            }
          });
        }

        // 5. Withdraw Funds (Customer Owner Only + Required Idempotency-Key)
        const withdrawMatch = pathname.match(/^\/api\/v1\/wallets\/(\d+)\/withdraw$/);
        if (withdrawMatch && req.method === 'POST') {
          if (!requireRoles(user, ['customer'], res, correlationId)) return;
          const walletId = parseInt(withdrawMatch[1], 10);
          const body = await parseRequestBody(req);

          return await runWithIdempotency({
            req,
            res,
            user,
            pathname,
            body,
            required: true,
            correlationId,
            handler: async (idempotencyMeta) => {
              const wallet = await store.getWalletById(walletId);
              if (!wallet) {
                return { statusCode: 404, body: { status: 'ERROR', message: `Wallet ${walletId} not found` } };
              }
              if (wallet.customerId !== user.customerId) {
                return {
                  statusCode: 403,
                  body: { status: 'ERROR', errorCode: 'ACCESS_DENIED', message: 'Cannot withdraw from another customer wallet' }
                };
              }

              const amount = parsePositiveAmount(body.amount);
              if (!amount) {
                return { statusCode: 400, body: { status: 'ERROR', message: 'Amount must be greater than zero' } };
              }

              const bank = body.bank || 'HDFC Bank';
              const result = await store.executeWithdraw({
                walletId,
                amount,
                bank,
                idempotency: idempotencyMeta ? { ...idempotencyMeta } : null
              });
              return { statusCode: 200, savedInTxn: true, body: result };
            }
          });
        }

        // 6. P2P Atomic Transfer (Customer Owner of sourceWalletId + Required Idempotency-Key + Ascending FOR UPDATE)
        if (pathname === '/api/v1/transfers' && req.method === 'POST') {
          if (!requireRoles(user, ['customer'], res, correlationId)) return;
          const body = await parseRequestBody(req);

          return await runWithIdempotency({
            req,
            res,
            user,
            pathname,
            body,
            required: true,
            correlationId,
            handler: async (idempotencyMeta) => {
              const sourceId = parseInt(body.sourceWalletId ?? body.senderWalletId, 10);
              const targetId = parseInt(body.targetWalletId ?? body.receiverWalletId, 10);
              const amount = parsePositiveAmount(body.amount);

              if (!Number.isInteger(sourceId) || !Number.isInteger(targetId)) {
                return { statusCode: 400, body: { status: 'ERROR', message: 'Valid sourceWalletId and targetWalletId are required' } };
              }
              if (!amount) {
                return { statusCode: 400, body: { status: 'ERROR', message: 'Transfer amount must be greater than zero' } };
              }

              const sourceWallet = await store.getWalletById(sourceId);
              if (!sourceWallet) {
                return { statusCode: 404, body: { status: 'ERROR', message: 'Source or target wallet not found' } };
              }
              if (sourceWallet.customerId !== user.customerId) {
                return {
                  statusCode: 403,
                  body: { status: 'ERROR', errorCode: 'ACCESS_DENIED', message: 'Cannot transfer from another customer wallet' }
                };
              }

              const result = await store.executeTransfer({
                sourceWalletId: sourceId,
                targetWalletId: targetId,
                amount,
                note: body.note || null,
                idempotency: idempotencyMeta ? { ...idempotencyMeta } : null
              });
              return { statusCode: 200, savedInTxn: true, body: result };
            }
          });
        }

        // 7. Merchant Payment Charge (Customer Owner or Merchant + Required Idempotency-Key)
        if (pathname === '/api/v1/payments/charge' && req.method === 'POST') {
          if (!requireRoles(user, ['customer', 'merchant'], res, correlationId)) return;
          const body = await parseRequestBody(req);

          return await runWithIdempotency({
            req,
            res,
            user,
            pathname,
            body,
            required: true,
            correlationId,
            handler: async (idempotencyMeta) => {
              const walletId = parseInt(body.walletId, 10);
              const amount = parsePositiveAmount(body.amount);
              const merchant = body.merchant || user.merchantId || 'AWS Cloud Infrastructure';

              if (!Number.isInteger(walletId)) {
                return { statusCode: 400, body: { status: 'ERROR', message: 'Valid walletId is required' } };
              }
              if (!amount) {
                return { statusCode: 400, body: { status: 'ERROR', message: 'Charge amount must be greater than zero' } };
              }

              const wallet = await store.getWalletById(walletId);
              if (!wallet) {
                return { statusCode: 404, body: { status: 'ERROR', message: 'Wallet not found' } };
              }
              if (user.role === 'customer' && wallet.customerId !== user.customerId) {
                return {
                  statusCode: 403,
                  body: { status: 'ERROR', errorCode: 'ACCESS_DENIED', message: 'Cannot charge another customer wallet' }
                };
              }

              const result = await store.executeCharge({
                walletId,
                amount,
                merchant,
                orderId: body.orderId || null,
                idempotency: idempotencyMeta ? { ...idempotencyMeta } : null
              });
              return { statusCode: 200, savedInTxn: true, body: result };
            }
          });
        }

        // 8. Merchant Payment Refund (Merchant or Compliance + Required Idempotency-Key)
        if (pathname === '/api/v1/payments/refund' && req.method === 'POST') {
          if (!requireRoles(user, ['merchant', 'compliance'], res, correlationId)) return;
          const body = await parseRequestBody(req);

          return await runWithIdempotency({
            req,
            res,
            user,
            pathname,
            body,
            required: true,
            correlationId,
            handler: async (idempotencyMeta) => {
              const paymentRef = (body.paymentRef || body.paymentId || '').trim();
              const amount = parsePositiveAmount(body.amount);

              if (!paymentRef) {
                return { statusCode: 400, body: { status: 'ERROR', message: 'paymentRef is required for refund' } };
              }
              if (!amount) {
                return { statusCode: 400, body: { status: 'ERROR', message: 'Refund amount must be greater than zero' } };
              }

              const result = await store.executeRefund({
                paymentRef,
                amount,
                reason: body.reason || null,
                idempotency: idempotencyMeta ? { ...idempotencyMeta } : null
              });
              return { statusCode: 200, savedInTxn: true, body: result };
            }
          });
        }

        // 9. Transactions History (Role-Scoped)
        if (pathname === '/api/v1/transactions' && req.method === 'GET') {
          if (!requireRoles(user, ['customer', 'merchant', 'compliance'], res, correlationId)) return;
          const walletIdParam = urlObj.searchParams.get('walletId');
          const walletId = walletIdParam ? parseInt(walletIdParam, 10) : null;

          if (walletId !== null && user.role === 'customer') {
            const w = await store.getWalletById(walletId);
            if (!w || w.customerId !== user.customerId) {
              return sendJson(res, 403, { status: 'ERROR', errorCode: 'ACCESS_DENIED', message: 'Forbidden wallet filter', correlationId });
            }
          }

          const data = await store.getTransactions({
            walletId,
            customerId: user.role === 'customer' ? user.customerId : null,
            types: user.role === 'merchant' ? ['PAYMENT', 'REFUND'] : null
          });
          return sendJson(res, 200, { status: 'SUCCESS', correlationId, data });
        }

        // 9b. Cryptographic Ledger Hash Chain Verification (Compliance Only)
        if (pathname === '/api/v1/ledger/verify' && req.method === 'GET') {
          if (!requireRoles(user, ['compliance'], res, correlationId)) return;
          const result = await store.verifyLedger();
          return sendJson(res, 200, result);
        }

        // 10. Beneficiaries
        if (pathname === '/api/v1/beneficiaries') {
          if (!requireRoles(user, ['customer', 'compliance'], res, correlationId)) return;
          if (req.method === 'GET') {
            const data = await store.getBeneficiaries(user.role === 'customer' ? user.customerId : null);
            return sendJson(res, 200, { status: 'SUCCESS', correlationId, data });
          }
          if (req.method === 'POST') {
            const body = await parseRequestBody(req);
            return await runWithIdempotency({
              req,
              res,
              user,
              pathname,
              body,
              required: false,
              correlationId,
              handler: async () => {
                if (!body.name || !body.acc) {
                  return { statusCode: 400, body: { status: 'ERROR', message: 'Name and account number are required' } };
                }
                const newBen = await store.addBeneficiary({
                  customerId: user.role === 'customer' ? user.customerId : (body.customerId || 101),
                  name: body.name,
                  bank: body.bank,
                  acc: body.acc,
                  ifsc: body.ifsc,
                  limit: body.limit
                });
                return { statusCode: 201, body: { status: 'SUCCESS', data: newBen } };
              }
            });
          }
        }

        // 11. Fraud Radar & Alerts (Compliance Only)
        if (pathname === '/api/v1/fraud/radar' && req.method === 'GET') {
          if (!requireRoles(user, ['compliance'], res, correlationId)) return;
          const radar = await store.getFraudRadar();
          return sendJson(res, 200, { status: 'SUCCESS', correlationId, ...radar });
        }

        if (pathname === '/api/v1/fraud/resolve' && req.method === 'POST') {
          if (!requireRoles(user, ['compliance'], res, correlationId)) return;
          const body = await parseRequestBody(req);
          return await runWithIdempotency({
            req,
            res,
            user,
            pathname,
            body,
            required: false,
            correlationId,
            handler: async () => {
              if (!body.alertId || !['APPROVED', 'LOCKED', 'BLOCKED'].includes(body.resolution)) {
                return { statusCode: 400, body: { status: 'ERROR', message: 'Valid alertId and resolution are required' } };
              }
              const result = await store.resolveFraudAlert(body.alertId, body.resolution);
              return { statusCode: 200, body: { status: 'SUCCESS', ...result } };
            }
          });
        }

        // 12. SMS Notifications Engine
        if (pathname === '/api/v1/sms' && req.method === 'GET') {
          if (!requireRoles(user, ['customer', 'compliance'], res, correlationId)) return;
          const data = await store.getSmsMessages(user.role === 'customer' ? user.customerId : null);
          return sendJson(res, 200, { status: 'SUCCESS', correlationId, data });
        }

        if (pathname === '/api/v1/sms/send' && req.method === 'POST') {
          if (!requireRoles(user, ['customer', 'merchant', 'compliance'], res, correlationId)) return;
          const body = await parseRequestBody(req);
          return await runWithIdempotency({
            req,
            res,
            user,
            pathname,
            body,
            required: false,
            correlationId,
            handler: async () => {
              const newSms = await store.addSmsMessage({
                customerId: user.role === 'customer' ? user.customerId : (body.customerId || 101),
                sender: body.sender,
                title: body.title,
                text: body.text,
                type: body.type
              });
              return {
                statusCode: 201,
                body: { status: 'SUCCESS', message: 'SMS notification dispatched to mobile handset', data: newSms }
              };
            }
          });
        }

        // 13. Standing Instructions & e-Mandates
        if (pathname === '/api/v1/mandates' && req.method === 'GET') {
          if (!requireRoles(user, ['customer', 'compliance'], res, correlationId)) return;
          const data = await store.getMandates(user.role === 'customer' ? user.customerId : null);
          return sendJson(res, 200, { status: 'SUCCESS', correlationId, data });
        }

        const mandateToggleMatch = pathname.match(/^\/api\/v1\/mandates\/([A-Za-z0-9-]+)\/toggle$/);
        if (mandateToggleMatch && req.method === 'POST') {
          if (!requireRoles(user, ['customer', 'compliance'], res, correlationId)) return;
          const mandateId = mandateToggleMatch[1];
          const body = await parseRequestBody(req);
          return await runWithIdempotency({
            req,
            res,
            user,
            pathname,
            body,
            required: false,
            correlationId,
            handler: async () => {
              const mandate = await store.toggleMandate(
                mandateId,
                user.role === 'customer' ? user.customerId : null
              );
              if (!mandate) {
                return { statusCode: 404, body: { status: 'ERROR', message: `Mandate ${mandateId} not found` } };
              }
              return {
                statusCode: 200,
                body: { status: 'SUCCESS', message: `Mandate ${mandate.name} is now ${mandate.status}`, data: mandate }
              };
            }
          });
        }

        // 14. Virtual Payment Address Lookup & QR Payload Generator
        const addrQrMatch = pathname.match(/^\/api\/v1\/addresses\/([^/]+)\/qr$/);
        if ((addrQrMatch || pathname === '/api/v1/qr') && req.method === 'GET') {
          if (!requireRoles(user, ['customer', 'merchant', 'compliance'], res, correlationId)) return;
          const rawVpa = addrQrMatch
            ? decodeURIComponent(addrQrMatch[1])
            : decodeURIComponent(urlObj.searchParams.get('vpa') || '');

          if (!isValidPayflowVpa(rawVpa)) {
            return sendJson(res, 400, {
              status: 'ERROR',
              errorCode: 'INVALID_VPA',
              message: 'Valid @payflow VPA is required (e.g. name@payflow)',
              correlationId
            });
          }

          const record = await store.getPayeeAddressByVpa(rawVpa);
          if (!record) {
            return sendJson(res, 404, {
              status: 'ERROR',
              errorCode: 'VPA_NOT_FOUND',
              message: `Payee address ${rawVpa} not found`,
              correlationId
            });
          }
          if (record.status !== 'ACTIVE') {
            return sendJson(res, 403, {
              status: 'ERROR',
              errorCode: 'VPA_INACTIVE',
              message: `Payee address ${record.vpa} is ${record.status}`,
              correlationId
            });
          }

          const qr = buildQrPayload({
            vpa: record.vpa,
            displayName: record.displayName,
            amount: urlObj.searchParams.get('amount'),
            currency: 'INR',
            note: urlObj.searchParams.get('note') || ''
          });
          return sendJson(res, 200, { status: 'SUCCESS', correlationId, ...qr });
        }

        const addrLookupMatch = pathname.match(/^\/api\/v1\/addresses\/([^/]+)$/);
        if (addrLookupMatch && req.method === 'GET') {
          if (!requireRoles(user, ['customer', 'merchant', 'compliance'], res, correlationId)) return;
          const rawVpa = decodeURIComponent(addrLookupMatch[1]);
          if (!isValidPayflowVpa(rawVpa)) {
            return sendJson(res, 400, {
              status: 'ERROR',
              errorCode: 'INVALID_VPA',
              message: 'Valid @payflow VPA is required (e.g. name@payflow)',
              correlationId
            });
          }
          const record = await store.getPayeeAddressByVpa(rawVpa);
          if (!record) {
            return sendJson(res, 404, {
              status: 'ERROR',
              errorCode: 'VPA_NOT_FOUND',
              message: `Payee address ${rawVpa} not found`,
              correlationId
            });
          }
          return sendJson(res, 200, { status: 'SUCCESS', correlationId, data: record });
        }

        // 15. Merchant GST Tax Invoice PDF Generator
        const invoicePdfMatch = pathname.match(/^\/api\/v1\/invoices\/([A-Za-z0-9-]+)\/pdf$/);
        if (invoicePdfMatch && req.method === 'GET') {
          if (!requireRoles(user, ['customer', 'merchant', 'compliance'], res, correlationId)) return;
          const paymentRef = invoicePdfMatch[1];
          const payment = await store.getPaymentForInvoice(paymentRef);
          if (!payment) {
            return sendJson(res, 404, {
              status: 'ERROR',
              errorCode: 'PAYMENT_NOT_FOUND',
              message: `Payment ${paymentRef} not found`,
              correlationId
            });
          }
          if (user.role === 'customer' && payment.customerId !== user.customerId) {
            return sendJson(res, 403, {
              status: 'ERROR',
              errorCode: 'ACCESS_DENIED',
              message: 'Forbidden: Invoice belongs to another customer',
              correlationId
            });
          }

          const { pdfBuffer, invoice } = await generateGstInvoicePdf({
            invoiceNumber: `INV-${payment.paymentRef}`,
            paymentRef: payment.paymentRef,
            orderId: payment.orderId,
            merchantName: payment.merchant,
            merchantGstin: urlObj.searchParams.get('gstin') || payment.merchantGstin || '29AABCA1234D1Z5',
            supplierStateCode: urlObj.searchParams.get('supplierStateCode') || payment.merchantStateCode || '29',
            customerName: payment.customerName,
            customerGstin: urlObj.searchParams.get('customerGstin') || null,
            recipientStateCode: urlObj.searchParams.get('recipientStateCode') || payment.customerStateCode || '36',
            taxableAmount: payment.amount,
            currency: payment.currency || 'INR',
            description: `Payment ${payment.paymentRef} (${payment.merchant})`
          });
          return sendPdf(res, 200, pdfBuffer, `${invoice.invoiceNumber}.pdf`, correlationId);
        }

        if (pathname === '/api/v1/invoices/gst' && req.method === 'POST') {
          if (!requireRoles(user, ['merchant', 'compliance'], res, correlationId)) return;
          const body = await parseRequestBody(req);
          const { pdfBuffer, invoice } = await generateGstInvoicePdf({
            invoiceNumber: body.invoiceNumber,
            issueDate: body.issueDate,
            paymentRef: body.paymentRef,
            orderId: body.orderId,
            merchantName: body.merchantName || user.merchantId || 'PayFlow Verified Merchant',
            merchantGstin: body.gstin || body.merchantGstin,
            supplierStateCode: body.supplierStateCode,
            customerName: body.customerName,
            customerGstin: body.customerGstin,
            recipientStateCode: body.recipientStateCode,
            taxableAmount: body.taxableAmount !== undefined ? body.taxableAmount : body.amount,
            gstRate: body.gstRate,
            currency: body.currency || 'INR',
            description: body.description
          });
          return sendPdf(res, 200, pdfBuffer, `${invoice.invoiceNumber}.pdf`, correlationId);
        }

        // 16. CSV Settlement Reconciliation Upload
        if (pathname === '/api/v1/reconciliation/upload' && req.method === 'POST') {
          if (!requireRoles(user, ['customer', 'merchant', 'compliance'], res, correlationId)) return;
          const rawBody = await readRawBody(req);
          const csvText = extractCsvText(rawBody, req.headers['content-type']);
          const csvRows = parseReconciliationCsv(csvText);
          const internalTxns = await store.getTransactions({
            customerId: user.role === 'customer' ? user.customerId : null
          });
          const report = reconcileTransactions(csvRows, internalTxns);
          return sendJson(res, 200, {
            status: 'SUCCESS',
            correlationId,
            ...report
          });
        }

        // 17. Round-Up Savings Vaults
        if (pathname === '/api/v1/vaults' && req.method === 'POST') {
          if (!requireRoles(user, ['customer', 'compliance'], res, correlationId)) return;
          const body = await parseRequestBody(req);
          const goalAmount = parsePositiveAmount(body.goalAmount);
          if (!goalAmount) {
            return sendJson(res, 400, { status: 'ERROR', message: 'goalAmount must be greater than zero', correlationId });
          }

          let walletId = body.walletId ? parseInt(body.walletId, 10) : null;
          if (!walletId && user.role === 'customer') {
            const owned = await store.getWallets(user.customerId);
            walletId = owned[0]?.walletId || null;
          }
          if (!Number.isInteger(walletId)) {
            return sendJson(res, 400, { status: 'ERROR', message: 'Valid walletId is required', correlationId });
          }

          const wallet = await store.getWalletById(walletId);
          if (!wallet) {
            return sendJson(res, 404, { status: 'ERROR', message: `Wallet ${walletId} not found`, correlationId });
          }
          if (user.role === 'customer' && wallet.customerId !== user.customerId) {
            return sendJson(res, 403, { status: 'ERROR', errorCode: 'ACCESS_DENIED', message: 'Cannot create vault for another customer wallet', correlationId });
          }

          const vault = await store.createVault({
            walletId,
            goalAmount,
            currency: body.currency || wallet.currency || 'INR'
          });
          return sendJson(res, 201, { status: 'SUCCESS', correlationId, data: vault });
        }

        const vaultMatch = pathname.match(/^\/api\/v1\/vaults\/(\d+)$/);
        if (vaultMatch && req.method === 'GET') {
          if (!requireRoles(user, ['customer', 'compliance'], res, correlationId)) return;
          const vault = await store.getVaultById(parseInt(vaultMatch[1], 10));
          if (!vault) {
            return sendJson(res, 404, { status: 'ERROR', message: 'Vault not found', correlationId });
          }
          const wallet = await store.getWalletById(vault.walletId);
          if (user.role === 'customer' && (!wallet || wallet.customerId !== user.customerId)) {
            return sendJson(res, 403, { status: 'ERROR', errorCode: 'ACCESS_DENIED', message: 'Cannot view another customer vault', correlationId });
          }
          return sendJson(res, 200, { status: 'SUCCESS', correlationId, data: vault });
        }

        // 18. Group Expense Splitting
        if (pathname === '/api/v1/groups' && req.method === 'POST') {
          if (!requireRoles(user, ['customer', 'merchant', 'compliance'], res, correlationId)) return;
          const body = await parseRequestBody(req);
          const name = String(body.name || '').trim();
          const members = Array.isArray(body.members) ? body.members : [];
          if (!name || members.length < 2) {
            return sendJson(res, 400, {
              status: 'ERROR',
              message: 'Group name and at least 2 members are required',
              correlationId
            });
          }
          const group = await store.createGroup({
            name,
            members,
            createdByUserId: user.userId,
            currency: body.currency || 'INR'
          });
          return sendJson(res, 201, { status: 'SUCCESS', correlationId, data: group });
        }

        const groupExpMatch = pathname.match(/^\/api\/v1\/groups\/(\d+)\/expenses$/);
        if (groupExpMatch && req.method === 'POST') {
          if (!requireRoles(user, ['customer', 'merchant', 'compliance'], res, correlationId)) return;
          const groupId = parseInt(groupExpMatch[1], 10);
          const body = await parseRequestBody(req);
          const totalAmount = parsePositiveAmount(body.totalAmount !== undefined ? body.totalAmount : body.amount);
          if (!totalAmount) {
            return sendJson(res, 400, { status: 'ERROR', message: 'totalAmount must be greater than zero', correlationId });
          }
          const expense = await store.addGroupExpense({
            groupId,
            paidByMemberId: body.paidByMemberId,
            paidByCustomerId: body.paidByCustomerId,
            description: body.description || 'Shared Expense',
            totalAmount,
            shares: body.shares || null
          });
          return sendJson(res, 201, { status: 'SUCCESS', correlationId, data: expense });
        }

        const groupSettleMatch = pathname.match(/^\/api\/v1\/groups\/(\d+)\/settlement$/);
        if (groupSettleMatch && req.method === 'GET') {
          if (!requireRoles(user, ['customer', 'merchant', 'compliance'], res, correlationId)) return;
          const settlement = await store.getGroupSettlement(parseInt(groupSettleMatch[1], 10));
          if (!settlement) {
            return sendJson(res, 404, { status: 'ERROR', message: 'Group not found', correlationId });
          }
          return sendJson(res, 200, { status: 'SUCCESS', correlationId, ...settlement });
        }

        // 19. Time-Locked Funds
        if (pathname === '/api/v1/locks' && req.method === 'GET') {
          if (!requireRoles(user, ['customer', 'compliance'], res, correlationId)) return;
          const walletIdParam = urlObj.searchParams.get('walletId');
          const walletId = walletIdParam ? parseInt(walletIdParam, 10) : null;
          if (walletId !== null && user.role === 'customer') {
            const w = await store.getWalletById(walletId);
            if (!w || w.customerId !== user.customerId) {
              return sendJson(res, 403, { status: 'ERROR', errorCode: 'ACCESS_DENIED', message: 'Forbidden wallet filter', correlationId });
            }
          }
          let locks = await store.getWalletLocks(walletId);
          if (user.role === 'customer' && walletId === null) {
            const ownedIds = new Set((await store.getWallets(user.customerId)).map((w) => w.walletId));
            locks = locks.filter((l) => ownedIds.has(l.walletId));
          }
          return sendJson(res, 200, { status: 'SUCCESS', correlationId, data: locks });
        }

        if (pathname === '/api/v1/locks' && req.method === 'POST') {
          if (!requireRoles(user, ['customer', 'compliance'], res, correlationId)) return;
          const body = await parseRequestBody(req);
          let walletId = body.walletId ? parseInt(body.walletId, 10) : null;
          if (!walletId && user.role === 'customer') {
            const owned = await store.getWallets(user.customerId);
            walletId = owned[0]?.walletId || null;
          }
          const amount = parsePositiveAmount(body.amount);
          if (!Number.isInteger(walletId) || !amount) {
            return sendJson(res, 400, { status: 'ERROR', message: 'Valid walletId and positive amount are required', correlationId });
          }
          if (!body.unlockAt && !body.unlockOnGoalId) {
            return sendJson(res, 400, { status: 'ERROR', message: 'Either unlockAt or unlockOnGoalId must be provided', correlationId });
          }
          const wallet = await store.getWalletById(walletId);
          if (!wallet) {
            return sendJson(res, 404, { status: 'ERROR', message: `Wallet ${walletId} not found`, correlationId });
          }
          if (user.role === 'customer' && wallet.customerId !== user.customerId) {
            return sendJson(res, 403, { status: 'ERROR', errorCode: 'ACCESS_DENIED', message: 'Cannot lock funds on another customer wallet', correlationId });
          }
          const created = await store.createWalletLock({
            walletId,
            amount,
            unlockAt: body.unlockAt || null,
            unlockOnGoalId: body.unlockOnGoalId || null
          });
          return sendJson(res, 201, { status: 'SUCCESS', correlationId, ...created });
        }

        if (pathname === '/api/v1/locks/release-due' && req.method === 'POST') {
          if (!requireRoles(user, ['compliance'], res, correlationId)) return;
          const released = await processDueLocks(store);
          return sendJson(res, 200, { status: 'SUCCESS', correlationId, ...released });
        }

        // 20. Budget Preflight (Read-only transfer validation & scoring)
        if (pathname === '/api/v1/transfers/preflight' && req.method === 'POST') {
          if (!requireRoles(user, ['customer', 'compliance'], res, correlationId)) return;
          const body = await parseRequestBody(req);
          const sourceWalletId = parseInt(body.sourceWalletId, 10);
          const targetWalletId = parseInt(body.targetWalletId, 10);
          const amount = parsePositiveAmount(body.amount);

          if (!Number.isInteger(sourceWalletId) || !Number.isInteger(targetWalletId)) {
            return sendJson(res, 400, { status: 'ERROR', message: 'Valid sourceWalletId and targetWalletId are required', correlationId });
          }
          if (!amount) {
            return sendJson(res, 400, { status: 'ERROR', message: 'Transfer amount must be greater than zero', correlationId });
          }

          const srcWallet = await store.getWalletById(sourceWalletId);
          if (srcWallet && user.role === 'customer' && srcWallet.customerId !== user.customerId) {
            return sendJson(res, 403, { status: 'ERROR', errorCode: 'ACCESS_DENIED', message: 'Cannot preflight another customer wallet', correlationId });
          }

          const preflight = await store.preflightTransfer({ sourceWalletId, targetWalletId, amount });
          return sendJson(res, 200, { status: 'SUCCESS', correlationId, ...preflight });
        }

        // 21. Payment Request Links
        if (pathname === '/api/v1/requests' && req.method === 'POST') {
          if (!requireRoles(user, ['customer', 'merchant', 'compliance'], res, correlationId)) return;
          const body = await parseRequestBody(req);
          let creatorWalletId = body.walletId ? parseInt(body.walletId, 10) : (body.creatorWalletId ? parseInt(body.creatorWalletId, 10) : null);
          if (!creatorWalletId && user.role === 'customer') {
            const owned = await store.getWallets(user.customerId);
            creatorWalletId = owned[0]?.walletId || null;
          }
          const amount = parsePositiveAmount(body.amount);
          if (!Number.isInteger(creatorWalletId) || !amount) {
            return sendJson(res, 400, { status: 'ERROR', message: 'Valid walletId and positive amount are required', correlationId });
          }
          const creatorWallet = await store.getWalletById(creatorWalletId);
          if (!creatorWallet) {
            return sendJson(res, 404, { status: 'ERROR', message: `Wallet ${creatorWalletId} not found`, correlationId });
          }
          if (user.role === 'customer' && creatorWallet.customerId !== user.customerId) {
            return sendJson(res, 403, { status: 'ERROR', errorCode: 'ACCESS_DENIED', message: 'Cannot create payment request for another customer wallet', correlationId });
          }
          const createdReq = await store.createPaymentRequest({
            creatorWalletId,
            amount,
            currency: body.currency || creatorWallet.currency || 'INR',
            description: body.description || '',
            expiresAt: body.expiresAt || null,
            expiresInMinutes: body.expiresInMinutes ?? null,
            maxUses: body.maxUses ?? 1
          });
          return sendJson(res, 201, { status: 'SUCCESS', correlationId, data: createdReq });
        }

        const reqPayMatch = pathname.match(/^\/api\/v1\/requests\/([A-Za-z0-9-]+)\/pay$/);
        if (reqPayMatch && req.method === 'POST') {
          if (!requireRoles(user, ['customer', 'compliance'], res, correlationId)) return;
          const requestId = reqPayMatch[1];
          const body = await parseRequestBody(req);
          return await runWithIdempotency({
            req,
            res,
            user,
            pathname,
            body,
            required: false,
            correlationId,
            handler: async (idempotencyMeta) => {
              let payerWalletId = body.payerWalletId ? parseInt(body.payerWalletId, 10) : (body.walletId ? parseInt(body.walletId, 10) : null);
              if (!payerWalletId && user.role === 'customer') {
                const owned = await store.getWallets(user.customerId);
                payerWalletId = owned[0]?.walletId || null;
              }
              if (!Number.isInteger(payerWalletId)) {
                return { statusCode: 400, body: { status: 'ERROR', message: 'Valid payerWalletId is required' } };
              }
              const payerWallet = await store.getWalletById(payerWalletId);
              if (!payerWallet) {
                return { statusCode: 404, body: { status: 'ERROR', message: `Wallet ${payerWalletId} not found` } };
              }
              if (user.role === 'customer' && payerWallet.customerId !== user.customerId) {
                return { statusCode: 403, body: { status: 'ERROR', errorCode: 'ACCESS_DENIED', message: 'Cannot pay from another customer wallet' } };
              }
              const result = await store.payPaymentRequest({
                requestId,
                payerWalletId,
                payerCustomerId: payerWallet.customerId,
                idempotency: idempotencyMeta ? { ...idempotencyMeta } : null
              });
              return { statusCode: 200, savedInTxn: true, body: result };
            }
          });
        }

        const reqLookupMatch = pathname.match(/^\/api\/v1\/requests\/([A-Za-z0-9-]+)$/);
        if (reqLookupMatch && req.method === 'GET') {
          if (!requireRoles(user, ['customer', 'merchant', 'compliance'], res, correlationId)) return;
          const reqObj = await store.getPaymentRequestById(reqLookupMatch[1]);
          if (!reqObj) {
            return sendJson(res, 404, { status: 'ERROR', message: 'Payment request not found', correlationId });
          }
          return sendJson(res, 200, { status: 'SUCCESS', correlationId, data: reqObj });
        }

        // 22. Dispute Workflow
        if (pathname === '/api/v1/disputes' && req.method === 'GET') {
          if (!requireRoles(user, ['customer', 'merchant', 'compliance'], res, correlationId)) return;
          const list = await store.getDisputes(user.role === 'customer' ? user.customerId : null);
          return sendJson(res, 200, { status: 'SUCCESS', correlationId, data: list });
        }

        if (pathname === '/api/v1/disputes' && req.method === 'POST') {
          if (!requireRoles(user, ['customer', 'merchant', 'compliance'], res, correlationId)) return;
          const body = await parseRequestBody(req);
          const transactionId = parseInt(body.transactionId, 10);
          if (!Number.isInteger(transactionId) || !String(body.reason || '').trim()) {
            return sendJson(res, 400, { status: 'ERROR', message: 'Valid transactionId and reason are required', correlationId });
          }
          const dispute = await store.createDispute({
            transactionId,
            openedByUserId: user.userId,
            reason: body.reason
          });
          return sendJson(res, 201, { status: 'SUCCESS', correlationId, data: dispute });
        }

        const disputeTransitionMatch = pathname.match(/^\/api\/v1\/disputes\/(\d+)\/transition$/);
        if (disputeTransitionMatch && req.method === 'POST') {
          if (!requireRoles(user, ['customer', 'merchant', 'compliance'], res, correlationId)) return;
          const disputeId = parseInt(disputeTransitionMatch[1], 10);
          const body = await parseRequestBody(req);
          const targetStatus = body.targetStatus || body.toStatus || body.status;
          if (!targetStatus) {
            return sendJson(res, 400, { status: 'ERROR', message: 'targetStatus is required', correlationId });
          }
          const transitioned = await store.transitionDispute({
            disputeId,
            targetStatus,
            userRole: user.role,
            userId: user.userId,
            notes: body.notes || null
          });
          return sendJson(res, 200, { status: 'SUCCESS', correlationId, ...transitioned });
        }

        const disputeGetMatch = pathname.match(/^\/api\/v1\/disputes\/(\d+)$/);
        if (disputeGetMatch && req.method === 'GET') {
          if (!requireRoles(user, ['customer', 'merchant', 'compliance'], res, correlationId)) return;
          const dispute = await store.getDisputeById(parseInt(disputeGetMatch[1], 10));
          if (!dispute) {
            return sendJson(res, 404, { status: 'ERROR', message: 'Dispute not found', correlationId });
          }
          return sendJson(res, 200, { status: 'SUCCESS', correlationId, data: dispute });
        }

        return sendJson(res, 404, { status: 'ERROR', message: 'API route not found', correlationId });
      } catch (err) {
        const statusCode = err.statusCode || 500;
        return sendJson(res, statusCode, {
          status: 'ERROR',
          errorCode: err.errorCode || (statusCode >= 500 ? 'INTERNAL_SERVER_ERROR' : 'REQUEST_ERROR'),
          message: err.message || 'Internal server error',
          ...(err.allowedNextStates ? { allowedNextStates: err.allowedNextStates } : {}),
          correlationId
        });
      }
    }

    // ==========================================
    // --- Static File Serving (Frontend UI) ---
    // ==========================================

    let reqPath = pathname;
    if (reqPath === '/' || reqPath === '') {
      reqPath = '/index.html';
    }

    const resolvedPath = path.resolve(STATIC_DIR, '.' + reqPath);
    if (!resolvedPath.startsWith(STATIC_DIR + path.sep) && resolvedPath !== STATIC_DIR) {
      res.writeHead(403, { 'Content-Type': 'text/plain' });
      res.end('403 Forbidden');
      return;
    }

    fs.stat(resolvedPath, (err, stats) => {
      if (err || !stats.isFile()) {
        res.writeHead(404, { 'Content-Type': 'text/plain' });
        res.end('404 Not Found');
        return;
      }

      const ext = path.extname(resolvedPath).toLowerCase();
      const contentType = MIME_TYPES[ext] || 'application/octet-stream';

      res.writeHead(200, { 'Content-Type': contentType });
      fs.createReadStream(resolvedPath).pipe(res);
    });
  }

  app.store = store;
  return app;
}

module.exports = { createApp };
