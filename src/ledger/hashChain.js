/**
 * PayFlow — Cryptographic Transaction Ledger Hash Chain
 * Computes and verifies tamper-evident SHA-256 links across ledger rows:
 *   row_hash = SHA-256(id | wallet_id | amount | currency | type | created_at | prev_hash)
 */

const crypto = require('crypto');

const GENESIS_PREV_HASH = '0'.repeat(64);

/**
 * Formats a Date or timestamp string deterministically as 'YYYY-MM-DD HH:MM:SS' (UTC).
 */
function formatLedgerTimestamp(input) {
  if (typeof input === 'string' && /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(input)) {
    return input;
  }
  const date = input instanceof Date ? input : new Date(input || Date.now());
  return date.toISOString().slice(0, 19).replace('T', ' ');
}

/**
 * Computes the canonical SHA-256 row_hash over:
 * id, wallet_id, amount, currency, type, created_at, prev_hash.
 */
function computeRowHash({ id, walletId, amount, currency, type, createdAt, prevHash }) {
  const normalizedAmount = Number(amount).toFixed(2);
  const normalizedCurrency = String(currency || 'INR');
  const normalizedCreatedAt = formatLedgerTimestamp(createdAt);
  const canonical = [
    String(id),
    String(walletId),
    normalizedAmount,
    normalizedCurrency,
    String(type),
    normalizedCreatedAt,
    String(prevHash)
  ].join('|');

  return crypto.createHash('sha256').update(canonical, 'utf8').digest('hex');
}

/**
 * Walks an array of ledger rows (sorted ascending by id) and verifies every link.
 * @returns {{ valid: true } | { valid: false, firstBrokenId: number }}
 */
function verifyHashChain(rows) {
  const ordered = [...rows].sort((a, b) => Number(a.id) - Number(b.id));
  let expectedPrevHash = GENESIS_PREV_HASH;

  for (const row of ordered) {
    if (row.prevHash !== expectedPrevHash) {
      return { valid: false, firstBrokenId: row.id };
    }

    const expectedRowHash = computeRowHash({
      id: row.id,
      walletId: row.walletId,
      amount: row.amount,
      currency: row.currency || 'INR',
      type: row.type,
      createdAt: row.createdAt,
      prevHash: row.prevHash
    });

    if (row.rowHash !== expectedRowHash) {
      return { valid: false, firstBrokenId: row.id };
    }

    expectedPrevHash = row.rowHash;
  }

  return { valid: true };
}

module.exports = {
  GENESIS_PREV_HASH,
  formatLedgerTimestamp,
  computeRowHash,
  verifyHashChain
};
