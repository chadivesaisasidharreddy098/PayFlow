/**
 * PayFlow — Round-Up Savings Vault Calculator
 */

const DAY_MS = 24 * 60 * 60 * 1000;
const THIRTY_DAYS_MS = 30 * DAY_MS;

function roundMoney(value) {
  return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
}

/**
 * Computes the delta needed to round an amount up to the next whole unit.
 * Whole numbers (e.g. 100.00) yield 0.00.
 */
function computeRoundUpDelta(amount) {
  const num = roundMoney(amount);
  if (!Number.isFinite(num) || num <= 0) return 0;
  const nextWhole = Math.ceil(num);
  return roundMoney(nextWhole - num);
}

/**
 * Computes progress percent and estimated completion date from 30-day average round-up velocity.
 */
function computeVaultMetrics(vault, roundUpTransactions = [], nowMs = Date.now()) {
  const goalAmount = roundMoney(vault.goalAmount);
  const savedAmount = roundMoney(vault.savedAmount);
  const progressPercent = goalAmount > 0
    ? Math.min(100, roundMoney((savedAmount / goalAmount) * 100))
    : 100;

  const cutoff = nowMs - THIRTY_DAYS_MS;
  let sum30d = 0;

  for (const txn of roundUpTransactions) {
    if (txn.type !== 'VAULT_ROUNDUP' || txn.status === 'FAILED') continue;
    const ts = typeof txn.createdAtMs === 'number'
      ? txn.createdAtMs
      : Date.parse(String(txn.createdAt || '').includes('T') ? txn.createdAt : `${String(txn.createdAt || '').replace(' ', 'T')}Z`);
    if (Number.isFinite(ts) && ts >= cutoff && ts <= nowMs) {
      sum30d += Number(txn.amount) || 0;
    }
  }

  const avgPerDayExact = sum30d / 30;
  const averageRoundUpPerDay = Number(avgPerDayExact.toFixed(4));

  let estimatedDaysRemaining = null;
  let estimatedCompletionDate = null;

  if (savedAmount >= goalAmount) {
    estimatedDaysRemaining = 0;
    estimatedCompletionDate = new Date(nowMs).toISOString();
  } else if (avgPerDayExact > 0) {
    const remaining = roundMoney(goalAmount - savedAmount);
    estimatedDaysRemaining = Math.ceil(remaining / avgPerDayExact);
    estimatedCompletionDate = new Date(nowMs + estimatedDaysRemaining * DAY_MS).toISOString();
  }

  return {
    progressPercent,
    averageRoundUpPerDay,
    estimatedDaysRemaining,
    estimatedCompletionDate
  };
}

module.exports = {
  computeRoundUpDelta,
  computeVaultMetrics
};
