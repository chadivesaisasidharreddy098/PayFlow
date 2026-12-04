/**
 * PayFlow — Parameterized MySQL 8.0 Transactional Repository (mysql2/promise)
 * Implements:
 *  - Parameterized SQL queries (zero string concatenation)
 *  - 24-hour Idempotency-Key persistence in `idempotency_keys`
 *  - Single ACID transaction with `SELECT ... FOR UPDATE` in ascending wallet_id order
 */

const crypto = require('crypto');
const {
  GENESIS_PREV_HASH,
  formatLedgerTimestamp,
  computeRowHash,
  verifyHashChain
} = require('../ledger/hashChain');
const {
  evaluateTransferRisk,
  computeUserBaseline,
  countRecentTransfers
} = require('../fraud/fraudEngine');
const { computeRoundUpDelta, computeVaultMetrics } = require('../vaults/vaultEngine');
const { buildEqualShares, computeGreedySettlement } = require('../groups/splitEngine');
const { validateDisputeTransition, getAllowedNextStates } = require('../disputes/disputeStateMachine');

const IDEMPOTENCY_TTL_HOURS = 24;

function roundMoney(val) {
  return Math.round((Number(val) + Number.EPSILON) * 100) / 100;
}

class MySqlStore {
  /**
   * @param {object} pool - mysql2/promise Pool or compatible mock/connection factory
   */
  constructor(pool) {
    this.pool = pool;
  }

  static createFromEnv() {
    let mysql;
    try {
      mysql = require('mysql2/promise');
    } catch (err) {
      throw new Error('mysql2 package is required when USE_MYSQL=true');
    }

    const pool = mysql.createPool({
      host: process.env.DB_HOST || '127.0.0.1',
      port: parseInt(process.env.DB_PORT || '3306', 10),
      user: process.env.DB_USER || 'root',
      password: process.env.DB_PASSWORD || '',
      database: process.env.DB_NAME || 'payflow_db',
      waitForConnections: true,
      connectionLimit: parseInt(process.env.DB_POOL_SIZE || '15', 10),
      decimalNumbers: true
    });

    return new MySqlStore(pool);
  }

  async close() {
    if (this.pool && typeof this.pool.end === 'function') {
      await this.pool.end();
    }
  }

  // --- Users & Auth ---

  async findUserByUsername(username) {
    const [rows] = await this.pool.execute(
      `SELECT u.user_id, u.username, u.email, u.password_hash, u.role, u.status, c.customer_id
       FROM users u
       LEFT JOIN customers c ON c.user_id = u.user_id
       WHERE u.username = ? OR u.email = ?
       LIMIT 1`,
      [username, username]
    );
    return rows[0] || null;
  }

  // --- Idempotency (24-hour TTL in `idempotency_keys` table) ---

  async checkIdempotency({ key, userId, method, path, requestHash }) {
    // Purge expired entry for this key if older than 24h
    await this.pool.execute(
      `DELETE FROM idempotency_keys
       WHERE idempotency_key = ? AND user_id = ? AND method = ? AND path = ? AND expires_at <= NOW()`,
      [key, userId, method, path]
    );

    const [rows] = await this.pool.execute(
      `SELECT request_hash, status_code, response_body, expires_at
       FROM idempotency_keys
       WHERE idempotency_key = ? AND user_id = ? AND method = ? AND path = ? AND expires_at > NOW()
       LIMIT 1`,
      [key, userId, method, path]
    );

    if (!rows.length) return null;
    const record = rows[0];
    if (record.request_hash !== requestHash) {
      return { conflict: true };
    }
    return {
      replayed: true,
      statusCode: record.status_code,
      body: typeof record.response_body === 'string' ? JSON.parse(record.response_body) : record.response_body
    };
  }

  async saveIdempotency({ key, userId, method, path, requestHash, statusCode, responseBody }, conn = null) {
    const executor = conn || this.pool;
    const serialized = JSON.stringify(responseBody);
    await executor.execute(
      `INSERT INTO idempotency_keys
         (idempotency_key, user_id, method, path, request_hash, status_code, response_body, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, NOW(), DATE_ADD(NOW(), INTERVAL ? HOUR))
       ON DUPLICATE KEY UPDATE
         request_hash = VALUES(request_hash),
         status_code = VALUES(status_code),
         response_body = VALUES(response_body),
         expires_at = VALUES(expires_at)`,
      [key, userId, method, path, requestHash, statusCode, serialized, IDEMPOTENCY_TTL_HOURS]
    );
  }

  // --- Wallets & Queries ---

  async getWallets(customerId = null) {
    if (customerId !== null) {
      const [rows] = await this.pool.execute(
        `SELECT wallet_id AS walletId, customer_id AS customerId, wallet_number AS walletNumber,
                balance, currency, daily_limit AS dailyLimit, status
         FROM wallets WHERE customer_id = ? ORDER BY wallet_id ASC`,
        [customerId]
      );
      return rows;
    }
    const [rows] = await this.pool.execute(
      `SELECT wallet_id AS walletId, customer_id AS customerId, wallet_number AS walletNumber,
              balance, currency, daily_limit AS dailyLimit, status
       FROM wallets ORDER BY wallet_id ASC`
    );
    return rows;
  }

  async getWalletById(walletId) {
    const [rows] = await this.pool.execute(
      `SELECT wallet_id AS walletId, customer_id AS customerId, wallet_number AS walletNumber,
              balance, currency, daily_limit AS dailyLimit, status
       FROM wallets WHERE wallet_id = ? LIMIT 1`,
      [walletId]
    );
    return rows[0] || null;
  }

  async updateWalletStatus(walletId, newStatus) {
    const [result] = await this.pool.execute(
      `UPDATE wallets SET status = ?, updated_at = NOW() WHERE wallet_id = ?`,
      [newStatus, walletId]
    );
    if (result.affectedRows === 0) return null;
    return this.getWalletById(walletId);
  }

  // --- Hash-Chained Ledger Insert (Inside Active Transaction) & Verification ---

