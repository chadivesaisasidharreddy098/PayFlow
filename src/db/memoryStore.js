/**
 * PayFlow — Transactional In-Memory Store (MySQL-Semantics Fallback)
 * Mirrors `database/01_schema.sql` & `04_views_procedures.sql` when MySQL is offline:
 *  - Per-wallet async row locks acquired strictly in ascending walletId order
 *  - Snapshot-and-rollback transaction boundary
 *  - 24-hour `idempotency_keys` table with request-hash conflict detection
 *  - Double-entry `TRANSFER_DEBIT` + `TRANSFER_CREDIT` ledger pairs
 */

const crypto = require('crypto');
const { hashPassword } = require('../auth/jwt');
const {
  GENESIS_PREV_HASH,
  formatLedgerTimestamp,
  computeRowHash,
  verifyHashChain
} = require('../ledger/hashChain');
const {
  computeUserBaseline,
  countRecentTransfers,
  evaluateTransferRisk
} = require('../fraud/fraudEngine');
const { normalizeVpa } = require('../addresses/vpaService');
const { computeRoundUpDelta, computeVaultMetrics } = require('../vaults/vaultEngine');
const { buildEqualShares, computeGreedySettlement } = require('../groups/splitEngine');
const { validateDisputeTransition, getAllowedNextStates } = require('../disputes/disputeStateMachine');

const IDEMPOTENCY_TTL_MS = 24 * 60 * 60 * 1000;

function roundMoney(val) {
  return Math.round((Number(val) + Number.EPSILON) * 100) / 100;
}

class MemoryStore {
  constructor(options = {}) {
    this.now = options.now || (() => Date.now());
    this.walletLocks = new Map();
    this.lockAcquisitionLog = [];
    this.idempotencyKeys = new Map();

    // Seeded users covering roles: customer, merchant, compliance
    const defaultPwdHash = hashPassword('Password#2026');
    this.users = [
      {
        userId: 1,
        username: 'compliance_officer',
        email: 'compliance@payflow.com',
        passwordHash: defaultPwdHash,
        role: 'compliance',
        customerId: null,
        status: 'ACTIVE'
      },
      {
        userId: 2,
        username: 'merchant_aws',
        email: 'merchant@aws.example.com',
        passwordHash: defaultPwdHash,
        role: 'merchant',
        merchantId: 'AWS Cloud Infrastructure',
        customerId: null,
        status: 'ACTIVE'
      },
      {
        userId: 3,
        username: 'saisasidhar',
        email: 'sasidhar@example.com',
        passwordHash: defaultPwdHash,
        role: 'customer',
        customerId: 101,
        status: 'ACTIVE'
      },
      {
        userId: 4,
        username: 'priyasharma',
        email: 'priya@example.com',
        passwordHash: defaultPwdHash,
        role: 'customer',
        customerId: 102,
        status: 'ACTIVE'
      },
      {
        userId: 5,
        username: 'rahulverma',
        email: 'rahul@example.com',
        passwordHash: defaultPwdHash,
        role: 'customer',
        customerId: 103,
        status: 'ACTIVE'
      }
    ];

    this.wallets = {
      200: {
        walletId: 200,
        customerId: 100,
        cardHolder: 'Compliance Treasury',
        walletNumber: 'WLT-SYS-20261001-ROOT',
        balance: 8500000.00,
        currency: 'INR',
        dailyLimit: 10000000.00,
        spentToday: 120000.00,
        status: 'ACTIVE',
        avatar: 'AU'
      },
      201: {
        walletId: 201,
        customerId: 101,
        cardHolder: 'Sai Sasidhar',
        walletNumber: 'WLT-IN-20261001-0001',
        balance: 1248500.00,
        currency: 'INR',
        dailyLimit: 2500000.00,
        spentToday: 18500.00,
        status: 'ACTIVE',
        avatar: 'SS'
      },
      202: {
        walletId: 202,
        customerId: 102,
        cardHolder: 'Priya Sharma',
        walletNumber: 'WLT-IN-20261001-0002',
        balance: 642000.00,
        currency: 'INR',
        dailyLimit: 2000000.00,
        spentToday: 4200.00,
        status: 'ACTIVE',
        avatar: 'PS'
      },
      203: {
        walletId: 203,
        customerId: 103,
        cardHolder: 'Rahul Verma',
        walletNumber: 'WLT-IN-20261001-0003',
        balance: 185000.00,
        currency: 'INR',
        dailyLimit: 500000.00,
        spentToday: 0.00,
        status: 'BLOCKED',
        avatar: 'RV'
      }
    };

    this.transactions = [];
    const dayMs = 24 * 60 * 60 * 1000;
    const seedEntries = [
      {
        id: 1001,
        ref: 'TXN-20261015-DEP01',
        type: 'DEPOSIT',
        amount: 500000.00,
        currency: 'INR',
        status: 'SUCCESS',
        counterparty: 'HDFC Corporate Treasury RTGS',
        timestamp: '10:14:22',
        createdAt: formatLedgerTimestamp(this.now() - 5 * dayMs),
        walletId: 201
      },
      {
        id: 1002,
        ref: 'TXN-20261015-XFER01',
        type: 'TRANSFER_DEBIT',
        amount: 15000.00,
        currency: 'INR',
        status: 'SUCCESS',
        counterparty: 'Priya Sharma (WLT-IN-0002)',
        timestamp: '12:30:10',
        createdAt: formatLedgerTimestamp(this.now() - 3 * dayMs),
        walletId: 201,
        relatedWalletId: 202
      },
      {
        id: 1003,
        ref: 'TXN-20261015-PAY01',
        type: 'PAYMENT',
        amount: 3499.00,
        currency: 'INR',
        status: 'SUCCESS',
        counterparty: 'Amazon Cloud Infrastructure',
        timestamp: '14:02:45',
        createdAt: formatLedgerTimestamp(this.now() - 1 * dayMs),
        walletId: 201
      }
    ];
    for (const seed of seedEntries) {
      this._appendChainedTransaction(seed);
    }

    this.payments = {
      'PAY-SEED-1003': {
        paymentRef: 'PAY-SEED-1003',
        transactionId: 1003,
        merchant: 'Amazon Cloud Infrastructure',
        orderId: 'ORD-SEED-1003',
        amount: 3499.00,
        refundedAmount: 0.00,
        status: 'SUCCESS',
        walletId: 201
      }
    };

    this.beneficiaries = [
      { id: 1, customerId: 101, name: 'Priya Sharma', bank: 'HDFC Bank', acc: 'WLT-IN-0002', ifsc: 'HDFC0000240', limit: 2000000, avatar: 'PS' },
      { id: 2, customerId: 101, name: 'Rahul Verma', bank: 'ICICI Corporate', acc: 'WLT-IN-0003', ifsc: 'ICIC0000002', limit: 500000, avatar: 'RV' },
      { id: 3, customerId: 101, name: 'Tata Consultancy Treasury', bank: 'State Bank of India', acc: 'A/C 30982401824', ifsc: 'SBIN0001824', limit: 5000000, avatar: 'TC' },
      { id: 4, customerId: 101, name: 'AWS EMEA Cloud Treasury', bank: 'JPMorgan Chase', acc: 'CHASUS33-9021', ifsc: 'CHAS000192', limit: 10000000, avatar: 'AW' }
    ];

    this.fraudScore = 0;
    this.fraudAlerts = [];

    this.smsMessages = [
      {
        id: 'SMS-901',
        customerId: 101,
        sender: 'PAYFLW-BANK',
        title: 'Debit Alert: A/C *8291',
        text: 'Dear Customer, A/C *8291 is debited for INR 15,000.00 on 15-Nov-26 12:30:10 by UPI to Priya Sharma. Updated Bal: INR 12,48,500.00 - PayFlow Bank',
        timestamp: '12:30:10',
        type: 'DEBIT'
      },
      {
        id: 'SMS-902',
        customerId: 101,
        sender: 'PAYFLW-BANK',
        title: 'Credit Alert: A/C *8291',
        text: 'Dear Customer, A/C *8291 is credited with INR 5,00,000.00 on 15-Nov-26 10:14:22 via RTGS Treasury from HDFC Treasury. Updated Bal: INR 12,63,500.00 - PayFlow Bank',
        timestamp: '10:14:22',
        type: 'CREDIT'
      },
      {
        id: 'SMS-903',
        customerId: 101,
        sender: 'PAYFLW-OTP',
        title: 'Security Verification OTP',
        text: '749201 is your PayFlow 3D Secure verification code for transaction authentication. Valid for 2 mins. Do not share OTP with anyone.',
        timestamp: '09:05:14',
        type: 'OTP'
      }
    ];

    this.mandates = [
      { id: 'MAND-01', customerId: 101, name: 'AWS Cloud Compute', category: 'Infrastructure', amount: 3499.00, frequency: 'Monthly', nextDate: '01 Dec 2026', status: 'ACTIVE' },
      { id: 'MAND-02', customerId: 101, name: 'Tata Power Electricity', category: 'Utilities', amount: 1800.00, frequency: 'Monthly', nextDate: '05 Dec 2026', status: 'ACTIVE' },
      { id: 'MAND-03', customerId: 101, name: 'Google Cloud Platform', category: 'Cloud Infrastructure', amount: 8450.00, frequency: 'Monthly', nextDate: '10 Dec 2026', status: 'ACTIVE' }
    ];

    this.payeeAddresses = [
      { addressId: 1, vpa: 'sai@payflow', walletId: 201, customerId: 101, displayName: 'Sai Sasidhar', entityType: 'CUSTOMER', gstin: null, stateCode: '36', status: 'ACTIVE' },
      { addressId: 2, vpa: 'priya@payflow', walletId: 202, customerId: 102, displayName: 'Priya Sharma', entityType: 'CUSTOMER', gstin: null, stateCode: '29', status: 'ACTIVE' },
      { addressId: 3, vpa: 'rahul@payflow', walletId: 203, customerId: 103, displayName: 'Rahul Verma', entityType: 'CUSTOMER', gstin: null, stateCode: '27', status: 'INACTIVE' },
      { addressId: 4, vpa: 'aws@payflow', walletId: 200, customerId: 100, displayName: 'AWS Cloud Infrastructure', entityType: 'MERCHANT', gstin: '29AABCA1234D1Z5', stateCode: '29', status: 'ACTIVE' },
      { addressId: 5, vpa: 'payflow@payflow', walletId: 200, customerId: 100, displayName: 'PayFlow Treasury', entityType: 'MERCHANT', gstin: '36AABCP9999K1Z2', stateCode: '36', status: 'ACTIVE' }
    ];

    this.vaults = [];
    this.groups = [];
    this.walletLocksTable = [];
    this.paymentRequests = [];
    this.disputes = [];

    this.nextSeq = 2000;
  }

