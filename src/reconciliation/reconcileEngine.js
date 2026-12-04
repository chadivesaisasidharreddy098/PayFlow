/**
 * PayFlow — Settlement CSV Parser & Ledger Reconciliation Engine
 * Accepts CSV columns: reference, amount, date, status
 * Classifies results into: matched, missing_internal, missing_external, amount_mismatch, duplicates
 */

function roundMoney(value) {
  return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
}

function normalizeStatus(status) {
  return String(status || '').trim().toUpperCase();
}

function splitCsvLine(line) {
  const fields = [];
  let current = '';
  let inQuotes = false;

  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === '"') {
      if (inQuotes && line[i + 1] === '"') {
        current += '"';
        i += 1;
      } else {
        inQuotes = !inQuotes;
      }
    } else if (ch === ',' && !inQuotes) {
      fields.push(current.trim());
      current = '';
    } else {
      current += ch;
    }
  }
  fields.push(current.trim());
  return fields;
}

/**
 * Extracts raw CSV text from either raw text/csv, JSON `{ csv }`, or multipart/form-data payloads.
 */
function extractCsvText(rawBody, contentType = '') {
  const ct = String(contentType || '').toLowerCase();
  const bodyStr = Buffer.isBuffer(rawBody) ? rawBody.toString('utf8') : String(rawBody || '');

  if (!bodyStr || !bodyStr.trim()) {
    const err = new Error('CSV payload is required');
    err.statusCode = 400;
    err.errorCode = 'EMPTY_CSV';
    throw err;
  }

  if (ct.includes('application/json') || bodyStr.trim().startsWith('{')) {
    try {
      const parsed = JSON.parse(bodyStr);
      if (typeof parsed.csv === 'string') {
        return parsed.csv;
      }
    } catch (_) {
      if (ct.includes('application/json')) {
        const err = new Error('Malformed JSON payload; expected { csv: "..." }');
        err.statusCode = 400;
        err.errorCode = 'INVALID_JSON';
        throw err;
      }
    }
  }

  if (ct.includes('multipart/form-data')) {
    const boundaryMatch = ct.match(/boundary=([^;]+)/i);
    if (boundaryMatch) {
      const boundary = boundaryMatch[1].replace(/^"|"$/g, '');
      const parts = bodyStr.split(`--${boundary}`);
      for (const part of parts) {
        if (!part.includes('Content-Disposition')) continue;
        const headerEnd = part.indexOf('\r\n\r\n') !== -1 ? part.indexOf('\r\n\r\n') : part.indexOf('\n\n');
        if (headerEnd === -1) continue;
        const sepLen = part.indexOf('\r\n\r\n') !== -1 ? 4 : 2;
        const partHeaders = part.slice(0, headerEnd).toLowerCase();
        if (partHeaders.includes('name="file"') || partHeaders.includes('name="csv"') || partHeaders.includes('.csv')) {
          return part.slice(headerEnd + sepLen).replace(/\r?\n--$/, '').trim();
        }
      }
    }
  }

  return bodyStr;
}

/**
 * Parses CSV text expecting columns: reference, amount, date, status.
 */
function parseReconciliationCsv(csvText) {
  const clean = String(csvText || '').replace(/^\uFEFF/, '');
  const rawLines = clean.split(/\r?\n/).filter((line) => line.trim().length > 0);
  if (rawLines.length < 2) {
    const err = new Error('CSV must include a header row and at least one data row');
    err.statusCode = 400;
    err.errorCode = 'INVALID_CSV';
    throw err;
  }

  const headers = splitCsvLine(rawLines[0]).map((h) => h.toLowerCase());
  const requiredCols = ['reference', 'amount', 'date', 'status'];
  const colIndex = {};

  for (const col of requiredCols) {
    const idx = headers.indexOf(col);
    if (idx === -1) {
      const err = new Error(`CSV is missing required column "${col}" (expected: reference, amount, date, status)`);
      err.statusCode = 400;
      err.errorCode = 'MISSING_CSV_COLUMN';
      throw err;
    }
    colIndex[col] = idx;
  }

  const rows = [];
  for (let i = 1; i < rawLines.length; i++) {
    const cells = splitCsvLine(rawLines[i]);
    const reference = String(cells[colIndex.reference] || '').trim();
    const rawAmount = cells[colIndex.amount];
    const parsedAmount = Number(String(rawAmount || '').replace(/,/g, ''));
    const date = String(cells[colIndex.date] || '').trim();
    const status = String(cells[colIndex.status] || '').trim();

    if (!reference) {
      const err = new Error(`CSV row ${i + 1} is missing a transaction reference`);
      err.statusCode = 400;
      err.errorCode = 'INVALID_CSV_ROW';
      throw err;
    }
    if (!Number.isFinite(parsedAmount) || parsedAmount < 0) {
      const err = new Error(`CSV row ${i + 1} has invalid amount "${rawAmount}"`);
      err.statusCode = 400;
      err.errorCode = 'INVALID_CSV_ROW';
      throw err;
    }

    rows.push({
      rowNumber: i + 1,
      reference,
      amount: roundMoney(parsedAmount),
      date,
      status
    });
  }

  return rows;
}