  async _insertChainedTransaction(conn, {
    txnRef,
    walletId,
    type,
    amount,
    currency = 'INR',
    status = 'SUCCESS',
    relatedWalletId = null,
    parentTransactionId = null,
    description = null
  }) {
    const [tailRows] = await conn.execute(
      `SELECT row_hash FROM transactions ORDER BY transaction_id DESC LIMIT 1 FOR UPDATE`
    );
    const prevHash = tailRows[0]?.row_hash || GENESIS_PREV_HASH;
    const createdAt = formatLedgerTimestamp(new Date());

    const [insertRes] = await conn.execute(
      `INSERT INTO transactions
         (txn_ref, wallet_id, type, amount, fee, currency, status, related_wallet_id, parent_transaction_id, description, prev_hash, row_hash, created_at)
       VALUES (?, ?, ?, ?, 0.00, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        txnRef,
        walletId,
        type,
        amount,
        currency,
        status,
        relatedWalletId,
        parentTransactionId,
        description,
        prevHash,
        GENESIS_PREV_HASH,
        createdAt
      ]
    );

    const txnId = insertRes.insertId;
    const rowHash = computeRowHash({
      id: txnId,
      walletId,
      amount,
      currency,
      type,
      createdAt,
      prevHash
    });

    await conn.execute(
      `UPDATE transactions SET row_hash = ? WHERE transaction_id = ?`,
      [rowHash, txnId]
    );

    return {
      id: txnId,
      ref: txnRef,
      type,
      amount,
      currency,
      status,
      walletId,
      relatedWalletId,
      parentTransactionId,
      createdAt,
      prevHash,
      rowHash
    };
  }

  async verifyLedger() {
    const [rows] = await this.pool.execute(
      `SELECT transaction_id AS id,
              wallet_id AS walletId,
              amount,
              currency,
              type,
              DATE_FORMAT(created_at, '%Y-%m-%d %H:%i:%s') AS createdAt,
              prev_hash AS prevHash,
              row_hash AS rowHash
       FROM transactions
       ORDER BY transaction_id ASC`
    );
    return verifyHashChain(rows);
  }

  // --- Atomic P2P Transfer with Ascending SELECT ... FOR UPDATE Locking ---

  async executeTransfer({ sourceWalletId, targetWalletId, amount, note, idempotency }) {
    if (sourceWalletId === targetWalletId) {
      const err = new Error('Source and target wallets cannot be identical');
      err.statusCode = 400;
      throw err;
    }

    const conn = await this.pool.getConnection();
    try {
      await conn.beginTransaction();

      // Always lock wallets in strictly ascending wallet_id order to prevent deadlocks
      const firstId = Math.min(sourceWalletId, targetWalletId);
      const secondId = Math.max(sourceWalletId, targetWalletId);

      const [firstRows] = await conn.execute(
        `SELECT wallet_id AS walletId, customer_id AS customerId, wallet_number AS walletNumber,
                balance, currency, daily_limit AS dailyLimit, status
         FROM wallets WHERE wallet_id = ? FOR UPDATE`,
        [firstId]
      );
      const [secondRows] = await conn.execute(
        `SELECT wallet_id AS walletId, customer_id AS customerId, wallet_number AS walletNumber,
                balance, currency, daily_limit AS dailyLimit, status
         FROM wallets WHERE wallet_id = ? FOR UPDATE`,
        [secondId]
      );

      const lockedMap = new Map();
      if (firstRows[0]) lockedMap.set(Number(firstRows[0].walletId), firstRows[0]);
      if (secondRows[0]) lockedMap.set(Number(secondRows[0].walletId), secondRows[0]);

      const sourceWallet = lockedMap.get(sourceWalletId);
      const targetWallet = lockedMap.get(targetWalletId);

      if (!sourceWallet || !targetWallet) {
        await conn.rollback();
        const err = new Error('Source or target wallet not found');
        err.statusCode = 404;
        throw err;
      }
      if (sourceWallet.status !== 'ACTIVE') {
        await conn.rollback();
        const err = new Error(`Source wallet is ${sourceWallet.status}`);
        err.statusCode = 403;
        throw err;
      }
      if (targetWallet.status !== 'ACTIVE') {
        await conn.rollback();
        const err = new Error(`Target wallet is ${targetWallet.status}`);
        err.statusCode = 403;
        throw err;
      }
      const [rawLockRows] = await conn.execute(
        `SELECT COALESCE(SUM(amount), 0.00) AS lockedAmount
         FROM wallet_locks
         WHERE wallet_id = ? AND status = 'LOCKED'`,
        [sourceWalletId]
      );
      const lockedAmount = Number(Array.isArray(rawLockRows) ? rawLockRows[0]?.lockedAmount || 0 : 0);
      const availableBalance = roundMoney(Number(sourceWallet.balance) - lockedAmount);

      const [rawVaultRows] = await conn.execute(
        `SELECT id, wallet_id AS walletId, goal_amount AS goalAmount, saved_amount AS savedAmount, currency
         FROM vaults WHERE wallet_id = ? ORDER BY id ASC LIMIT 1 FOR UPDATE`,
        [sourceWalletId]
      );
      const senderVault = Array.isArray(rawVaultRows) && rawVaultRows[0] ? rawVaultRows[0] : null;
      const roundUpDelta = senderVault ? computeRoundUpDelta(amount) : 0;
      const totalDebitRequired = roundMoney(amount + roundUpDelta);

      if (lockedAmount > 0 && availableBalance < totalDebitRequired) {
        await conn.rollback();
        const err = new Error('Transfer exceeds available balance after time-locked funds');
        err.statusCode = 422;
        err.errorCode = 'INSUFFICIENT_AVAILABLE_BALANCE';
        throw err;
      }

      if (Number(sourceWallet.balance) < totalDebitRequired) {
        await conn.rollback();
        const err = new Error('Insufficient balance in source wallet');
        err.statusCode = 400;
        throw err;
      }

      const [spentRows] = await conn.execute(
        `SELECT COALESCE(SUM(amount), 0.00) AS spentToday
         FROM transactions
         WHERE wallet_id = ?
           AND type IN ('WITHDRAWAL', 'TRANSFER_DEBIT', 'PAYMENT', 'VAULT_ROUNDUP')
           AND status = 'SUCCESS'
           AND DATE(created_at) = CURDATE()`,
        [sourceWalletId]
      );
      const spentToday = Number(spentRows[0]?.spentToday || 0);
      if (roundMoney(spentToday + totalDebitRequired) > Number(sourceWallet.dailyLimit)) {
        await conn.rollback();
        const err = new Error('Transfer exceeds daily wallet limit');
        err.statusCode = 400;
        throw err;
      }

      const [rawHistoryRows] = await conn.execute(
        `SELECT t.transaction_id AS id,
                t.wallet_id AS walletId,
                w.customer_id AS customerId,
                t.amount,
                t.type,
                t.status,
                t.created_at AS createdAt
         FROM transactions t
         JOIN wallets w ON w.wallet_id = t.wallet_id
         WHERE w.customer_id = ?
           AND t.status NOT IN ('FAILED', 'CANCELLED')
           AND t.created_at >= DATE_SUB(NOW(), INTERVAL 30 DAY)`,
        [sourceWallet.customerId]
      );
      const historyRows = Array.isArray(rawHistoryRows) ? rawHistoryRows : [];
      const fraudEvaluation = evaluateTransferRisk({
        userTransactions: historyRows,
        amount,
        nowMs: Date.now(),
        includeCandidateInVelocity: true
      });

      await conn.execute(
        `UPDATE wallets SET balance = balance - ?, updated_at = NOW() WHERE wallet_id = ?`,
        [totalDebitRequired, sourceWalletId]
      );
      await conn.execute(
        `UPDATE wallets SET balance = balance + ?, updated_at = NOW() WHERE wallet_id = ?`,
        [amount, targetWalletId]
      );

      const debitRef = `TXN-${crypto.randomUUID().slice(0, 12).toUpperCase()}-DEB`;
      const creditRef = `TXN-${crypto.randomUUID().slice(0, 12).toUpperCase()}-CRE`;
      const desc = note || `P2P Transfer ${sourceWallet.walletNumber} -> ${targetWallet.walletNumber}`;

      const debitTxn = await this._insertChainedTransaction(conn, {
        txnRef: debitRef,
        walletId: sourceWalletId,
        type: 'TRANSFER_DEBIT',
        amount,
        currency: sourceWallet.currency,
        status: 'SUCCESS',
        relatedWalletId: targetWalletId,
        description: desc
      });

      const creditTxn = await this._insertChainedTransaction(conn, {
        txnRef: creditRef,
        walletId: targetWalletId,
        type: 'TRANSFER_CREDIT',
        amount,
        currency: targetWallet.currency,
        status: 'SUCCESS',
        relatedWalletId: sourceWalletId,
        parentTransactionId: debitTxn.id,
        description: desc
      });

      let vaultRoundUp = null;
      if (senderVault && roundUpDelta > 0) {
        const nextSaved = roundMoney(Number(senderVault.savedAmount) + roundUpDelta);
        await conn.execute(
          `UPDATE vaults SET saved_amount = ?, updated_at = NOW() WHERE id = ?`,
          [nextSaved, senderVault.id]
        );
        const ruTxn = await this._insertChainedTransaction(conn, {
          txnRef: `TXN-${crypto.randomUUID().slice(0, 12).toUpperCase()}-RND`,
          walletId: sourceWalletId,
          type: 'VAULT_ROUNDUP',
          amount: roundUpDelta,
          currency: senderVault.currency,
          status: 'SUCCESS',
          parentTransactionId: debitTxn.id,
          description: `Round-up savings to Vault #${senderVault.id}`
        });
        vaultRoundUp = {
          vaultId: senderVault.id,
          roundUpDelta,
          savedAmount: nextSaved,
          goalAmount: Number(senderVault.goalAmount),
          transaction: ruTxn
        };
        if (nextSaved >= Number(senderVault.goalAmount)) {
          await conn.execute(
            `UPDATE wallet_locks SET status = 'UNLOCKED', unlocked_at = NOW()
             WHERE unlock_on_goal_id = ? AND status = 'LOCKED'`,
            [senderVault.id]
          );
        }
      }

      let fraudAlert = null;
      if (fraudEvaluation.flagged) {
        const m = fraudEvaluation.metrics;
        const amountFlagged =
          m.sampleCount >= 2 &&
          (m.stdDevAmount > 0 ? m.amount > m.meanAmount + 3 * m.stdDevAmount : m.amount > m.meanAmount);
        const velocityFlagged = m.transfersIn10Min > m.velocityLimit;
        const ruleCode = [
          ...(amountFlagged ? ['AMOUNT_ABOVE_3SIGMA'] : []),
          ...(velocityFlagged ? ['HIGH_VELOCITY_10M'] : [])
        ].join('+') || 'BASELINE_ANOMALY';
        const riskLevel = fraudEvaluation.riskScore >= 85
          ? 'CRITICAL'
          : fraudEvaluation.riskScore >= 60
            ? 'HIGH'
            : 'MEDIUM';
        const dbDecision = fraudEvaluation.decision === 'HIGH_RISK' ? 'SUSPICIOUS' : fraudEvaluation.decision;
        const reasonPayload = JSON.stringify({
          reasons: fraudEvaluation.reasons,
          metrics: fraudEvaluation.metrics
        });
        const [alertRes] = await conn.execute(
          `INSERT INTO fraud_alerts
             (transaction_id, rule_code, risk_level, score, decision, reason, review_status)
           VALUES (?, ?, ?, ?, ?, ?, 'FLAGGED')`,
          [debitTxn.id, ruleCode, riskLevel, fraudEvaluation.riskScore, dbDecision, reasonPayload]
        );
        fraudAlert = {
          id: `ALT-${alertRes?.insertId || debitTxn.id}`,
          transactionId: debitTxn.id,
          txnRef: debitRef,
          walletId: sourceWalletId,
          customerId: sourceWallet.customerId,
          title: amountFlagged && velocityFlagged
            ? '3σ Amount & Velocity Spike Detected'
            : velocityFlagged
              ? 'High Transfer Velocity Spike'
              : 'Statistical Amount Anomaly (>3σ)',
          riskScore: fraudEvaluation.riskScore,
          decision: fraudEvaluation.decision,
          reasons: fraudEvaluation.reasons,
          metrics: fraudEvaluation.metrics,
          details: fraudEvaluation.reasons.join(' | '),
          status: 'PENDING_REVIEW',
          createdAt: debitTxn.createdAt
        };
      }

      const updatedSource = {
        ...sourceWallet,
        balance: roundMoney(Number(sourceWallet.balance) - totalDebitRequired),
        lockedAmount,
        availableBalance: roundMoney(Number(sourceWallet.balance) - totalDebitRequired - lockedAmount)
      };
      const updatedTarget = { ...targetWallet, balance: roundMoney(Number(targetWallet.balance) + amount) };

      const responseBody = {
        status: 'SUCCESS',
        message: `P2P Transfer of ₹${amount} completed atomically`,
        sourceWallet: updatedSource,
        targetWallet: updatedTarget,
        transaction: debitTxn,
        creditTransaction: creditTxn,
        fraudEvaluation,
        ...(fraudAlert ? { fraudAlert } : {}),
        ...(vaultRoundUp ? { vaultRoundUp } : {})
      };

      if (idempotency) {
        await this.saveIdempotency({ ...idempotency, statusCode: 200, responseBody }, conn);
      }

      await conn.commit();
      return responseBody;
    } catch (err) {
      try {
        await conn.rollback();
      } catch (_) {}
      throw err;
    } finally {
      conn.release();
    }
  }

  // --- Deposit inside transaction with row lock ---

  async executeDeposit({ walletId, amount, rail, idempotency }) {
    const conn = await this.pool.getConnection();
    try {
      await conn.beginTransaction();

      const [rows] = await conn.execute(
        `SELECT wallet_id AS walletId, customer_id AS customerId, wallet_number AS walletNumber,
                balance, currency, daily_limit AS dailyLimit, status
         FROM wallets WHERE wallet_id = ? FOR UPDATE`,
        [walletId]
      );
      const wallet = rows[0];
      if (!wallet) {
        await conn.rollback();
        const err = new Error(`Wallet ${walletId} not found`);
        err.statusCode = 404;
        throw err;
      }
      if (wallet.status !== 'ACTIVE') {
        await conn.rollback();
        const err = new Error(`Wallet is currently ${wallet.status}`);
        err.statusCode = 403;
        throw err;
      }

      await conn.execute(
        `UPDATE wallets SET balance = balance + ?, updated_at = NOW() WHERE wallet_id = ?`,
        [amount, walletId]
      );

      const ref = `TXN-${crypto.randomUUID().slice(0, 12).toUpperCase()}-DEP`;
      const txn = await this._insertChainedTransaction(conn, {
        txnRef: ref,
        walletId,
        type: 'DEPOSIT',
        amount,
        currency: wallet.currency,
        status: 'SUCCESS',
        description: `Funding Inflow via ${rail}`
      });

      const updatedWallet = { ...wallet, balance: roundMoney(Number(wallet.balance) + amount) };
      const responseBody = {
        status: 'SUCCESS',
        message: `Successfully deposited ₹${amount} to wallet ${wallet.walletNumber}`,
        wallet: updatedWallet,
        transaction: {
          ...txn,
          counterparty: `Funding Inflow via ${rail}`
        }
      };

      if (idempotency) {
        await this.saveIdempotency({ ...idempotency, statusCode: 200, responseBody }, conn);
      }

      await conn.commit();
      return responseBody;
    } catch (err) {
      try {
        await conn.rollback();
      } catch (_) {}
      throw err;
    } finally {
      conn.release();
    }
  }

  // --- Withdraw inside transaction with row lock ---

  async executeWithdraw({ walletId, amount, bank, idempotency }) {
    const conn = await this.pool.getConnection();
    try {
      await conn.beginTransaction();

      const [rows] = await conn.execute(
        `SELECT wallet_id AS walletId, customer_id AS customerId, wallet_number AS walletNumber,
                balance, currency, daily_limit AS dailyLimit, status
         FROM wallets WHERE wallet_id = ? FOR UPDATE`,
        [walletId]
      );
      const wallet = rows[0];
      if (!wallet) {
        await conn.rollback();
        const err = new Error(`Wallet ${walletId} not found`);
        err.statusCode = 404;
        throw err;
      }
      if (wallet.status !== 'ACTIVE') {
        await conn.rollback();
        const err = new Error(`Wallet is currently ${wallet.status}`);
        err.statusCode = 403;
        throw err;
      }
      if (Number(wallet.balance) < amount) {
        await conn.rollback();
        const err = new Error('Insufficient funds available');
        err.statusCode = 400;
        throw err;
      }

      const [spentRows] = await conn.execute(
        `SELECT COALESCE(SUM(amount), 0.00) AS spentToday
         FROM transactions
         WHERE wallet_id = ?
           AND type IN ('WITHDRAWAL', 'TRANSFER_DEBIT', 'PAYMENT')
           AND status = 'SUCCESS'
           AND DATE(created_at) = CURDATE()`,
        [walletId]
      );
      if (roundMoney(Number(spentRows[0]?.spentToday || 0) + amount) > Number(wallet.dailyLimit)) {
        await conn.rollback();
        const err = new Error('Withdrawal exceeds daily wallet limit');
        err.statusCode = 400;
        throw err;
      }

      await conn.execute(
        `UPDATE wallets SET balance = balance - ?, updated_at = NOW() WHERE wallet_id = ?`,
        [amount, walletId]
      );

      const ref = `TXN-${crypto.randomUUID().slice(0, 12).toUpperCase()}-WTH`;
      const txn = await this._insertChainedTransaction(conn, {
        txnRef: ref,
        walletId,
        type: 'WITHDRAWAL',
        amount,
        currency: wallet.currency,
        status: 'SUCCESS',
        description: `Payout to ${bank}`
      });

      const updatedWallet = { ...wallet, balance: roundMoney(Number(wallet.balance) - amount) };
      const responseBody = {
        status: 'SUCCESS',
        message: `Successfully withdrew ₹${amount} to ${bank}`,
        wallet: updatedWallet,
        transaction: {
          ...txn,
          counterparty: `Payout to ${bank}`
        }
      };

      if (idempotency) {
        await this.saveIdempotency({ ...idempotency, statusCode: 200, responseBody }, conn);
      }

      await conn.commit();
      return responseBody;
    } catch (err) {
      try {
        await conn.rollback();
      } catch (_) {}
      throw err;
    } finally {
      conn.release();
    }
  }

  // --- Merchant Charge inside transaction ---

  async executeCharge({ walletId, amount, merchant, orderId, idempotency }) {
    const conn = await this.pool.getConnection();
    try {
      await conn.beginTransaction();

      const [rows] = await conn.execute(
        `SELECT wallet_id AS walletId, customer_id AS customerId, wallet_number AS walletNumber,
                balance, currency, daily_limit AS dailyLimit, status
         FROM wallets WHERE wallet_id = ? FOR UPDATE`,
        [walletId]
      );
      const wallet = rows[0];
      if (!wallet) {
        await conn.rollback();
        const err = new Error('Wallet not found');
        err.statusCode = 404;
        throw err;
      }
      if (wallet.status !== 'ACTIVE') {
        await conn.rollback();
        const err = new Error('Card is blocked');
        err.statusCode = 403;
        throw err;
      }
      if (Number(wallet.balance) < amount) {
        await conn.rollback();
        const err = new Error('Insufficient funds');
        err.statusCode = 400;
        throw err;
      }

      await conn.execute(
        `UPDATE wallets SET balance = balance - ?, updated_at = NOW() WHERE wallet_id = ?`,
        [amount, walletId]
      );

      const txnRef = `TXN-${crypto.randomUUID().slice(0, 12).toUpperCase()}-MCH`;
      const paymentRef = `PAY-${crypto.randomUUID().slice(0, 12).toUpperCase()}`;
      const effectiveOrderId = orderId || `ORD-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;

      const txn = await this._insertChainedTransaction(conn, {
        txnRef,
        walletId,
        type: 'PAYMENT',
        amount,
        currency: wallet.currency,
        status: 'SUCCESS',
        description: merchant
      });

      await conn.execute(
        `INSERT INTO payments (payment_ref, transaction_id, merchant_id, order_id, amount, refunded_amount, payment_method, gateway_name, status, created_at)
         VALUES (?, ?, ?, ?, ?, 0.00, 'WALLET', 'PAYFLOW_CORE', 'SUCCESS', NOW())`,
        [paymentRef, txn.id, merchant, effectiveOrderId, amount]
      );

      const responseBody = {
        status: 'SUCCESS',
        message: `Paid ₹${amount} to ${merchant}`,
        payment: {
          paymentRef,
          orderId: effectiveOrderId,
          merchant,
          amount,
          refundedAmount: 0,
          status: 'SUCCESS',
          walletId
        },
        transaction: {
          ...txn,
          counterparty: merchant
        }
      };

      if (idempotency) {
        await this.saveIdempotency({ ...idempotency, statusCode: 200, responseBody }, conn);
      }

      await conn.commit();
      return responseBody;
    } catch (err) {
      try {
        await conn.rollback();
      } catch (_) {}
      throw err;
    } finally {
      conn.release();
    }
  }

  // --- Refund inside transaction with row lock on payment & wallet ---

  async executeRefund({ paymentRef, amount, reason, idempotency }) {
    const conn = await this.pool.getConnection();
    try {
      await conn.beginTransaction();

      const [payRows] = await conn.execute(
        `SELECT p.payment_id, p.payment_ref, p.transaction_id, p.merchant_id, p.amount, p.refunded_amount, p.status, t.wallet_id
         FROM payments p
         JOIN transactions t ON t.transaction_id = p.transaction_id
         WHERE p.payment_ref = ? FOR UPDATE`,
        [paymentRef]
      );
      const payment = payRows[0];
      if (!payment) {
        await conn.rollback();
        const err = new Error('Payment not found');
        err.statusCode = 404;
        throw err;
      }

      const [wRows] = await conn.execute(
        `SELECT wallet_id AS walletId, balance, currency, status FROM wallets WHERE wallet_id = ? FOR UPDATE`,
        [payment.wallet_id]
      );
      const wallet = wRows[0];
      if (!wallet) {
        await conn.rollback();
        const err = new Error('Wallet not found');
        err.statusCode = 404;
        throw err;
      }

      const remainingRefundable = roundMoney(Number(payment.amount) - Number(payment.refunded_amount));
      if (amount > remainingRefundable) {
        await conn.rollback();
        const err = new Error(`Refund exceeds remaining refundable amount (₹${remainingRefundable})`);
        err.statusCode = 400;
        throw err;
      }

      const newRefundedTotal = roundMoney(Number(payment.refunded_amount) + amount);
      const newPayStatus = newRefundedTotal >= Number(payment.amount) ? 'REFUNDED' : 'SUCCESS';

      await conn.execute(
        `UPDATE payments SET refunded_amount = ?, status = ?, updated_at = NOW() WHERE payment_id = ?`,
        [newRefundedTotal, newPayStatus, payment.payment_id]
      );
      await conn.execute(
        `UPDATE wallets SET balance = balance + ?, updated_at = NOW() WHERE wallet_id = ?`,
        [amount, wallet.walletId]
      );

      const ref = `TXN-${crypto.randomUUID().slice(0, 12).toUpperCase()}-RFD`;
      const txn = await this._insertChainedTransaction(conn, {
        txnRef: ref,
        walletId: wallet.walletId,
        type: 'REFUND',
        amount,
        currency: wallet.currency,
        status: 'SUCCESS',
        parentTransactionId: payment.transaction_id,
        description: `Refund: ${payment.merchant_id}${reason ? ` (${reason})` : ''}`
      });

      const responseBody = {
        status: 'SUCCESS',
        message: `Refund of ₹${amount} credited`,
        payment: {
          paymentRef: payment.payment_ref,
          refundedAmount: newRefundedTotal,
          status: newPayStatus
        },
        transaction: {
          ...txn,
          counterparty: `Refund: ${payment.merchant_id}`
        }
      };

      if (idempotency) {
        await this.saveIdempotency({ ...idempotency, statusCode: 200, responseBody }, conn);
      }

      await conn.commit();
      return responseBody;
    } catch (err) {
      try {
        await conn.rollback();
      } catch (_) {}
      throw err;
    } finally {
      conn.release();
    }
  }

  async getFraudRadar() {
    const [alertRows] = await this.pool.execute(
      `SELECT fa.alert_id, fa.transaction_id, fa.rule_code, fa.risk_level, fa.score,
              fa.decision, fa.reason, fa.review_status, fa.created_at,
              t.txn_ref, t.wallet_id, w.customer_id
       FROM fraud_alerts fa
       JOIN transactions t ON t.transaction_id = fa.transaction_id
       JOIN wallets w ON w.wallet_id = t.wallet_id
       ORDER BY fa.alert_id DESC
       LIMIT 100`
    );

    const [historyRows] = await this.pool.execute(
      `SELECT t.transaction_id AS id, t.wallet_id AS walletId, w.customer_id AS customerId,
              t.amount, t.type, t.status, t.created_at AS createdAt, c.full_name AS fullName
       FROM transactions t
       JOIN wallets w ON w.wallet_id = t.wallet_id
       JOIN customers c ON c.customer_id = w.customer_id
       WHERE t.status NOT IN ('FAILED', 'CANCELLED')
         AND t.created_at >= DATE_SUB(NOW(), INTERVAL 30 DAY)`
    );

    const byCustomer = new Map();
    for (const row of Array.isArray(historyRows) ? historyRows : []) {
      const cid = Number(row.customerId);
      if (!byCustomer.has(cid)) {
        byCustomer.set(cid, { name: row.fullName, txns: [] });
      }
      byCustomer.get(cid).txns.push(row);
    }

    const nowMs = Date.now();
    const baselines = Array.from(byCustomer.entries()).map(([customerId, entry]) => {
      const baseline = computeUserBaseline(entry.txns, nowMs);
      const transfersIn10Min = countRecentTransfers(entry.txns, nowMs);
      return {
        customerId,
        customerName: entry.name || `Customer #${customerId}`,
        ...baseline,
        transfersIn10Min
      };
    });

    const alerts = (Array.isArray(alertRows) ? alertRows : []).map((row) => {
      let parsed = {};
      try {
        parsed = JSON.parse(row.reason || '{}');
      } catch (_) {
        parsed = { reasons: row.reason ? [row.reason] : [] };
      }
      const reasons = Array.isArray(parsed.reasons) ? parsed.reasons : [String(row.reason || '')];
      return {
        id: `ALT-${row.alert_id}`,
        transactionId: row.transaction_id,
        txnRef: row.txn_ref,
        walletId: row.wallet_id,
        customerId: row.customer_id,
        title: row.rule_code,
        riskScore: Number(row.score),
        decision: row.decision,
        reasons,
        metrics: parsed.metrics || {},
        details: reasons.join(' | '),
        status: row.review_status === 'FLAGGED' ? 'PENDING_REVIEW' : row.review_status,
        createdAt: row.created_at
      };
    });

    const active = alerts.filter((a) => a.status === 'PENDING_REVIEW');
    const fraudScore = active.length
      ? Math.max(...active.map((a) => Number(a.riskScore) || 0))
      : 0;

    return { fraudScore, alerts, baselines };
  }

  async resolveFraudAlert(alertId, resolution) {
    const numericId = Number(String(alertId).replace(/^ALT-/i, ''));
    const reviewStatus = resolution === 'APPROVED' ? 'APPROVED' : 'CONFIRMED_FRAUD';
    const [res] = await this.pool.execute(
      `UPDATE fraud_alerts SET review_status = ?, reviewed_at = NOW() WHERE alert_id = ?`,
      [reviewStatus, numericId]
    );
    if (!res?.affectedRows) {
      const err = new Error('Fraud alert not found');
      err.statusCode = 404;
      throw err;
    }
    const radar = await this.getFraudRadar();
    return { alert: radar.alerts.find((a) => a.id === `ALT-${numericId}`) || { id: alertId, status: resolution }, fraudScore: radar.fraudScore };
  }

  async getPayeeAddressByVpa(rawVpa) {
    const normalized = String(rawVpa || '').trim().toLowerCase();
    const [rows] = await this.pool.execute(
      `SELECT address_id AS addressId,
              vpa,
              wallet_id AS walletId,
              customer_id AS customerId,
              display_name AS displayName,
              entity_type AS entityType,
              gstin,
              state_code AS stateCode,
              status,
              created_at AS createdAt
       FROM payee_addresses
       WHERE vpa = ?
       LIMIT 1`,
      [normalized]
    );
    return rows[0] || null;
  }

  async getPaymentForInvoice(paymentRef) {
    const [rows] = await this.pool.execute(
      `SELECT p.payment_ref AS paymentRef,
              p.transaction_id AS transactionId,
              p.merchant_id AS merchant,
              p.order_id AS orderId,
              p.amount,
              p.refunded_amount AS refundedAmount,
              p.status,
              t.wallet_id AS walletId,
              w.customer_id AS customerId,
              w.currency,
              CONCAT(c.first_name, ' ', c.last_name) AS customerName,
              pa.gstin AS merchantGstin,
              pa.state_code AS merchantStateCode
       FROM payments p
       JOIN transactions t ON t.transaction_id = p.transaction_id
       JOIN wallets w ON w.wallet_id = t.wallet_id
       JOIN customers c ON c.customer_id = w.customer_id
       LEFT JOIN payee_addresses pa ON pa.display_name = p.merchant_id AND pa.entity_type = 'MERCHANT'
       WHERE p.payment_ref = ?
       LIMIT 1`,
      [paymentRef]
    );
    return rows[0] || null;
  }

  async getTransactions({ walletId = null, customerId = null } = {}) {
    const conditions = [];
    const params = [];

    if (customerId !== null && customerId !== undefined) {
      conditions.push('w.customer_id = ?');
      params.push(customerId);
    }
    if (walletId !== null && walletId !== undefined) {
      conditions.push('t.wallet_id = ?');
      params.push(walletId);
    }

    const whereSql = conditions.length ? `WHERE ${conditions.join(' AND ')}` : '';
    const [rows] = await this.pool.execute(
      `SELECT t.transaction_id AS id,
              t.txn_ref AS ref,
              t.wallet_id AS walletId,
              w.customer_id AS customerId,
              t.type,
              t.amount,
              t.currency,
              t.status,
              t.description AS counterparty,
              DATE_FORMAT(t.created_at, '%Y-%m-%d %H:%i:%s') AS createdAt
       FROM transactions t
       JOIN wallets w ON w.wallet_id = t.wallet_id
       ${whereSql}
       ORDER BY t.transaction_id DESC`,
      params
    );
    return Array.isArray(rows) ? rows : [];
  }

  async createVault({ walletId, goalAmount, currency = 'INR' }) {
    const [res] = await this.pool.execute(
      `INSERT INTO vaults (wallet_id, goal_amount, saved_amount, currency) VALUES (?, ?, 0.00, ?)`,
      [walletId, roundMoney(goalAmount), currency]
    );
    return this.getVaultById(res.insertId);
  }

  async getVaultById(vaultId) {
    const [rows] = await this.pool.execute(
      `SELECT id, wallet_id AS walletId, goal_amount AS goalAmount, saved_amount AS savedAmount, currency, created_at AS createdAt
       FROM vaults WHERE id = ? LIMIT 1`,
      [vaultId]
    );
    if (!rows[0]) return null;
    const vault = {
      ...rows[0],
      goalAmount: Number(rows[0].goalAmount),
      savedAmount: Number(rows[0].savedAmount)
    };
    const [ruRows] = await this.pool.execute(
      `SELECT amount, type, status, created_at AS createdAt
       FROM transactions
       WHERE wallet_id = ? AND type = 'VAULT_ROUNDUP' AND created_at >= DATE_SUB(NOW(), INTERVAL 30 DAY)`,
      [vault.walletId]
    );
    return { ...vault, ...computeVaultMetrics(vault, ruRows || [], Date.now()) };
  }

  async createGroup({ name, members = [], createdByUserId, currency = 'INR' }) {
    const conn = await this.pool.getConnection();
    try {
      await conn.beginTransaction();
      const [gRes] = await conn.execute(
        `INSERT INTO \`groups\` (name, created_by_user_id, currency) VALUES (?, ?, ?)`,
        [name, createdByUserId, currency]
      );
      const groupId = gRes.insertId;
      const insertedMembers = [];
      for (const m of members) {
        const customerId = typeof m === 'object' && m.customerId ? Number(m.customerId) : null;
        const displayName = typeof m === 'string' ? m : (m.displayName || m.name);
        const [mRes] = await conn.execute(
          `INSERT INTO group_members (group_id, customer_id, display_name) VALUES (?, ?, ?)`,
          [groupId, customerId, displayName]
        );
        insertedMembers.push({ id: mRes.insertId, customerId, displayName });
      }
      await conn.commit();
      return { id: groupId, name, currency, members: insertedMembers };
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }

  async addGroupExpense({ groupId, paidByMemberId, description, totalAmount, shares = null }) {
    const conn = await this.pool.getConnection();
    try {
      await conn.beginTransaction();
      const [members] = await conn.execute(
        `SELECT id, customer_id AS customerId, display_name AS displayName FROM group_members WHERE group_id = ?`,
        [groupId]
      );
      const computedShares = Array.isArray(shares) && shares.length > 0
        ? shares.map((s) => ({ memberId: Number(s.memberId), shareAmount: roundMoney(s.amount ?? s.shareAmount) }))
        : buildEqualShares(totalAmount, members);

      const [expRes] = await conn.execute(
        `INSERT INTO group_expenses (group_id, paid_by_member_id, description, total_amount) VALUES (?, ?, ?, ?)`,
        [groupId, paidByMemberId, description, roundMoney(totalAmount)]
      );
      const expenseId = expRes.insertId;
      for (const s of computedShares) {
        await conn.execute(
          `INSERT INTO group_expense_shares (expense_id, member_id, share_amount) VALUES (?, ?, ?)`,
          [expenseId, s.memberId, s.shareAmount]
        );
      }
      await conn.commit();
      return { id: expenseId, groupId, paidByMemberId, description, totalAmount: roundMoney(totalAmount), shares: computedShares };
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }

  async getGroupSettlement(groupId) {
    const [gRows] = await this.pool.execute(`SELECT id, name, currency FROM \`groups\` WHERE id = ? LIMIT 1`, [groupId]);
    if (!gRows[0]) return null;
    const [members] = await this.pool.execute(
      `SELECT id, customer_id AS customerId, display_name AS displayName FROM group_members WHERE group_id = ?`,
      [groupId]
    );
    const [expRows] = await this.pool.execute(
      `SELECT id, paid_by_member_id AS paidByMemberId, total_amount AS totalAmount FROM group_expenses WHERE group_id = ?`,
      [groupId]
    );
    const [shareRows] = await this.pool.execute(
      `SELECT s.expense_id AS expenseId, s.member_id AS memberId, s.share_amount AS shareAmount
       FROM group_expense_shares s JOIN group_expenses e ON e.id = s.expense_id WHERE e.group_id = ?`,
      [groupId]
    );
    const expenses = expRows.map((e) => ({
      ...e,
      shares: shareRows.filter((s) => s.expenseId === e.id)
    }));
    return {
      groupId: gRows[0].id,
      groupName: gRows[0].name,
      currency: gRows[0].currency,
      memberCount: members.length,
      ...computeGreedySettlement(members, expenses)
    };
  }

  async createWalletLock({ walletId, amount, unlockAt = null, unlockOnGoalId = null }) {
    const [res] = await this.pool.execute(
      `INSERT INTO wallet_locks (wallet_id, amount, unlock_at, unlock_on_goal_id, status) VALUES (?, ?, ?, ?, 'LOCKED')`,
      [walletId, roundMoney(amount), unlockAt, unlockOnGoalId]
    );
    return { id: res.insertId, walletId, amount: roundMoney(amount), unlockAt, unlockOnGoalId, status: 'LOCKED' };
  }

  async releaseDueLocks() {
    const conn = await this.pool.getConnection();
    const releasedLocks = [];
    try {
      await conn.beginTransaction();
      const [dueRows] = await conn.execute(
        `SELECT l.id, l.wallet_id AS walletId, l.amount, w.currency
         FROM wallet_locks l
         JOIN wallets w ON w.wallet_id = l.wallet_id
         LEFT JOIN vaults v ON v.id = l.unlock_on_goal_id
         WHERE l.status = 'LOCKED'
           AND ((l.unlock_at IS NOT NULL AND l.unlock_at <= NOW())
             OR (l.unlock_on_goal_id IS NOT NULL AND v.saved_amount >= v.goal_amount))
         FOR UPDATE`
      );
      for (const lock of dueRows) {
        await conn.execute(`UPDATE wallet_locks SET status = 'UNLOCKED', unlocked_at = NOW() WHERE id = ?`, [lock.id]);
        const txn = await this._insertChainedTransaction(conn, {
          txnRef: `TXN-${crypto.randomUUID().slice(0, 12).toUpperCase()}-ULK`,
          walletId: lock.walletId,
          type: 'LOCK_RELEASE',
          amount: Number(lock.amount),
          currency: lock.currency || 'INR',
          status: 'SUCCESS',
          description: `Time-Lock #${lock.id} Released`
        });
        releasedLocks.push({ lock, transaction: txn });
      }
      await conn.commit();
      return { releasedCount: releasedLocks.length, releasedLocks };
    } catch (err) {
      await conn.rollback();
      throw err;
    } finally {
      conn.release();
    }
  }

  async preflightTransfer({ sourceWalletId, targetWalletId, amount }) {
    const sourceWallet = await this.getWalletById(sourceWalletId);
    const targetWallet = await this.getWalletById(targetWalletId);
    const reasons = [];
    if (!sourceWallet) {
      return { allowed: false, remainingBudget: 0, projectedFraudScore: 0, dailyLimitExceeded: false, reasons: ['Source wallet not found'] };
    }
    const [lockRows] = await this.pool.execute(
      `SELECT COALESCE(SUM(amount), 0.00) AS lockedAmount FROM wallet_locks WHERE wallet_id = ? AND status = 'LOCKED'`,
      [sourceWalletId]
    );
    const lockedAmount = Number(lockRows[0]?.lockedAmount || 0);
    const availableBalance = roundMoney(Number(sourceWallet.balance) - lockedAmount);
    const [spentRows] = await this.pool.execute(
      `SELECT COALESCE(SUM(amount), 0.00) AS spentToday FROM transactions
       WHERE wallet_id = ? AND type IN ('WITHDRAWAL', 'TRANSFER_DEBIT', 'PAYMENT', 'VAULT_ROUNDUP') AND status = 'SUCCESS' AND DATE(created_at) = CURDATE()`,
      [sourceWalletId]
    );
    const spentToday = Number(spentRows[0]?.spentToday || 0);
    const dailyLimitExceeded = roundMoney(spentToday + amount) > Number(sourceWallet.dailyLimit);
    if (dailyLimitExceeded) reasons.push('Transfer exceeds daily wallet limit');
    if (availableBalance < amount) reasons.push('Insufficient available balance');
    const history = await this.getTransactions({ customerId: sourceWallet.customerId });
    const fraudEval = evaluateTransferRisk({ userTransactions: history, amount, nowMs: Date.now(), includeCandidateInVelocity: true });
    if (fraudEval.flagged) reasons.push(...fraudEval.reasons);
    return {
      allowed: Boolean(targetWallet) && sourceWalletId !== targetWalletId && availableBalance >= amount && !dailyLimitExceeded,
      remainingBudget: roundMoney(Math.max(0, Number(sourceWallet.dailyLimit) - spentToday - amount)),
      projectedFraudScore: fraudEval.riskScore,
      dailyLimitExceeded,
      reasons,
      lockedAmount,
      availableBalance
    };
  }

  async createPaymentRequest({ creatorWalletId, amount, currency = 'INR', description = '', expiresAt = null, maxUses = 1 }) {
    const id = `REQ-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
    await this.pool.execute(
      `INSERT INTO payment_requests (id, creator_wallet_id, amount, currency, description, expires_at, max_uses, uses, status)
       VALUES (?, ?, ?, ?, ?, ?, ?, 0, 'ACTIVE')`,
      [id, creatorWalletId, roundMoney(amount), currency, description, expiresAt, maxUses]
    );
    return this.getPaymentRequestById(id);
  }

  async getPaymentRequestById(requestId) {
    const [rows] = await this.pool.execute(
      `SELECT id, creator_wallet_id AS creatorWalletId, amount, currency, description,
              expires_at AS expiresAt, max_uses AS maxUses, uses, status, created_at AS createdAt
       FROM payment_requests WHERE id = ? LIMIT 1`,
      [requestId]
    );
    if (!rows[0]) return null;
    const [payers] = await this.pool.execute(
      `SELECT payer_wallet_id AS payerWalletId, payer_customer_id AS payerCustomerId, transaction_id AS transactionId, amount, paid_at AS paidAt
       FROM payment_request_payments WHERE request_id = ?`,
      [requestId]
    );
    return { ...rows[0], amount: Number(rows[0].amount), payers };
  }

  async createDispute({ transactionId, openedByUserId, reason }) {
    const [res] = await this.pool.execute(
      `INSERT INTO disputes (transaction_id, opened_by_user_id, reason, status) VALUES (?, ?, ?, 'completed')`,
      [transactionId, openedByUserId, reason]
    );
    return this.getDisputeById(res.insertId);
  }

  async getDisputeById(disputeId) {
    const [rows] = await this.pool.execute(
      `SELECT id, transaction_id AS transactionId, opened_by_user_id AS openedByUserId, reason, status,
              resolution_notes AS resolutionNotes, resolved_by_user_id AS resolvedByUserId, created_at AS createdAt, updated_at AS updatedAt
       FROM disputes WHERE id = ? LIMIT 1`,
      [disputeId]
    );
    if (!rows[0]) return null;
    return { ...rows[0], allowedNextStates: getAllowedNextStates(rows[0].status) };
  }

  async transitionDispute({ disputeId, targetStatus, userRole, userId, notes = null }) {
    const dispute = await this.getDisputeById(disputeId);
    if (!dispute) {
      const err = new Error(`Dispute ${disputeId} not found`);
      err.statusCode = 404;
      throw err;
    }
    const check = validateDisputeTransition({ currentStatus: dispute.status, targetStatus, userRole });
    if (!check.ok) {
      const err = new Error(check.message);
      err.statusCode = check.statusCode;
      err.errorCode = check.errorCode;
      err.allowedNextStates = check.allowedNextStates;
      throw err;
    }
    await this.pool.execute(
      `UPDATE disputes SET status = ?, resolution_notes = COALESCE(?, resolution_notes), resolved_by_user_id = ?, updated_at = NOW() WHERE id = ?`,
      [check.targetStatus, notes, ['refunded', 'rejected'].includes(check.targetStatus) ? userId : null, disputeId]
    );
    return { dispute: await this.getDisputeById(disputeId) };
  }
}

module.exports = { MySqlStore };