  /**
   * Acquires async row locks for wallet IDs in strictly ascending numeric order
   * to mirror `SELECT ... FOR UPDATE` deadlock prevention.
   */
  async withWalletLocks(walletIds, fn) {
    const sortedUniqueIds = [...new Set(walletIds.map(Number))].sort((a, b) => a - b);
    const releases = [];

    for (const id of sortedUniqueIds) {
      const prev = this.walletLocks.get(id) || Promise.resolve();
      let releaseCurrent;
      const current = new Promise((resolve) => {
        releaseCurrent = resolve;
      });
      const tail = prev.then(() => current);
      this.walletLocks.set(id, tail);
      await prev;
      this.lockAcquisitionLog.push({ walletId: id, timestamp: this.now() });
      releases.push(() => {
        releaseCurrent();
        if (this.walletLocks.get(id) === tail) {
          this.walletLocks.delete(id);
        }
      });
    }

    try {
      return await fn();
    } finally {
      for (let i = releases.length - 1; i >= 0; i--) {
        releases[i]();
      }
    }
  }

  // --- Users & Auth ---

  async findUserByUsername(identifier) {
    return this.users.find(
      (u) => u.username === identifier || u.email === identifier
    ) || null;
  }

  async createCustomerUser({ username, email, password, fullName }) {
    const existing = this.users.find((u) => u.username === username || u.email === email);
    if (existing) {
      const err = new Error('Username or email already exists');
      err.statusCode = 409;
      throw err;
    }

    const id = ++this.nextSeq;
    const customerId = 100 + id;
    const walletId = 200 + id;
    const user = {
      userId: id,
      username,
      email,
      passwordHash: hashPassword(password),
      role: 'customer',
      customerId,
      status: 'ACTIVE'
    };
    this.users.push(user);

    const wallet = {
      walletId,
      customerId,
      cardHolder: fullName || username,
      walletNumber: `WLT-IN-2026-${walletId}`,
      balance: 0.00,
      currency: 'INR',
      dailyLimit: 100000.00,
      spentToday: 0.00,
      status: 'ACTIVE',
      avatar: (fullName || username).slice(0, 2).toUpperCase()
    };
    this.wallets[walletId] = wallet;

    return { user, wallet };
  }

  // --- Idempotency Keys (24-hour TTL) ---

  _makeIdempotencyCompositeKey(key, userId, method, path) {
    return `${userId}:${method}:${path}:${key}`;
  }

  async checkIdempotency({ key, userId, method, path, requestHash }) {
    const composite = this._makeIdempotencyCompositeKey(key, userId, method, path);
    const existing = this.idempotencyKeys.get(composite);
    if (!existing) return null;

    if (this.now() >= existing.expiresAt) {
      this.idempotencyKeys.delete(composite);
      return null;
    }

    if (existing.requestHash !== requestHash) {
      return { conflict: true };
    }

    return {
      replayed: true,
      statusCode: existing.statusCode,
      body: JSON.parse(existing.responseBody)
    };
  }

  async saveIdempotency({ key, userId, method, path, requestHash, statusCode, responseBody }) {
    const composite = this._makeIdempotencyCompositeKey(key, userId, method, path);
    const nowMs = this.now();
    this.idempotencyKeys.set(composite, {
      idempotencyKey: key,
      userId,
      method,
      path,
      requestHash,
      statusCode,
      responseBody: JSON.stringify(responseBody),
      createdAt: nowMs,
      expiresAt: nowMs + IDEMPOTENCY_TTL_MS
    });
  }

  // --- Wallets ---

  _getLockedAmount(walletId) {
    return roundMoney(
      this.walletLocksTable
        .filter((l) => l.walletId === walletId && l.status === 'LOCKED')
        .reduce((sum, l) => sum + Number(l.amount), 0)
    );
  }

  _decorateWallet(wallet) {
    if (!wallet) return null;
    const lockedAmount = this._getLockedAmount(wallet.walletId);
    return {
      ...wallet,
      lockedAmount,
      availableBalance: roundMoney(wallet.balance - lockedAmount)
    };
  }

