// Ticket tokens, setup codes and device signatures. The pepper is passed in; it is never logged.
const crypto = require('crypto');

const newToken = () => crypto.randomBytes(32).toString('base64url'); // 43 chars
const newSetupCode = () => crypto.randomBytes(16).toString('base64url');
const TOKEN_SHAPE = /^[A-Za-z0-9_-]{43}$/;

function hmac(pepper, value) {
  if (!pepper) throw new Error('KIOSK_TOKEN_PEPPER is not set');
  return crypto.createHmac('sha256', pepper).update(value).digest('hex');
}

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');

// Must stay identical to kiosk-agent/agent.js signingText().
const signingText = ({ deviceId, counter, ts, method, path, body }) =>
  [deviceId, counter, ts, method, path, sha256(JSON.stringify(body || {}))].join('|');

function isEd25519(publicKeyPem) {
  try {
    return crypto.createPublicKey(publicKeyPem).asymmetricKeyType === 'ed25519';
  } catch {
    return false;
  }
}

const MAX_SKEW_MS = 60_000;

// True only for a fresh, increasing, correctly signed request from an active device.
function verifyDeviceRequest(device, req, signature, now = Date.now()) {
  if (!device || device.status !== 'ACTIVE' || !device.public_key) return false;
  if (!Number.isInteger(req.counter) || req.counter <= Number(device.last_counter)) return false;
  if (!(Math.abs(now - Date.parse(req.ts)) <= MAX_SKEW_MS)) return false;
  try {
    return crypto.verify(null, Buffer.from(signingText(req)), device.public_key, Buffer.from(String(signature || ''), 'base64url'));
  } catch {
    return false;
  }
}

module.exports = { newToken, newSetupCode, TOKEN_SHAPE, hmac, signingText, isEd25519, verifyDeviceRequest };
