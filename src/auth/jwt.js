/**
 * PayFlow — Zero-Trust HS256 JWT & Password Hashing Utilities
 * Uses Node.js built-in node:crypto with timing-safe signature verification.
 */

const crypto = require('crypto');

const DEFAULT_DEV_SECRET = 'payflow-dev-jwt-secret-change-in-prod-2026';
const VALID_ROLES = ['customer', 'merchant', 'compliance'];

function getJwtSecret(overrideSecret) {
  return overrideSecret || process.env.JWT_SECRET || DEFAULT_DEV_SECRET;
}

function base64UrlEncode(input) {
  const buf = Buffer.isBuffer(input) ? input : Buffer.from(String(input), 'utf8');
  return buf
    .toString('base64')
    .replace(/=/g, '')
    .replace(/\+/g, '-')
    .replace(/\//g, '_');
}

function base64UrlDecode(str) {
  let padded = str.replace(/-/g, '+').replace(/_/g, '/');
  while (padded.length % 4 !== 0) {
    padded += '=';
  }
  return Buffer.from(padded, 'base64').toString('utf8');
}

/**
 * Normalizes role strings to lowercase canonical roles: customer | merchant | compliance.
 */
function normalizeRole(role) {
  if (!role || typeof role !== 'string') return '';
  const lower = role.trim().toLowerCase();
  if (lower === 'admin') return 'compliance';
  return VALID_ROLES.includes(lower) ? lower : '';
}

/**
 * Signs an HS256 JWT token.
 * @param {object} payload
 * @param {object} [options]
 * @returns {string}
 */
function signJwt(payload, options = {}) {
  const secret = getJwtSecret(options.secret);
  const nowSec = Math.floor(Date.now() / 1000);
  const expiresIn = typeof options.expiresIn === 'number' ? options.expiresIn : 3600;

  const header = { alg: 'HS256', typ: 'JWT' };
  const claims = {
    iss: 'https://api.payflow.fintech.com',
    iat: nowSec,
    exp: nowSec + expiresIn,
    jti: crypto.randomUUID(),
    ...payload
  };

  const encodedHeader = base64UrlEncode(JSON.stringify(header));
  const encodedPayload = base64UrlEncode(JSON.stringify(claims));
  const signingInput = `${encodedHeader}.${encodedPayload}`;

  const signature = crypto
    .createHmac('sha256', secret)
    .update(signingInput)
    .digest();

  return `${signingInput}.${base64UrlEncode(signature)}`;
}

/**
 * Verifies an HS256 JWT token using timing-safe comparison.
 * @param {string} token
 * @param {object} [options]
 * @returns {object} decoded claims
 */
function verifyJwt(token, options = {}) {
  if (!token || typeof token !== 'string') {
    throw new Error('Missing token');
  }

  const parts = token.split('.');
  if (parts.length !== 3) {
    throw new Error('Malformed JWT');
  }

  const [encodedHeader, encodedPayload, encodedSig] = parts;
  let header;
  let payload;
  try {
    header = JSON.parse(base64UrlDecode(encodedHeader));
    payload = JSON.parse(base64UrlDecode(encodedPayload));
  } catch (_) {
    throw new Error('Invalid JWT encoding');
  }

  if (header.alg !== 'HS256' || header.typ !== 'JWT') {
    throw new Error('Unsupported JWT algorithm');
  }

  const secret = getJwtSecret(options.secret);
  const expectedSig = base64UrlEncode(
    crypto
      .createHmac('sha256', secret)
      .update(`${encodedHeader}.${encodedPayload}`)
      .digest()
  );

  const sigBuf = Buffer.from(encodedSig, 'utf8');
  const expectedBuf = Buffer.from(expectedSig, 'utf8');
  if (sigBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(sigBuf, expectedBuf)) {
    throw new Error('Invalid JWT signature');
  }

  const nowSec = Math.floor(Date.now() / 1000);
  if (typeof payload.exp !== 'number' || nowSec >= payload.exp) {
    throw new Error('JWT token expired');
  }
  if (typeof payload.nbf === 'number' && nowSec < payload.nbf) {
    throw new Error('JWT token not yet active');
  }

  payload.role = normalizeRole(payload.role);
  if (!payload.role) {
    throw new Error('Invalid role claim');
  }

  return payload;
}

/**
 * Hashes a password with scrypt and a random 16-byte salt.
 */
function hashPassword(password) {
  const salt = crypto.randomBytes(16).toString('hex');
  const hash = crypto.scryptSync(password, salt, 64).toString('hex');
  return `scrypt$${salt}$${hash}`;
}

/**
 * Verifies a password against a stored scrypt hash.
 */
function verifyPassword(password, storedHash) {
  if (!password || !storedHash || typeof storedHash !== 'string') return false;
  const parts = storedHash.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, originalHex] = parts;
  const derived = crypto.scryptSync(password, salt, 64);
  const original = Buffer.from(originalHex, 'hex');
  if (derived.length !== original.length) return false;
  return crypto.timingSafeEqual(derived, original);
}

/**
 * Extracts Bearer token from Authorization header.
 */
function extractBearerToken(req) {
  const authHeader = req.headers && (req.headers.authorization || req.headers.Authorization);
  if (!authHeader || typeof authHeader !== 'string') return null;
  const match = authHeader.match(/^Bearer\s+(.+)$/i);
  return match ? match[1].trim() : null;
}

module.exports = {
  VALID_ROLES,
  normalizeRole,
  signJwt,
  verifyJwt,
  hashPassword,
  verifyPassword,
  extractBearerToken,
  getJwtSecret
};
