const axios = require('axios');
const { Credential, ApiLog } = require('../models');
const { encrypt, decrypt } = require('./crypto');

const BASE = process.env.FLIPKART_BASE_URL || 'https://api.flipkart.net';

async function requestToken(appId, appSecret) {
  const r = await axios.get(`${BASE}/oauth-service/oauth/token`, {
    params: { grant_type: 'client_credentials', scope: 'Seller_Api' },
    auth: { username: appId, password: appSecret },
    timeout: 20000,
  });
  return r.data; // { access_token, token_type, expires_in, scope }
}

async function getCreds() {
  const c = await Credential.findOne({ key: 'default' });
  if (!c) {
    const e = new Error('Flipkart credentials not configured');
    e.status = 412;
    throw e;
  }
  return c;
}

async function saveToken(c, data) {
  c.accessTokenEnc = encrypt(data.access_token);
  c.tokenExpiresAt = new Date(Date.now() + (data.expires_in || 3600 * 24 * 60) * 1000);
  await c.save();
  return data.access_token;
}

async function getAccessToken(force = false) {
  const c = await getCreds();
  const fresh = c.accessTokenEnc && c.tokenExpiresAt && c.tokenExpiresAt.getTime() - Date.now() > 5 * 60 * 1000;
  if (fresh && !force) return decrypt(c.accessTokenEnc);
  const data = await requestToken(c.appId, decrypt(c.appSecretEnc));
  return saveToken(c, data);
}

/**
 * Call a Flipkart Seller API. `path` starts with /sellers/... (or /oauth-service/...).
 * Retries once with a fresh token on 401. Returns axios response.
 */
async function fk({ method = 'GET', path, params, data, responseType, headers }) {
  if (/^https?:\/\//i.test(path)) path = new URL(path).pathname + new URL(path).search;
  const started = Date.now();
  const call = async (token) =>
    axios({
      method,
      url: `${BASE}${path}`,
      params,
      data,
      responseType,
      timeout: 60000,
      headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json', ...headers },
      validateStatus: () => true,
    });
  let res = await call(await getAccessToken());
  if (res.status === 401) res = await call(await getAccessToken(true));
  ApiLog.create({
    method,
    path: path.slice(0, 300),
    status: res.status,
    ms: Date.now() - started,
    error: res.status >= 400 ? JSON.stringify(res.data).slice(0, 500) : undefined,
  }).catch(() => {});
  return res;
}

// Same as fk but throws on HTTP errors with Flipkart's message attached.
async function fkOk(opts) {
  const res = await fk(opts);
  if (res.status >= 400) {
    const e = new Error(
      (res.data && (res.data.message || res.data.error_description || res.data.error)) || `Flipkart API returned ${res.status}`
    );
    e.status = res.status;
    e.details = res.data;
    throw e;
  }
  return res;
}

module.exports = { BASE, requestToken, getCreds, saveToken, getAccessToken, fk, fkOk };
