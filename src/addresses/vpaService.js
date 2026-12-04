/**
 * PayFlow — Virtual Payment Address (VPA) & QR Payload Service
 * Format: <local>@payflow (e.g. sai@payflow, aws@payflow)
 */

const VPA_REGEX = /^[a-z0-9][a-z0-9._-]{1,62}@payflow$/;

function roundMoney(value) {
  return Math.round((Number(value) + Number.EPSILON) * 100) / 100;
}

function normalizeVpa(rawVpa) {
  return String(rawVpa || '').trim().toLowerCase();
}

function isValidPayflowVpa(rawVpa) {
  return VPA_REGEX.test(normalizeVpa(rawVpa));
}

function parseOptionalQrAmount(rawAmount) {
  if (rawAmount === undefined || rawAmount === null || String(rawAmount).trim() === '') {
    return null;
  }
  const num = Number(rawAmount);
  if (!Number.isFinite(num) || num <= 0) {
    const err = new Error('QR amount must be a finite positive number when provided');
    err.statusCode = 400;
    err.errorCode = 'INVALID_AMOUNT';
    throw err;
  }
  return roundMoney(num);
}

/**
 * Builds a URI-encoded PayFlow QR payload encoding VPA and optional amount.
 */
function buildQrPayload({
  vpa,
  displayName = '',
  amount = null,
  currency = 'INR',
  note = ''
}) {
  const normalizedVpa = normalizeVpa(vpa);
  if (!isValidPayflowVpa(normalizedVpa)) {
    const err = new Error('Valid @payflow VPA is required (e.g. name@payflow)');
    err.statusCode = 400;
    err.errorCode = 'INVALID_VPA';
    throw err;
  }

  const parsedAmount = parseOptionalQrAmount(amount);
  const cleanCurrency = String(currency || 'INR').trim().toUpperCase();

  const params = new URLSearchParams();
  params.set('pa', normalizedVpa);
  params.set('pn', String(displayName || normalizedVpa).trim());
  params.set('cu', cleanCurrency);
  if (parsedAmount !== null) {
    params.set('am', parsedAmount.toFixed(2));
  }
  if (note && String(note).trim()) {
    params.set('tn', String(note).trim());
  }

  return {
    vpa: normalizedVpa,
    displayName: String(displayName || normalizedVpa).trim(),
    amount: parsedAmount,
    currency: cleanCurrency,
    payload: `payflow://pay?${params.toString()}`
  };
}

module.exports = {
  VPA_REGEX,
  normalizeVpa,
  isValidPayflowVpa,
  parseOptionalQrAmount,
  buildQrPayload
};
