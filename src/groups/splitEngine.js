/**
 * PayFlow — Group Expense Splitting & Greedy Minimal Cash-Flow Settlement
 */

function roundMoney(value) {
  return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
}

/**
 * Splits totalAmount equally in integer paise/cents across members.
 */
function buildEqualShares(totalAmount, members) {
  const totalCents = Math.round(Number(totalAmount) * 100);
  const count = members.length;
  const base = Math.floor(totalCents / count);
  const remainder = totalCents - base * count;

  return members.map((m, idx) => ({
    memberId: m.id,
    shareAmount: (base + (idx < remainder ? 1 : 0)) / 100
  }));
}

/**
 * Greedy settlement algorithm:
 * Repeatedly matches the largest creditor (max positive net) with the largest debtor (most negative net).
 * Guarantees at most (members.length - 1) payments.
 */
function computeGreedySettlement(members, expenses = []) {
  const netById = new Map();
  const nameById = new Map();

  for (const m of members) {
    netById.set(m.id, 0);
    nameById.set(m.id, m.displayName || m.name || `Member #${m.id}`);
  }

  for (const exp of expenses) {
    const paidBy = exp.paidByMemberId;
    const total = Number(exp.totalAmount) || 0;
    if (netById.has(paidBy)) {
      netById.set(paidBy, roundMoney(netById.get(paidBy) + total));
    }
    for (const share of exp.shares || []) {
      if (netById.has(share.memberId)) {
        netById.set(share.memberId, roundMoney(netById.get(share.memberId) - Number(share.shareAmount)));
      }
    }
  }

  const creditors = [];
  const debtors = [];
  const netBalances = [];

  for (const m of members) {
    const net = roundMoney(netById.get(m.id) || 0);
    netBalances.push({
      memberId: m.id,
      displayName: nameById.get(m.id),
      netBalance: net
    });
    if (net > 0.005) {
      creditors.push({ memberId: m.id, displayName: nameById.get(m.id), amount: net });
    } else if (net < -0.005) {
      debtors.push({ memberId: m.id, displayName: nameById.get(m.id), amount: roundMoney(-net) });
    }
  }

  const payments = [];
  while (creditors.length > 0 && debtors.length > 0) {
    creditors.sort((a, b) => b.amount - a.amount);
    debtors.sort((a, b) => b.amount - a.amount);

    const creditor = creditors[0];
    const debtor = debtors[0];
    const transferAmount = roundMoney(Math.min(creditor.amount, debtor.amount));

    if (transferAmount > 0) {
      payments.push({
        fromMemberId: debtor.memberId,
        fromName: debtor.displayName,
        toMemberId: creditor.memberId,
        toName: creditor.displayName,
        amount: transferAmount
      });
    }

    creditor.amount = roundMoney(creditor.amount - transferAmount);
    debtor.amount = roundMoney(debtor.amount - transferAmount);

    if (creditor.amount <= 0.005) creditors.shift();
    if (debtor.amount <= 0.005) debtors.shift();
  }

  return {
    netBalances,
    payments
  };
}

module.exports = {
  buildEqualShares,
  computeGreedySettlement
};