/**
 * Reconciles parsed CSV rows against internal ledger transactions by reference.
 */
function reconcileTransactions(csvRows, internalTransactions) {
  const internalByRef = new Map();
  for (const txn of internalTransactions || []) {
    const ref = String(txn.ref || txn.txnRef || '').trim();
    if (ref && !internalByRef.has(ref)) {
      internalByRef.set(ref, txn);
    }
  }

  const seenExternalRows = new Map();
  const matchedInternalRefs = new Set();

  const matched = [];
  const missing_internal = [];
  const missing_external = [];
  const amount_mismatch = [];
  const duplicates = [];

  for (const row of csvRows) {
    const ref = row.reference;
    if (seenExternalRows.has(ref)) {
      const firstRow = seenExternalRows.get(ref);
      duplicates.push({
        rowNumber: row.rowNumber,
        firstSeenRow: firstRow.rowNumber,
        reference: ref,
        amount: row.amount,
        date: row.date,
        status: row.status,
        reason: `Duplicate reference in CSV (first seen at row ${firstRow.rowNumber})`
      });
      continue;
    }

    seenExternalRows.set(ref, row);
    const internal = internalByRef.get(ref);

    if (!internal) {
      missing_internal.push({
        rowNumber: row.rowNumber,
        reference: ref,
        externalAmount: row.amount,
        date: row.date,
        externalStatus: row.status,
        reason: 'Present in uploaded CSV but missing from internal ledger'
      });
      continue;
    }

    matchedInternalRefs.add(ref);
    const internalAmount = roundMoney(internal.amount);
    const diff = roundMoney(row.amount - internalAmount);

    if (Math.abs(diff) > 0.009) {
      amount_mismatch.push({
        rowNumber: row.rowNumber,
        reference: ref,
        externalAmount: row.amount,
        internalAmount,
        difference: diff,
        date: row.date,
        externalStatus: row.status,
        internalStatus: internal.status,
        internalId: internal.id,
        walletId: internal.walletId,
        reason: `CSV amount ${row.amount.toFixed(2)} differs from internal ledger amount ${internalAmount.toFixed(2)}`
      });
    } else {
      matched.push({
        rowNumber: row.rowNumber,
        reference: ref,
        amount: internalAmount,
        date: row.date,
        externalStatus: row.status,
        internalStatus: internal.status,
        statusMatch: normalizeStatus(row.status) === normalizeStatus(internal.status),
        internalId: internal.id,
        walletId: internal.walletId,
        counterparty: internal.counterparty || null
      });
    }
  }

  for (const txn of internalTransactions || []) {
    const ref = String(txn.ref || txn.txnRef || '').trim();
    if (!ref || matchedInternalRefs.has(ref)) continue;

    missing_external.push({
      reference: ref,
      internalId: txn.id,
      internalAmount: roundMoney(txn.amount),
      type: txn.type,
      internalStatus: txn.status,
      date: txn.createdAt || null,
      walletId: txn.walletId,
      counterparty: txn.counterparty || null,
      reason: 'Present in internal ledger but missing from uploaded CSV'
    });
  }

  return {
    summary: {
      totalCsvRows: csvRows.length,
      uniqueCsvReferences: seenExternalRows.size,
      totalInternalTransactions: (internalTransactions || []).length,
      matchedCount: matched.length,
      missingInternalCount: missing_internal.length,
      missingExternalCount: missing_external.length,
      amountMismatchCount: amount_mismatch.length,
      duplicatesCount: duplicates.length
    },
    matched,
    missing_internal,
    missing_external,
    amount_mismatch,
    duplicates
  };
}

module.exports = {
  extractCsvText,
  parseReconciliationCsv,
  reconcileTransactions
};
