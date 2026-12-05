/*
 * Lotus Cinema — Bakong Open API (real payment verification)
 * ------------------------------------------------------------
 * The official National Bank of Cambodia API.
 *
 *   1. khqr.js builds the KHQR string (NBC SDK) for our Bakong account.
 *   2. This file hashes that exact string with MD5.
 *   3. We ask Bakong "has a payment matching this MD5 arrived?" and also
 *      check the amount, currency and receiving account in its answer.
 *
 * Geo-restriction: Bakong's production API only accepts requests from
 * Cambodia. A server outside Cambodia (e.g. Render in Oregon) gets 403.
 *
 * Settings (backend/.env — names only):
 *   BAKONG_ENV         sandbox (default) | production
 *   BAKONG_TOKEN       API token from api-bakong.nbc.gov.kh
 *   BAKONG_ACCOUNT_ID  your Bakong account id, e.g. name@bank
 *   BAKONG_EMAIL       optional: registered email, used to renew an
 *                      expired token automatically (once, on a 401)
 *
 * The token is never logged or returned. A renewed token is kept in
 * memory only; after a restart the .env token is used again.
 */
const crypto = require('crypto');

const BASE_URLS = {
  sandbox: 'https://sit-api-bakong.nbc.gov.kh',
  production: 'https://api-bakong.nbc.gov.kh',
};

let renewedToken = null; // in memory only

function enabled() {
  return !!(process.env.BAKONG_TOKEN && process.env.BAKONG_ACCOUNT_ID);
}

function envName() {
  const env = (process.env.BAKONG_ENV || 'sandbox').toLowerCase();
  return BASE_URLS[env] ? env : 'sandbox';
}

function baseUrl() {
  return BASE_URLS[envName()];
}

function accountId() {
  return process.env.BAKONG_ACCOUNT_ID;
}

function token() {
  return renewedToken || process.env.BAKONG_TOKEN;
}

// MD5 of the exact QR string — what check_transaction_by_md5 matches on.
function md5OfQr(qrString) {
  return crypto.createHash('md5').update(qrString).digest('hex');
}

async function readJson(res) {
  const text = await res.text();
  try {
    return { text, json: JSON.parse(text) };
  } catch {
    return { text, json: { raw: text } };
  }
}

// Error with the HTTP status and Bakong's own message (never the token).
function bakongError(what, res, text) {
  const err = new Error(`Bakong ${what} ${res.status}: ${String(text).slice(0, 200)}`);
  err.status = res.status;
  return err;
}

async function renewToken(email = process.env.BAKONG_EMAIL) {
  if (!email) throw new Error('Bakong renew_token: BAKONG_EMAIL is not set');
  const res = await fetch(`${baseUrl()}/v1/renew_token`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email }),
  });
  const { text, json } = await readJson(res);
  if (!res.ok || !json?.data?.token) throw bakongError('renew_token', res, text);
  return json.data.token;
}

// POST to Bakong. On a 401, renew the token once (if BAKONG_EMAIL is set)
// and retry once.
async function callBakong(path, body, { retried = false } = {}) {
  const res = await fetch(`${baseUrl()}${path}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token()}` },
    body: JSON.stringify(body),
  });
  const { text, json } = await readJson(res);

  if (res.status === 401 && !retried && process.env.BAKONG_EMAIL) {
    renewedToken = await renewToken();
    console.log('Bakong: token renewed after a 401 (kept in memory only).');
    return callBakong(path, body, { retried: true });
  }
  // 403 can mean: request from outside Cambodia, wrong BAKONG_ENV for this
  // token, or an invalid token.
  if (!res.ok) throw bakongError(path, res, text);
  return json;
}

// Has a payment for this exact QR arrived? Returns Bakong's transaction
// data when found, so the caller can check amount, currency and account.
async function checkTransactionByMd5(qrString) {
  const md5 = md5OfQr(qrString);
  const out = await callBakong('/v1/check_transaction_by_md5', { md5 });
  const found = out && (out.responseCode === 0 || out.responseCode === '0');
  return { found, md5, data: found ? out.data || null : null, responseCode: out?.responseCode };
}

// Sanity check that BAKONG_ACCOUNT_ID exists (field name: account_id).
async function checkAccountExists(id = accountId()) {
  return callBakong('/v1/check_bakong_account', { account_id: id });
}

module.exports = {
  enabled,
  envName,
  baseUrl,
  accountId,
  md5OfQr,
  checkTransactionByMd5,
  checkAccountExists,
  renewToken,
};
