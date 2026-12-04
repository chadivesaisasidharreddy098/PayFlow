/**
 * PayFlow — Per-User Baseline Fraud Detection Engine
 * Replaces static global thresholds with statistical per-user baselines:
 *  1. 30-day rolling mean & standard deviation of transaction amounts (> mean + 3 * stdDev flagged)
 *  2. 10-minute transfer velocity window (> 5 transfers in 10 minutes flagged)
 * Returns: { flagged, riskScore (0..100), decision, reasons, metrics }
 */

const THIRTY_DAYS_MS = 30 * 24 * 60 * 60 * 1000;
const TEN_MINUTES_MS = 10 * 60 * 1000;
const VELOCITY_LIMIT = 5;
const MIN_BASELINE_SAMPLES = 2;

function round2(value) {
  return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
}

function parseTxnTimestampMs(txn) {
  if (typeof txn.createdAtMs === 'number' && Number.isFinite(txn.createdAtMs)) {
    return txn.createdAtMs;
  }
  if (typeof txn.createdAt === 'string' && txn.createdAt.trim()) {
    const iso = txn.createdAt.includes('T')
      ? txn.createdAt
      : txn.createdAt.replace(' ', 'T') + 'Z';
    const parsed = Date.parse(iso);
    if (Number.isFinite(parsed)) return parsed;
  }
  if (txn.createdAt instanceof Date) {
    return txn.createdAt.getTime();
  }
  return null;
}

/**
 * Computes mean and population standard deviation of a user's transaction amounts
 * over the last 30 days relative to `nowMs`.
 */
function computeUserBaseline(transactions, nowMs = Date.now()) {
  const windowStart = nowMs - THIRTY_DAYS_MS;
  const amounts = [];

  for (const txn of transactions) {
    if (txn.status === 'FAILED' || txn.status === 'CANCELLED') continue;
    const ts = parseTxnTimestampMs(txn);
    if (ts === null || ts < windowStart || ts > nowMs) continue;
    const amt = Number(txn.amount);
    if (Number.isFinite(amt) && amt > 0) {
      amounts.push(amt);
    }
  }

  const sampleCount = amounts.length;
  if (sampleCount === 0) {
    return {
      sampleCount: 0,
      meanAmount: 0,
      stdDevAmount: 0,
      threeSigmaThreshold: 0
    };
  }

  const sum = amounts.reduce((acc, v) => acc + v, 0);
  const meanAmount = sum / sampleCount;
  const variance = amounts.reduce((acc, v) => acc + Math.pow(v - meanAmount, 2), 0) / sampleCount;
  const stdDevAmount = Math.sqrt(variance);
  const threeSigmaThreshold = meanAmount + 3 * stdDevAmount;

  return {
    sampleCount,
    meanAmount: round2(meanAmount),
    stdDevAmount: round2(stdDevAmount),
    threeSigmaThreshold: round2(threeSigmaThreshold)
  };
}

/**
 * Counts transfers by the user in the last 10 minutes relative to `nowMs`.
 */
function countRecentTransfers(transactions, nowMs = Date.now()) {
  const windowStart = nowMs - TEN_MINUTES_MS;
  let count = 0;

  for (const txn of transactions) {
    if (txn.status === 'FAILED' || txn.status === 'CANCELLED') continue;
    if (txn.type !== 'TRANSFER_DEBIT' && txn.type !== 'TRANSFER') continue;
    const ts = parseTxnTimestampMs(txn);
    if (ts !== null && ts >= windowStart && ts <= nowMs) {
      count += 1;
    }
  }

  return count;
}

/**
 * Evaluates a candidate transfer against the user's 30-day statistical baseline
 * and 10-minute transfer velocity window.
 *
 * @param {object} params
 * @param {Array<object>} params.userTransactions - Prior transactions belonging to the user
 * @param {number} params.amount - Candidate transfer amount
 * @param {number} [params.nowMs] - Evaluation timestamp in ms
 * @param {boolean} [params.includeCandidateInVelocity=true] - Whether candidate counts toward 10-min velocity
 * @returns {{ flagged: boolean, riskScore: number, decision: string, reasons: string[], metrics: object }}
 */
function evaluateTransferRisk({
  userTransactions = [],
  amount,
  nowMs = Date.now(),
  includeCandidateInVelocity = true
}) {
  const numericAmount = round2(amount);
  const baseline = computeUserBaseline(userTransactions, nowMs);
  const priorTransfersIn10Min = countRecentTransfers(userTransactions, nowMs);
  const transfersIn10Min = includeCandidateInVelocity
    ? priorTransfersIn10Min + 1
    : priorTransfersIn10Min;

  const reasons = [];
  let riskScore = 0;

  let zScore = null;
  if (baseline.sampleCount >= MIN_BASELINE_SAMPLES) {
    if (baseline.stdDevAmount > 0) {
      zScore = round2((numericAmount - baseline.meanAmount) / baseline.stdDevAmount);
    }

    const exceedsThreeSigma = baseline.stdDevAmount > 0
      ? numericAmount > baseline.meanAmount + 3 * baseline.stdDevAmount
      : numericAmount > baseline.meanAmount;

    if (exceedsThreeSigma) {
      const deviationPoints = zScore !== null
        ? Math.min(20, Math.max(0, Math.round((zScore - 3) * 5)))
        : 10;
      riskScore += 40 + deviationPoints; // 40..60 points

      if (zScore !== null) {
        reasons.push(
          `Transfer amount ₹${numericAmount.toFixed(2)} is ${zScore} standard deviations above 30-day mean ₹${baseline.meanAmount.toFixed(2)} (3σ threshold: ₹${baseline.threeSigmaThreshold.toFixed(2)})`
        );
      } else {
        reasons.push(
          `Transfer amount ₹${numericAmount.toFixed(2)} exceeds 30-day zero-variance baseline mean ₹${baseline.meanAmount.toFixed(2)} (std dev: ₹0.00)`
        );
      }
    } else if (zScore !== null && zScore > 1) {
      riskScore += Math.min(15, Math.round(zScore * 5));
    }
  }

  const exceedsVelocity = transfersIn10Min > VELOCITY_LIMIT;
  if (exceedsVelocity) {
    const excessCount = transfersIn10Min - VELOCITY_LIMIT;
    riskScore += 30 + Math.min(10, excessCount * 5); // 30..40 points
    reasons.push(
      `High transfer velocity: ${transfersIn10Min} transfers within 10 minutes (limit: ${VELOCITY_LIMIT})`
    );
  } else if (transfersIn10Min >= 4) {
    riskScore += 10;
  }

  riskScore = Math.max(0, Math.min(100, riskScore));
  const flagged = reasons.length > 0;
  const decision = riskScore >= 70 ? 'HIGH_RISK' : (flagged ? 'SUSPICIOUS' : 'NORMAL');

  return {
    flagged,
    riskScore,
    decision,
    reasons,
    metrics: {
      windowDays: 30,
      sampleCount: baseline.sampleCount,
      meanAmount: baseline.meanAmount,
      stdDevAmount: baseline.stdDevAmount,
      threeSigmaThreshold: baseline.threeSigmaThreshold,
      zScore,
      amount: numericAmount,
      velocityWindowMinutes: 10,
      priorTransfersIn10Min,
      transfersIn10Min,
      velocityLimit: VELOCITY_LIMIT
    }
  };
}

module.exports = {
  THIRTY_DAYS_MS,
  TEN_MINUTES_MS,
  VELOCITY_LIMIT,
  MIN_BASELINE_SAMPLES,
  computeUserBaseline,
  countRecentTransfers,
  evaluateTransferRisk
};