  async getWallets(customerId = null) {
    const all = Object.values(this.wallets).map((w) => this._decorateWallet(w));
    if (customerId !== null && customerId !== undefined) {
      return all.filter((w) => w.customerId === customerId);
    }
    return all;
  }

  async getWalletById(walletId) {
    return this._decorateWallet(this.wallets[walletId] || null);
  }

  async updateWalletStatus(walletId, newStatus) {
    const wallet = this.wallets[walletId];
    if (!wallet) return null;
    wallet.status = newStatus;
    return wallet;
  }

  /**
   * Computes prev_hash & row_hash over (id, wallet_id, amount, currency, type, created_at, prev_hash)
   * and appends the immutable row inside the active transaction boundary.
   */
  _appendChainedTransaction(entry) {
    const prevHash = this.transactions.length > 0
      ? this.transactions[0].rowHash
      : GENESIS_PREV_HASH;
    const createdAt = entry.createdAt || formatLedgerTimestamp(this.now());
    const currency = entry.currency || 'INR';
    const rowHash = computeRowHash({
      id: entry.id,
      walletId: entry.walletId,
      amount: entry.amount,
      currency,
      type: entry.type,
      createdAt,
      prevHash
    });

    const txn = {
      ...entry,
      currency,
      createdAt,
      prevHash,
      rowHash
    };
    this.transactions.unshift(txn);
    return txn;
  }

  async verifyLedger() {
    return verifyHashChain(this.transactions);
  }

  // --- Transactional Financial Operations ---

  async executeDeposit({ walletId, amount, rail, idempotency }) {
    return this.withWalletLocks([walletId], async () => {
      const wallet = this.wallets[walletId];
      if (!wallet) {
        const err = new Error(`Wallet ${walletId} not found`);
        err.statusCode = 404;
        throw err;
      }
      if (wallet.status !== 'ACTIVE') {
        const err = new Error(`Wallet is currently ${wallet.status}`);
        err.statusCode = 403;
        throw err;
      }

      const snapshotBalance = wallet.balance;
      const snapshotTxnCount = this.transactions.length;
      try {
        wallet.balance = roundMoney(wallet.balance + amount);
        const id = ++this.nextSeq;
        const txn = this._appendChainedTransaction({
          id,
          ref: `TXN-${crypto.randomUUID().slice(0, 8).toUpperCase()}-DEP`,
          type: 'DEPOSIT',
          amount,
          currency: wallet.currency,
          status: 'SUCCESS',
          counterparty: `Funding Inflow via ${rail}`,
          timestamp: new Date(this.now()).toTimeString().split(' ')[0],
          createdAt: formatLedgerTimestamp(this.now()),
          walletId
        });

        const responseBody = {
          status: 'SUCCESS',
          message: `Successfully deposited ₹${amount} to wallet ${wallet.walletNumber}`,
          wallet: { ...wallet },
          transaction: txn
        };

        if (idempotency) {
          await this.saveIdempotency({ ...idempotency, statusCode: 200, responseBody });
        }
        return responseBody;
      } catch (err) {
        wallet.balance = snapshotBalance;
        this.transactions.length = snapshotTxnCount;
        throw err;
      }
    });
  }

  async executeWithdraw({ walletId, amount, bank, idempotency }) {
    return this.withWalletLocks([walletId], async () => {
      const wallet = this.wallets[walletId];
      if (!wallet) {
        const err = new Error(`Wallet ${walletId} not found`);
        err.statusCode = 404;
        throw err;
      }
      if (wallet.status !== 'ACTIVE') {
        const err = new Error(`Wallet is currently ${wallet.status}`);
        err.statusCode = 403;
        throw err;
      }
      if (wallet.balance < amount) {
        const err = new Error('Insufficient funds available');
        err.statusCode = 400;
        throw err;
      }
      if (roundMoney(wallet.spentToday + amount) > wallet.dailyLimit) {
        const err = new Error('Withdrawal exceeds daily wallet limit');
        err.statusCode = 400;
        throw err;
      }

      const snapshotBalance = wallet.balance;
      const snapshotSpent = wallet.spentToday;
      const snapshotTxnCount = this.transactions.length;
      try {
        wallet.balance = roundMoney(wallet.balance - amount);
        wallet.spentToday = roundMoney(wallet.spentToday + amount);
        const id = ++this.nextSeq;
        const txn = this._appendChainedTransaction({
          id,
          ref: `TXN-${crypto.randomUUID().slice(0, 8).toUpperCase()}-WTH`,
          type: 'WITHDRAWAL',
          amount,
          currency: wallet.currency,
          status: 'SUCCESS',
          counterparty: `Payout to ${bank}`,
          timestamp: new Date(this.now()).toTimeString().split(' ')[0],
          createdAt: formatLedgerTimestamp(this.now()),
          walletId
        });

        const responseBody = {
          status: 'SUCCESS',
          message: `Successfully withdrew ₹${amount} to ${bank}`,
          wallet: { ...wallet },
          transaction: txn
        };

        if (idempotency) {
          await this.saveIdempotency({ ...idempotency, statusCode: 200, responseBody });
        }
        return responseBody;
      } catch (err) {
        wallet.balance = snapshotBalance;
        wallet.spentToday = snapshotSpent;
        this.transactions.length = snapshotTxnCount;
        throw err;
      }
    });
  }

  async executeTransfer({ sourceWalletId, targetWalletId, amount, note, idempotency }) {
    if (sourceWalletId === targetWalletId) {
      const err = new Error('Source and target wallets cannot be identical');
      err.statusCode = 400;
      throw err;
    }

    // Locks acquired strictly in ascending walletId order
    return this.withWalletLocks([sourceWalletId, targetWalletId], async () => {
      const sourceWallet = this.wallets[sourceWalletId];
      const targetWallet = this.wallets[targetWalletId];

      if (!sourceWallet || !targetWallet) {
        const err = new Error('Source or target wallet not found');
        err.statusCode = 404;
        throw err;
      }
      if (sourceWallet.status !== 'ACTIVE') {
        const err = new Error(`Source wallet is ${sourceWallet.status}`);
        err.statusCode = 403;
        throw err;
      }
      if (targetWallet.status !== 'ACTIVE') {
        const err = new Error(`Target wallet is ${targetWallet.status}`);
        err.statusCode = 403;
        throw err;
      }
      const lockedAmount = this._getLockedAmount(sourceWalletId);
      const availableBalance = roundMoney(sourceWallet.balance - lockedAmount);
      const senderVault = this.vaults.find((v) => v.walletId === sourceWalletId) || null;
      const roundUpDelta = senderVault ? computeRoundUpDelta(amount) : 0;
      const totalDebitRequired = roundMoney(amount + roundUpDelta);

      if (lockedAmount > 0 && availableBalance < totalDebitRequired) {
        const err = new Error(
          `Transfer exceeds available balance (available: ₹${availableBalance.toFixed(2)}, locked: ₹${lockedAmount.toFixed(2)}, requested: ₹${totalDebitRequired.toFixed(2)})`
        );
        err.statusCode = 422;
        err.errorCode = 'INSUFFICIENT_AVAILABLE_BALANCE';
        throw err;
      }

      if (sourceWallet.balance < totalDebitRequired) {
        const err = new Error('Insufficient balance in source wallet');
        err.statusCode = 400;
        throw err;
      }
      if (roundMoney(sourceWallet.spentToday + totalDebitRequired) > sourceWallet.dailyLimit) {
        const err = new Error('Transfer exceeds daily wallet limit');
        err.statusCode = 400;
        throw err;
      }

      const snapSrcBal = sourceWallet.balance;
      const snapSrcSpent = sourceWallet.spentToday;
      const snapTgtBal = targetWallet.balance;
      const snapTxnCount = this.transactions.length;
      const snapAlertCount = this.fraudAlerts.length;
      const snapVaultSaved = senderVault ? senderVault.savedAmount : null;
      const snapLockStates = this.walletLocksTable.map((l) => ({ id: l.id, status: l.status, unlockedAt: l.unlockedAt }));

      try {
        // Compute per-user 30-day baseline & 10-minute velocity BEFORE mutating ledger
        const senderWalletIds = new Set(
          Object.values(this.wallets)
            .filter((w) => w.customerId === sourceWallet.customerId)
            .map((w) => w.walletId)
        );
        const userTransactions = this.transactions.filter((t) => senderWalletIds.has(t.walletId));
        const fraudEvaluation = evaluateTransferRisk({
          userTransactions,
          amount,
          nowMs: this.now(),
          includeCandidateInVelocity: true
        });

        sourceWallet.balance = roundMoney(sourceWallet.balance - totalDebitRequired);
        sourceWallet.spentToday = roundMoney(sourceWallet.spentToday + totalDebitRequired);
        targetWallet.balance = roundMoney(targetWallet.balance + amount);

        const debitId = ++this.nextSeq;
        const creditId = ++this.nextSeq;
        const debitRef = `TXN-${crypto.randomUUID().slice(0, 8).toUpperCase()}-DEB`;
        const creditRef = `TXN-${crypto.randomUUID().slice(0, 8).toUpperCase()}-CRE`;
        const timeStr = new Date(this.now()).toTimeString().split(' ')[0];
        const createdAt = formatLedgerTimestamp(this.now());

        const debitTxn = this._appendChainedTransaction({
          id: debitId,
          ref: debitRef,
          type: 'TRANSFER_DEBIT',
          amount,
          currency: sourceWallet.currency,
          status: 'SUCCESS',
          counterparty: note || `${targetWallet.cardHolder} (${targetWallet.walletNumber})`,
          timestamp: timeStr,
          createdAt,
          walletId: sourceWalletId,
          relatedWalletId: targetWalletId
        });

        const creditTxn = this._appendChainedTransaction({
          id: creditId,
          ref: creditRef,
          type: 'TRANSFER_CREDIT',
          amount,
          currency: targetWallet.currency,
          status: 'SUCCESS',
          counterparty: note || `${sourceWallet.cardHolder} (${sourceWallet.walletNumber})`,
          timestamp: timeStr,
          createdAt,
          walletId: targetWalletId,
          relatedWalletId: sourceWalletId,
          parentTransactionId: debitId
        });

        let vaultRoundUp = null;
        if (senderVault && roundUpDelta > 0) {
          senderVault.savedAmount = roundMoney(senderVault.savedAmount + roundUpDelta);
          const ruTxn = this._appendChainedTransaction({
            id: ++this.nextSeq,
            ref: `TXN-${crypto.randomUUID().slice(0, 8).toUpperCase()}-RND`,
            type: 'VAULT_ROUNDUP',
            amount: roundUpDelta,
            currency: senderVault.currency,
            status: 'SUCCESS',
            counterparty: `Round-up Vault #${senderVault.id}`,
            timestamp: timeStr,
            createdAt,
            createdAtMs: this.now(),
            vaultId: senderVault.id,
            parentTransactionId: debitId,
            walletId: sourceWalletId
          });
          vaultRoundUp = {
            vaultId: senderVault.id,
            roundUpDelta,
            savedAmount: senderVault.savedAmount,
            goalAmount: senderVault.goalAmount,
            transaction: ruTxn
          };

          if (senderVault.savedAmount >= senderVault.goalAmount) {
            this._unlockGoalLocksForVault(senderVault.id, createdAt, timeStr);
          }
        }

        let createdAlert = null;
        if (fraudEvaluation.flagged) {
          createdAlert = {
            id: `ALT-${++this.nextSeq}`,
            transactionId: debitTxn.id,
            txnRef: debitTxn.ref,
            walletId: sourceWalletId,
            customerId: sourceWallet.customerId,
            cardHolder: sourceWallet.cardHolder,
            title: fraudEvaluation.reasons[0],
            riskScore: fraudEvaluation.riskScore,
            decision: fraudEvaluation.decision,
            reasons: fraudEvaluation.reasons,
            metrics: fraudEvaluation.metrics,
            details: `Wallet: ${sourceWallet.walletNumber} (${sourceWallet.cardHolder}) • Amount: ₹${amount.toFixed(2)}`,
            status: 'FLAGGED',
            createdAt
          };
          this.fraudAlerts.unshift(createdAlert);
          this._recomputeFraudScore();
        }

        const responseBody = {
          status: 'SUCCESS',
          message: `P2P Transfer of ₹${amount} completed atomically`,
          sourceWallet: this._decorateWallet(sourceWallet),
          targetWallet: this._decorateWallet(targetWallet),
          transaction: debitTxn,
          creditTransaction: creditTxn,
          fraudEvaluation,
          fraudAlert: createdAlert,
          ...(vaultRoundUp ? { vaultRoundUp } : {})
        };

        if (idempotency) {
          await this.saveIdempotency({ ...idempotency, statusCode: 200, responseBody });
        }
        return responseBody;
      } catch (err) {
        sourceWallet.balance = snapSrcBal;
        sourceWallet.spentToday = snapSrcSpent;
        targetWallet.balance = snapTgtBal;
        if (senderVault && snapVaultSaved !== null) {
          senderVault.savedAmount = snapVaultSaved;
        }
        snapLockStates.forEach((snap) => {
          const lock = this.walletLocksTable.find((l) => l.id === snap.id);
          if (lock) {
            lock.status = snap.status;
            lock.unlockedAt = snap.unlockedAt;
          }
        });
        while (this.transactions.length > snapTxnCount) {
          this.transactions.shift();
        }
        while (this.fraudAlerts.length > snapAlertCount) {
          this.fraudAlerts.shift();
        }
        this._recomputeFraudScore();
        throw err;
      }
    });
  }

  async executeCharge({ walletId, amount, merchant, orderId, idempotency }) {
    return this.withWalletLocks([walletId], async () => {
      const wallet = this.wallets[walletId];
      if (!wallet) {
        const err = new Error('Wallet not found');
        err.statusCode = 404;
        throw err;
      }
      if (wallet.status !== 'ACTIVE') {
        const err = new Error('Card is blocked');
        err.statusCode = 403;
        throw err;
      }
      if (wallet.balance < amount) {
        const err = new Error('Insufficient funds');
        err.statusCode = 400;
        throw err;
      }
      if (roundMoney(wallet.spentToday + amount) > wallet.dailyLimit) {
        const err = new Error('Payment exceeds daily wallet limit');
        err.statusCode = 400;
        throw err;
      }

      const snapBal = wallet.balance;
      const snapSpent = wallet.spentToday;
      const snapTxnCount = this.transactions.length;
      try {
        wallet.balance = roundMoney(wallet.balance - amount);
        wallet.spentToday = roundMoney(wallet.spentToday + amount);

        const txnId = ++this.nextSeq;
        const txnRef = `TXN-${crypto.randomUUID().slice(0, 8).toUpperCase()}-MCH`;
        const paymentRef = `PAY-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;
        const effectiveOrderId = orderId || `ORD-${crypto.randomUUID().slice(0, 8).toUpperCase()}`;

        const txn = this._appendChainedTransaction({
          id: txnId,
          ref: txnRef,
          type: 'PAYMENT',
          amount,
          currency: wallet.currency,
          status: 'SUCCESS',
          counterparty: merchant,
          timestamp: new Date(this.now()).toTimeString().split(' ')[0],
          createdAt: formatLedgerTimestamp(this.now()),
          walletId
        });

        const payment = {
          paymentRef,
          transactionId: txnId,
          merchant,
          orderId: effectiveOrderId,
          amount,
          refundedAmount: 0.00,
          status: 'SUCCESS',
          walletId
        };
        this.payments[paymentRef] = payment;

        const responseBody = {
          status: 'SUCCESS',
          message: `Paid ₹${amount} to ${merchant}`,
          payment: { ...payment },
          transaction: txn
        };

        if (idempotency) {
          await this.saveIdempotency({ ...idempotency, statusCode: 200, responseBody });
        }
        return responseBody;
      } catch (err) {
        wallet.balance = snapBal;
        wallet.spentToday = snapSpent;
        while (this.transactions.length > snapTxnCount) {
          this.transactions.shift();
        }
        throw err;
      }
    });
  }

  async executeRefund({ paymentRef, amount, reason, idempotency }) {
    const paymentLookup = this.payments[paymentRef];
    if (!paymentLookup) {
      const err = new Error(`Payment ${paymentRef} not found`);
      err.statusCode = 404;
      throw err;
    }

    return this.withWalletLocks([paymentLookup.walletId], async () => {
      const payment = this.payments[paymentRef];
      const wallet = this.wallets[payment.walletId];
      if (!wallet) {
        const err = new Error('Wallet not found');
        err.statusCode = 404;
        throw err;
      }

      const remaining = roundMoney(payment.amount - payment.refundedAmount);
      if (amount > remaining) {
        const err = new Error(`Refund exceeds remaining refundable amount (₹${remaining})`);
        err.statusCode = 400;
        throw err;
      }

      const snapBal = wallet.balance;
      const snapRefunded = payment.refundedAmount;
      const snapStatus = payment.status;
      const snapTxnCount = this.transactions.length;

      try {
        payment.refundedAmount = roundMoney(payment.refundedAmount + amount);
        payment.status = payment.refundedAmount >= payment.amount ? 'REFUNDED' : 'SUCCESS';
        wallet.balance = roundMoney(wallet.balance + amount);

        const txn = this._appendChainedTransaction({
          id: ++this.nextSeq,
          ref: `TXN-${crypto.randomUUID().slice(0, 8).toUpperCase()}-RFD`,
          type: 'REFUND',
          amount,
          currency: wallet.currency,
          status: 'SUCCESS',
          counterparty: `Refund: ${payment.merchant}${reason ? ` (${reason})` : ''}`,
          timestamp: new Date(this.now()).toTimeString().split(' ')[0],
          createdAt: formatLedgerTimestamp(this.now()),
          walletId: wallet.walletId,
          parentTransactionId: payment.transactionId
        });

        const responseBody = {
          status: 'SUCCESS',
          message: `Refund of ₹${amount} credited`,
          payment: { ...payment },
          transaction: txn
        };

        if (idempotency) {
          await this.saveIdempotency({ ...idempotency, statusCode: 200, responseBody });
        }
        return responseBody;
      } catch (err) {
        wallet.balance = snapBal;
        payment.refundedAmount = snapRefunded;
        payment.status = snapStatus;
        while (this.transactions.length > snapTxnCount) {
          this.transactions.shift();
        }
        throw err;
      }
    });
  }

  // --- Auxiliary Resources ---

  async getTransactions({ walletId = null, customerId = null, types = null } = {}) {
    let list = this.transactions;
    if (customerId !== null && customerId !== undefined) {
      const ownedWalletIds = new Set(
        Object.values(this.wallets)
          .filter((w) => w.customerId === customerId)
          .map((w) => w.walletId)
      );
      list = list.filter((t) => ownedWalletIds.has(t.walletId));
    }
    if (walletId !== null && walletId !== undefined) {
      list = list.filter((t) => t.walletId === walletId);
    }
    if (Array.isArray(types)) {
      list = list.filter((t) => types.includes(t.type));
    }
    return list;
  }

  async getBeneficiaries(customerId = null) {
    if (customerId !== null && customerId !== undefined) {
      return this.beneficiaries.filter((b) => b.customerId === customerId);
    }
    return this.beneficiaries;
  }

  async addBeneficiary({ customerId, name, bank, acc, ifsc, limit }) {
    const newBen = {
      id: ++this.nextSeq,
      customerId: customerId || 101,
      name,
      bank: bank || 'Standard Bank Rail',
      acc,
      ifsc: ifsc || 'PAYF000100',
      limit: parseFloat(limit) || 1000000,
      avatar: name.split(' ').map((w) => w[0]).join('').slice(0, 2).toUpperCase()
    };
    this.beneficiaries.unshift(newBen);
    return newBen;
  }

  _recomputeFraudScore() {
    if (this.fraudAlerts.length === 0) {
      this.fraudScore = 0;
      return;
    }
    this.fraudScore = Math.max(...this.fraudAlerts.map((a) => Number(a.riskScore) || 0));
  }

  async getFraudRadar() {
    const nowMs = this.now();
    const customerMap = new Map();
    for (const w of Object.values(this.wallets)) {
      if (!customerMap.has(w.customerId)) {
        customerMap.set(w.customerId, { customerId: w.customerId, cardHolder: w.cardHolder, walletIds: [] });
      }
      customerMap.get(w.customerId).walletIds.push(w.walletId);
    }

    const baselines = [];
    for (const info of customerMap.values()) {
      const idSet = new Set(info.walletIds);
      const userTxns = this.transactions.filter((t) => idSet.has(t.walletId));
      const stats = computeUserBaseline(userTxns, nowMs);
      const transfersIn10Min = countRecentTransfers(userTxns, nowMs);
      baselines.push({
        customerId: info.customerId,
        cardHolder: info.cardHolder,
        walletIds: info.walletIds,
        ...stats,
        transfersIn10Min
      });
    }

    return {
      fraudScore: this.fraudScore,
      alerts: this.fraudAlerts,
      baselines
    };
  }

  async resolveFraudAlert(alertId, resolution) {
    this.fraudAlerts = this.fraudAlerts.filter((a) => a.id !== alertId);
    this._recomputeFraudScore();
    return {
      fraudScore: this.fraudScore,
      remainingAlerts: this.fraudAlerts.length,
      resolution
    };
  }

  async getSmsMessages(customerId = null) {
    if (customerId !== null && customerId !== undefined) {
      return this.smsMessages.filter((s) => s.customerId === customerId);
    }
    return this.smsMessages;
  }

  async addSmsMessage({ customerId, sender, title, text, type }) {
    const newSms = {
      id: `SMS-${++this.nextSeq}`,
      customerId: customerId || 101,
      sender: sender || 'PAYFLW-BANK',
      title: title || 'Transaction Alert',
      text: text || 'PayFlow Bank Transaction Alert',
      timestamp: new Date(this.now()).toTimeString().split(' ')[0],
      type: type || 'ALERT'
    };
    this.smsMessages.unshift(newSms);
    return newSms;
  }

  async getMandates(customerId = null) {
    if (customerId !== null && customerId !== undefined) {
      return this.mandates.filter((m) => m.customerId === customerId);
    }
    return this.mandates;
  }

  async toggleMandate(mandateId, customerId = null) {
    const mandate = this.mandates.find((m) => m.id === mandateId);
    if (!mandate) return null;
    if (customerId !== null && mandate.customerId !== customerId) {
      const err = new Error('Forbidden: Mandate belongs to another customer');
      err.statusCode = 403;
      throw err;
    }
    mandate.status = mandate.status === 'ACTIVE' ? 'PAUSED' : 'ACTIVE';
    return mandate;
  }

  async getPayeeAddressByVpa(rawVpa) {
    const target = normalizeVpa(rawVpa);
    const found = this.payeeAddresses.find((entry) => entry.vpa === target);
    return found ? { ...found } : null;
  }

  async getPaymentForInvoice(paymentRef) {
    const payment = this.payments[paymentRef];
    if (!payment) return null;
    const wallet = this.wallets[payment.walletId];
    const customerAddr = wallet
      ? this.payeeAddresses.find((a) => a.customerId === wallet.customerId)
      : null;
    const merchantAddr = this.payeeAddresses.find(
      (a) => a.entityType === 'MERCHANT' && a.displayName.toLowerCase() === String(payment.merchant || '').toLowerCase()
    );
    return {
      ...payment,
      customerId: wallet ? wallet.customerId : null,
      customerName: wallet ? wallet.cardHolder : 'PayFlow Customer',
      customerStateCode: customerAddr ? customerAddr.stateCode : '36',
      currency: wallet ? wallet.currency : 'INR',
      merchantGstin: merchantAddr ? merchantAddr.gstin : '29AABCA1234D1Z5',
      merchantStateCode: merchantAddr ? merchantAddr.stateCode : '29'
    };
  }

  // --- Feature 1: Round-up Savings Vaults ---

  async createVault({ walletId, goalAmount, currency = null }) {
    const wallet = this.wallets[walletId];
    if (!wallet) {
      const err = new Error(`Wallet ${walletId} not found`);
      err.statusCode = 404;
      throw err;
    }
    const vault = {
      id: ++this.nextSeq,
      walletId,
      goalAmount: roundMoney(goalAmount),
      savedAmount: 0.00,
      currency: currency || wallet.currency || 'INR',
      createdAt: new Date(this.now()).toISOString()
    };
    this.vaults.push(vault);
    const metrics = computeVaultMetrics(vault, [], this.now());
    return { ...vault, ...metrics };
  }

  async getVaultById(vaultId) {
    const vault = this.vaults.find((v) => v.id === Number(vaultId));
    if (!vault) return null;
    const roundUps = this.transactions.filter(
      (t) => t.walletId === vault.walletId && t.type === 'VAULT_ROUNDUP' && (!t.vaultId || t.vaultId === vault.id)
    );
    const metrics = computeVaultMetrics(vault, roundUps, this.now());
    return { ...vault, ...metrics };
  }

  // --- Feature 2: Group Expense Splitting ---

  async createGroup({ name, members = [], createdByUserId, currency = 'INR' }) {
    const cleanMembers = members.map((m, idx) => ({
      id: ++this.nextSeq,
      customerId: typeof m === 'object' && m.customerId ? Number(m.customerId) : null,
      displayName: typeof m === 'string' ? m.trim() : String(m.displayName || m.name || `Member ${idx + 1}`).trim()
    }));

    const group = {
      id: ++this.nextSeq,
      name: String(name || 'Expense Group').trim(),
      createdByUserId,
      currency,
      createdAt: new Date(this.now()).toISOString(),
      members: cleanMembers,
      expenses: []
    };
    this.groups.push(group);
    return { ...group };
  }

  async getGroupById(groupId) {
    return this.groups.find((g) => g.id === Number(groupId)) || null;
  }

  async addGroupExpense({ groupId, paidByMemberId, paidByCustomerId = null, description, totalAmount, shares = null }) {
    const group = this.groups.find((g) => g.id === Number(groupId));
    if (!group) {
      const err = new Error(`Group ${groupId} not found`);
      err.statusCode = 404;
      throw err;
    }

    let payer = group.members.find((m) => m.id === Number(paidByMemberId));
    if (!payer && paidByCustomerId !== null && paidByCustomerId !== undefined) {
      payer = group.members.find((m) => m.customerId === Number(paidByCustomerId));
    }
    if (!payer) {
      const err = new Error('Payer must belong to the expense group');
      err.statusCode = 400;
      throw err;
    }

    const total = roundMoney(totalAmount);
    let computedShares;
    if (Array.isArray(shares) && shares.length > 0) {
      computedShares = shares.map((s) => ({
        memberId: Number(s.memberId),
        shareAmount: roundMoney(s.amount !== undefined ? s.amount : s.shareAmount)
      }));
      const shareSum = roundMoney(computedShares.reduce((acc, s) => acc + s.shareAmount, 0));
      if (Math.abs(shareSum - total) > 0.01) {
        const err = new Error(`Sum of shares (${shareSum}) must equal totalAmount (${total})`);
        err.statusCode = 400;
        throw err;
      }
      for (const s of computedShares) {
        if (!group.members.some((m) => m.id === s.memberId)) {
          const err = new Error(`Share memberId ${s.memberId} is not in group ${group.id}`);
          err.statusCode = 400;
          throw err;
        }
      }
    } else {
      computedShares = buildEqualShares(total, group.members);
    }

    const expense = {
      id: ++this.nextSeq,
      groupId: group.id,
      paidByMemberId: payer.id,
      description: String(description || 'Group Expense').trim(),
      totalAmount: total,
      shares: computedShares,
      createdAt: new Date(this.now()).toISOString()
    };
    group.expenses.push(expense);
    return expense;
  }

  async getGroupSettlement(groupId) {
    const group = this.groups.find((g) => g.id === Number(groupId));
    if (!group) return null;
    const settlement = computeGreedySettlement(group.members, group.expenses);
    return {
      groupId: group.id,
      groupName: group.name,
      currency: group.currency,
      memberCount: group.members.length,
      ...settlement
    };
  }

  // --- Feature 3: Time-Locked Funds & Scheduler ---

  _unlockGoalLocksForVault(vaultId, createdAt, timeStr) {
    const released = [];
    for (const lock of this.walletLocksTable) {
      if (lock.status === 'LOCKED' && lock.unlockOnGoalId === vaultId) {
        lock.status = 'UNLOCKED';
        lock.unlockedAt = new Date(this.now()).toISOString();
        const txn = this._appendChainedTransaction({
          id: ++this.nextSeq,
          ref: `TXN-${crypto.randomUUID().slice(0, 8).toUpperCase()}-ULK`,
          type: 'LOCK_RELEASE',
          amount: lock.amount,
          currency: this.wallets[lock.walletId]?.currency || 'INR',
          status: 'SUCCESS',
          counterparty: `Goal Vault #${vaultId} Lock Released`,
          timestamp: timeStr,
          createdAt,
          walletId: lock.walletId
        });
        released.push({ lock: { ...lock }, transaction: txn });
      }
    }
    return released;
  }

  async createWalletLock({ walletId, amount, unlockAt = null, unlockOnGoalId = null }) {
    return this.withWalletLocks([walletId], async () => {
      const wallet = this.wallets[walletId];
      if (!wallet) {
        const err = new Error(`Wallet ${walletId} not found`);
        err.statusCode = 404;
        throw err;
      }
      const lockAmt = roundMoney(amount);
      const currentlyLocked = this._getLockedAmount(walletId);
      const availableBalance = roundMoney(wallet.balance - currentlyLocked);
      if (availableBalance < lockAmt) {
        const err = new Error('Insufficient available balance to lock funds');
        err.statusCode = 422;
        err.errorCode = 'INSUFFICIENT_AVAILABLE_BALANCE';
        throw err;
      }
      if (unlockOnGoalId !== null && !this.vaults.some((v) => v.id === Number(unlockOnGoalId))) {
        const err = new Error(`Goal vault ${unlockOnGoalId} not found`);
        err.statusCode = 404;
        throw err;
      }

      const lock = {
        id: ++this.nextSeq,
        walletId,
        amount: lockAmt,
        unlockAt: unlockAt ? new Date(unlockAt).toISOString() : null,
        unlockOnGoalId: unlockOnGoalId !== null ? Number(unlockOnGoalId) : null,
        status: 'LOCKED',
        createdAt: new Date(this.now()).toISOString(),
        unlockedAt: null
      };
      this.walletLocksTable.push(lock);
      return {
        lock: { ...lock },
        wallet: this._decorateWallet(wallet)
      };
    });
  }

  async getWalletLocks(walletId = null) {
    const list = walletId !== null && walletId !== undefined
      ? this.walletLocksTable.filter((l) => l.walletId === Number(walletId))
      : this.walletLocksTable;
    return list.map((l) => ({ ...l }));
  }

  async releaseDueLocks() {
    const nowMs = this.now();
    const createdAt = formatLedgerTimestamp(nowMs);
    const timeStr = new Date(nowMs).toTimeString().split(' ')[0];
    const releasedLocks = [];

    for (const lock of this.walletLocksTable) {
      if (lock.status !== 'LOCKED') continue;
      const timeDue = lock.unlockAt !== null && Date.parse(lock.unlockAt) <= nowMs;
      const goalVault = lock.unlockOnGoalId !== null
        ? this.vaults.find((v) => v.id === lock.unlockOnGoalId)
        : null;
      const goalDue = Boolean(goalVault && goalVault.savedAmount >= goalVault.goalAmount);

      if (timeDue || goalDue) {
        await this.withWalletLocks([lock.walletId], async () => {
          if (lock.status !== 'LOCKED') return;
          lock.status = 'UNLOCKED';
          lock.unlockedAt = new Date(nowMs).toISOString();
          const txn = this._appendChainedTransaction({
            id: ++this.nextSeq,
            ref: `TXN-${crypto.randomUUID().slice(0, 8).toUpperCase()}-ULK`,
            type: 'LOCK_RELEASE',
            amount: lock.amount,
            currency: this.wallets[lock.walletId]?.currency || 'INR',
            status: 'SUCCESS',
            counterparty: `Time-Lock #${lock.id} Released`,
            timestamp: timeStr,
            createdAt,
            walletId: lock.walletId
          });
          releasedLocks.push({ lock: { ...lock }, transaction: txn });
        });
      }
    }

    return {
      releasedCount: releasedLocks.length,
      releasedLocks
    };
  }

  // --- Feature 4: Budget Preflight (Zero Mutation) ---

  async preflightTransfer({ sourceWalletId, targetWalletId, amount }) {
    const sourceWallet = this.wallets[sourceWalletId];
    const targetWallet = this.wallets[targetWalletId];
    const reasons = [];

    if (!sourceWallet) {
      reasons.push(`Source wallet ${sourceWalletId} not found`);
      return {
        allowed: false,
        remainingBudget: 0,
        projectedFraudScore: 0,
        dailyLimitExceeded: false,
        reasons
      };
    }

    const lockedAmount = this._getLockedAmount(sourceWalletId);
    const availableBalance = roundMoney(sourceWallet.balance - lockedAmount);
    const senderVault = this.vaults.find((v) => v.walletId === sourceWalletId) || null;
    const roundUpDelta = senderVault ? computeRoundUpDelta(amount) : 0;
    const totalDebitRequired = roundMoney(amount + roundUpDelta);

    if (sourceWalletId === targetWalletId) {
      reasons.push('Source and target wallets cannot be identical');
    }
    if (!targetWallet) {
      reasons.push(`Target wallet ${targetWalletId} not found`);
    } else if (targetWallet.status !== 'ACTIVE') {
      reasons.push(`Target wallet is ${targetWallet.status}`);
    }
    if (sourceWallet.status !== 'ACTIVE') {
      reasons.push(`Source wallet is ${sourceWallet.status}`);
    }
    if (availableBalance < totalDebitRequired) {
      reasons.push(
        `Insufficient available balance (available: ₹${availableBalance.toFixed(2)}, required: ₹${totalDebitRequired.toFixed(2)})`
      );
    }

    const dailyLimitExceeded = roundMoney(sourceWallet.spentToday + totalDebitRequired) > sourceWallet.dailyLimit;
    if (dailyLimitExceeded) {
      reasons.push('Transfer exceeds daily wallet limit');
    }

    const remainingBudget = roundMoney(Math.max(0, sourceWallet.dailyLimit - sourceWallet.spentToday - totalDebitRequired));

    const senderWalletIds = new Set(
      Object.values(this.wallets)
        .filter((w) => w.customerId === sourceWallet.customerId)
        .map((w) => w.walletId)
    );
    const userTransactions = this.transactions.filter((t) => senderWalletIds.has(t.walletId));
    const fraudEval = evaluateTransferRisk({
      userTransactions,
      amount,
      nowMs: this.now(),
      includeCandidateInVelocity: true
    });

    if (fraudEval.flagged) {
      reasons.push(...fraudEval.reasons);
    }

    const allowed =
      sourceWalletId !== targetWalletId &&
      Boolean(targetWallet) &&
      sourceWallet.status === 'ACTIVE' &&
      targetWallet.status === 'ACTIVE' &&
      availableBalance >= totalDebitRequired &&
      !dailyLimitExceeded;

    return {
      allowed,
      remainingBudget,
      projectedFraudScore: fraudEval.riskScore,
      dailyLimitExceeded,
      reasons,
      roundUpDelta,
      lockedAmount,
      availableBalance
    };
  }

  // --- Feature 5: Payment Request Links ---

  async createPaymentRequest({
    creatorWalletId,
    amount,
    currency = null,
    description = '',
    expiresAt = null,
    expiresInMinutes = null,
    maxUses = 1
  }) {
    const wallet = this.wallets[creatorWalletId];
    if (!wallet) {
      const err = new Error(`Creator wallet ${creatorWalletId} not found`);
      err.statusCode = 404;
      throw err;
    }

    const nowMs = this.now();
    let effectiveExpiresAt = null;
    if (expiresAt) {
      effectiveExpiresAt = new Date(expiresAt).toISOString();
    } else if (expiresInMinutes !== null && expiresInMinutes !== undefined) {
      effectiveExpiresAt = new Date(nowMs + Number(expiresInMinutes) * 60 * 1000).toISOString();
    }

    const request = {
      id: `REQ-${crypto.randomUUID().slice(0, 8).toUpperCase()}`,
      creatorWalletId,
      amount: roundMoney(amount),
      currency: currency || wallet.currency || 'INR',
      description: String(description || 'PayFlow Payment Request').trim(),
      expiresAt: effectiveExpiresAt,
      maxUses: Math.max(1, parseInt(maxUses, 10) || 1),
      uses: 0,
      status: 'ACTIVE',
      createdAt: new Date(nowMs).toISOString(),
      payers: []
    };
    this.paymentRequests.push(request);
    return { ...request, link: `/api/v1/requests/${request.id}` };
  }

  _syncRequestExpiry(reqObj) {
    if (!reqObj) return null;
    if (reqObj.status === 'ACTIVE' && reqObj.expiresAt && this.now() >= Date.parse(reqObj.expiresAt)) {
      reqObj.status = 'EXPIRED';
    }
    return reqObj;
  }

  async getPaymentRequestById(requestId) {
    const reqObj = this.paymentRequests.find((r) => r.id === requestId);
    if (!reqObj) return null;
    this._syncRequestExpiry(reqObj);
    return {
      ...reqObj,
      payers: [...reqObj.payers],
      link: `/api/v1/requests/${reqObj.id}`
    };
  }

  async payPaymentRequest({ requestId, payerWalletId, payerCustomerId = null, idempotency = null }) {
    const reqObj = this.paymentRequests.find((r) => r.id === requestId);
    if (!reqObj) {
      const err = new Error('Payment request not found');
      err.statusCode = 404;
      throw err;
    }
    this._syncRequestExpiry(reqObj);

    if (reqObj.status === 'EXPIRED') {
      const err = new Error('Payment request link has expired');
      err.statusCode = 410;
      err.errorCode = 'REQUEST_EXPIRED';
      throw err;
    }
    if (reqObj.status === 'PAID' || (reqObj.maxUses === 1 && reqObj.uses >= 1)) {
      const err = new Error('Payment request has already been paid');
      err.statusCode = 409;
      err.errorCode = 'REQUEST_ALREADY_PAID';
      throw err;
    }
    if (reqObj.status === 'EXHAUSTED' || reqObj.uses >= reqObj.maxUses) {
      reqObj.status = 'EXHAUSTED';
      const err = new Error('Payment request has reached its maximum uses');
      err.statusCode = 409;
      err.errorCode = 'REQUEST_EXHAUSTED';
      throw err;
    }
    if (payerWalletId === reqObj.creatorWalletId) {
      const err = new Error('Cannot pay your own payment request');
      err.statusCode = 400;
      throw err;
    }

    const transferResult = await this.executeTransfer({
      sourceWalletId: payerWalletId,
      targetWalletId: reqObj.creatorWalletId,
      amount: reqObj.amount,
      note: `Payment Request ${reqObj.id}: ${reqObj.description}`,
      idempotency: null
    });

    reqObj.uses += 1;
    if (reqObj.uses >= reqObj.maxUses) {
      reqObj.status = reqObj.maxUses === 1 ? 'PAID' : 'EXHAUSTED';
    }

    const payerRecord = {
      payerWalletId,
      payerCustomerId: payerCustomerId ?? this.wallets[payerWalletId]?.customerId ?? null,
      transactionId: transferResult.transaction.id,
      txnRef: transferResult.transaction.ref,
      amount: reqObj.amount,
      paidAt: new Date(this.now()).toISOString()
    };
    reqObj.payers.push(payerRecord);

    const responseBody = {
      status: 'SUCCESS',
      message: `Paid payment request ${reqObj.id}`,
      request: {
        ...reqObj,
        payers: [...reqObj.payers]
      },
      payer: payerRecord,
      transfer: transferResult
    };

    if (idempotency) {
      await this.saveIdempotency({ ...idempotency, statusCode: 200, responseBody });
    }
    return responseBody;
  }

  // --- Feature 6: Dispute Workflow ---

  async createDispute({ transactionId, openedByUserId, reason }) {
    const txn = this.transactions.find((t) => t.id === Number(transactionId));
    if (!txn) {
      const err = new Error(`Transaction ${transactionId} not found`);
      err.statusCode = 404;
      throw err;
    }

    const dispute = {
      id: ++this.nextSeq,
      transactionId: txn.id,
      walletId: txn.walletId,
      amount: txn.amount,
      openedByUserId,
      reason: String(reason || 'Disputed transaction').trim(),
      status: 'completed',
      resolutionNotes: null,
      resolvedByUserId: null,
      createdAt: new Date(this.now()).toISOString(),
      updatedAt: new Date(this.now()).toISOString()
    };
    this.disputes.push(dispute);
    return {
      ...dispute,
      allowedNextStates: getAllowedNextStates(dispute.status)
    };
  }

  async getDisputeById(disputeId) {
    const d = this.disputes.find((entry) => entry.id === Number(disputeId));
    if (!d) return null;
    return {
      ...d,
      allowedNextStates: getAllowedNextStates(d.status)
    };
  }

  async getDisputes(customerId = null) {
    let list = this.disputes;
    if (customerId !== null && customerId !== undefined) {
      const owned = new Set(
        Object.values(this.wallets)
          .filter((w) => w.customerId === customerId)
          .map((w) => w.walletId)
      );
      list = list.filter((d) => owned.has(d.walletId));
    }
    return list.map((d) => ({ ...d, allowedNextStates: getAllowedNextStates(d.status) }));
  }

  async transitionDispute({ disputeId, targetStatus, userRole, userId, notes = null }) {
    const dispute = this.disputes.find((d) => d.id === Number(disputeId));
    if (!dispute) {
      const err = new Error(`Dispute ${disputeId} not found`);
      err.statusCode = 404;
      throw err;
    }

    const check = validateDisputeTransition({
      currentStatus: dispute.status,
      targetStatus,
      userRole
    });
    if (!check.ok) {
      const err = new Error(check.message);
      err.statusCode = check.statusCode;
      err.errorCode = check.errorCode;
      err.allowedNextStates = check.allowedNextStates;
      throw err;
    }

    dispute.status = check.targetStatus;
    dispute.updatedAt = new Date(this.now()).toISOString();
    if (notes) dispute.resolutionNotes = String(notes);
    if (check.targetStatus === 'refunded' || check.targetStatus === 'rejected') {
      dispute.resolvedByUserId = userId;
    }

    let refundTransaction = null;
    if (check.targetStatus === 'refunded') {
      const wallet = this.wallets[dispute.walletId];
      if (wallet) {
        await this.withWalletLocks([wallet.walletId], async () => {
          wallet.balance = roundMoney(wallet.balance + Number(dispute.amount));
          refundTransaction = this._appendChainedTransaction({
            id: ++this.nextSeq,
            ref: `TXN-${crypto.randomUUID().slice(0, 8).toUpperCase()}-DRF`,
            type: 'REFUND',
            amount: Number(dispute.amount),
            currency: wallet.currency,
            status: 'SUCCESS',
            counterparty: `Dispute #${dispute.id} Refund`,
            parentTransactionId: dispute.transactionId,
            timestamp: new Date(this.now()).toTimeString().split(' ')[0],
            createdAt: formatLedgerTimestamp(this.now()),
            walletId: wallet.walletId
          });
        });
      }
    }

    return {
      dispute: {
        ...dispute,
        allowedNextStates: check.allowedNextStates
      },
      ...(refundTransaction ? { refundTransaction } : {})
    };
  }
}

module.exports = { MemoryStore, IDEMPOTENCY_TTL_MS };
