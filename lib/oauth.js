'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { easyMcpHome } = require('./config');
const { sha256hex, safeEqual } = require('./security');
const { sendJson, readBody } = require('./http-helpers');

const oauthClientsFile = path.join(easyMcpHome, 'oauth-clients.json');
const oauthTokensFile = path.join(easyMcpHome, 'oauth-tokens.json');

function loadOAuthStore(file) {
  try {
    return new Map(Object.entries(JSON.parse(fs.readFileSync(file, 'utf8'))));
  } catch {
    return new Map();
  }
}

const oauthClients = loadOAuthStore(oauthClientsFile); // client_id -> { secretHash, redirect_uris, authMethod, createdAt }
const oauthTokens = loadOAuthStore(oauthTokensFile);   // sha256(token) -> { type, clientId, exp, createdAt }
const oauthCodes = new Map(); // code -> { exp, challenge, method, clientId, redirectUri }

function saveOAuth() {
  try {
    fs.mkdirSync(easyMcpHome, { recursive: true, mode: 0o700 });
    for (const [file, map] of [[oauthClientsFile, oauthClients], [oauthTokensFile, oauthTokens]]) {
      const tmp = file + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(Object.fromEntries(map)), { mode: 0o600 });
      fs.renameSync(tmp, file);
    }
  } catch {}
}

function pruneOAuthClients() {
  if (oauthClients.size <= 100) return;
  const sorted = [...oauthClients.entries()].sort((a, b) => (a[1].createdAt || 0) - (b[1].createdAt || 0));
  for (const [id] of sorted.slice(0, oauthClients.size - 100)) oauthClients.delete(id);
}

const registerHits = [];
function registerRateOk() {
  const now = Date.now();
  while (registerHits.length && registerHits[0] < now - 60000) registerHits.shift();
  if (registerHits.length >= 20) return false;
  registerHits.push(now);
  return true;
}

function validRedirectUri(u) {
  try {
    const x = new URL(String(u));
    if (x.protocol === 'https:') return true;
    return x.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(x.hostname);
  } catch { return false; }
}

function handleOAuthConfig(req, res, base) {
  return sendJson(res, 200, {
    issuer: base,
    authorization_endpoint: `${base}/oauth/authorize`,
    token_endpoint: `${base}/oauth/token`,
    registration_endpoint: `${base}/oauth/register`,
    scopes_supported: ['mcp', 'mcp:read', 'mcp:write'],
    response_types_supported: ['code'],
    grant_types_supported: ['authorization_code', 'refresh_token'],
    code_challenge_methods_supported: ['S256', 'plain'],
    token_endpoint_auth_methods_supported: ['client_secret_post', 'client_secret_basic', 'none']
  });
}

function handleOAuthProtectedResource(req, res, base, suffix = '') {
  const resource = suffix ? `${base}${suffix}` : `${base}/mcp`;
  const out = {
    resource,
    authorization_servers: [base],
    bearer_methods_supported: ['header']
  };
  if (suffix) out.scopes_supported = ['mcp'];
  return sendJson(res, 200, out);
}

async function handleOAuthRegister(req, res) {
  if (!registerRateOk()) {
    return sendJson(res, 429, {
      error: 'rate_limited',
      error_description: 'Too many registrations, try again in a minute'
    });
  }
  let meta = {};
  try { meta = JSON.parse(await readBody(req, 65536) || '{}'); } catch {}
  const rawUris = Array.isArray(meta.redirect_uris) ? meta.redirect_uris : [];
  const redirectUris = rawUris.filter(u => validRedirectUri(u));
  if (rawUris.length && !redirectUris.length) {
    return sendJson(res, 400, {
      error: 'invalid_redirect_uri',
      error_description: 'redirect_uris must be https (or http loopback)'
    });
  }
  const authMethod = ['none', 'client_secret_post', 'client_secret_basic'].includes(meta.token_endpoint_auth_method)
    ? meta.token_endpoint_auth_method
    : 'client_secret_post';
  const clientId = 'mcp_' + crypto.randomBytes(16).toString('hex');
  const clientSecret = authMethod === 'none' ? '' : crypto.randomBytes(32).toString('hex');
  oauthClients.set(clientId, {
    secretHash: clientSecret ? sha256hex(clientSecret) : '',
    redirect_uris: redirectUris,
    authMethod,
    createdAt: Date.now()
  });
  pruneOAuthClients();
  saveOAuth();
  const out = {
    client_id: clientId,
    client_id_issued_at: Math.floor(Date.now() / 1000),
    client_secret_expires_at: 0,
    redirect_uris: redirectUris,
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: authMethod,
    scope: 'mcp'
  };
  if (clientSecret) out.client_secret = clientSecret;
  return sendJson(res, 201, out);
}

function handleOAuthAuthorize(req, res, url, base) {
  const redirectUri = url.searchParams.get('redirect_uri');
  const state = url.searchParams.get('state') || '';
  const clientId = url.searchParams.get('client_id') || '';
  const client = oauthClients.get(clientId);
  if (redirectUri) {
    if (!client) return sendJson(res, 400, { error: 'invalid_client', error_description: 'Unknown client_id — register first' });
    if (url.searchParams.get('response_type') !== 'code') return sendJson(res, 400, { error: 'unsupported_response_type' });
    const challenge = url.searchParams.get('code_challenge') || '';
    if (!challenge && client.authMethod === 'none') {
      return sendJson(res, 400, { error: 'invalid_request', error_description: 'code_challenge (PKCE) is required for public clients' });
    }
    const uriOk = client.redirect_uris.length ? client.redirect_uris.includes(redirectUri) : validRedirectUri(redirectUri);
    if (!uriOk) return sendJson(res, 400, { error: 'invalid_redirect_uri' });
    const code = crypto.randomBytes(32).toString('hex');
    oauthCodes.set(code, {
      exp: Date.now() + 600000,
      challenge,
      method: url.searchParams.get('code_challenge_method') || 'S256',
      clientId,
      redirectUri
    });
    if (oauthCodes.size > 100) {
      for (const [k, v] of oauthCodes) { if (v.exp < Date.now()) oauthCodes.delete(k); }
    }
    const target = new URL(redirectUri);
    target.searchParams.set('code', code);
    if (state) target.searchParams.set('state', state);
    target.searchParams.set('iss', base);
    res.writeHead(302, { Location: target.toString() });
    return res.end();
  }
  return sendJson(res, 200, { status: 'authorized' });
}

async function handleOAuthToken(req, res, masterToken) {
  const raw = await readBody(req, 65536);
  const form = new URLSearchParams(raw);
  let secret = form.get('client_secret') || '';
  let clientId = form.get('client_id') || '';
  const basic = req.headers.authorization || '';
  if (basic.startsWith('Basic ')) {
    try {
      const [id, ...rest] = Buffer.from(basic.slice(6), 'base64').toString().split(':');
      if (!clientId) clientId = id;
      if (!secret) secret = rest.join(':');
    } catch {}
  }
  const grantType = form.get('grant_type') || 'authorization_code';
  const mintTokens = (cid, keepRefresh) => {
    const access = 'emcp_at_' + crypto.randomBytes(32).toString('hex');
    oauthTokens.set(sha256hex(access), { type: 'access', clientId: cid, exp: Date.now() + 86400000, createdAt: Date.now() });
    let refresh = keepRefresh;
    if (!refresh) {
      refresh = 'emcp_rt_' + crypto.randomBytes(32).toString('hex');
      oauthTokens.set(sha256hex(refresh), { type: 'refresh', clientId: cid, exp: 0, createdAt: Date.now() });
    }
    saveOAuth();
    return { access_token: access, token_type: 'Bearer', expires_in: 86400, refresh_token: refresh, scope: 'mcp' };
  };

  if (grantType === 'refresh_token') {
    const rt = form.get('refresh_token') || '';
    if (rt && safeEqual(rt, masterToken)) return sendJson(res, 200, mintTokens(clientId || 'legacy', masterToken));
    const rec = oauthTokens.get(sha256hex(rt));
    if (!rec || rec.type !== 'refresh') {
      return sendJson(res, 401, { error: 'invalid_grant', error_description: 'Unknown refresh token' });
    }
    const client = oauthClients.get(rec.clientId);
    if (client && client.authMethod !== 'none' && !safeEqual(sha256hex(secret), client.secretHash)) {
      return sendJson(res, 401, { error: 'invalid_client', error_description: 'Client secret mismatch' });
    }
    return sendJson(res, 200, mintTokens(rec.clientId, rt));
  }

  const code = form.get('code') || '';
  const rec = oauthCodes.get(code);
  if (code) oauthCodes.delete(code); // single-use
  if (!rec || rec.exp < Date.now()) {
    return sendJson(res, 401, { error: 'invalid_grant', error_description: 'Unknown or expired code' });
  }
  if (clientId && rec.clientId !== clientId) {
    return sendJson(res, 401, { error: 'invalid_grant', error_description: 'Code was issued to another client' });
  }
  const redirectUri = form.get('redirect_uri') || '';
  if (redirectUri && rec.redirectUri && redirectUri !== rec.redirectUri) {
    return sendJson(res, 401, { error: 'invalid_grant', error_description: 'redirect_uri mismatch' });
  }
  let pkceOk = !rec.challenge;
  if (rec.challenge) {
    const verifier = form.get('code_verifier') || '';
    pkceOk = !!verifier && safeEqual(rec.method === 'plain' ? verifier : crypto.createHash('sha256').update(verifier).digest('base64url'), rec.challenge);
  }
  const client = oauthClients.get(rec.clientId);
  let secretOk = !client || client.authMethod === 'none';
  if (client && client.authMethod !== 'none') secretOk = safeEqual(sha256hex(secret), client.secretHash);
  if (!pkceOk || !secretOk) {
    return sendJson(res, 401, { error: 'invalid_client', error_description: 'PKCE verifier or client secret mismatch' });
  }
  return sendJson(res, 200, mintTokens(rec.clientId, ''));
}

module.exports = {
  oauthClients,
  oauthTokens,
  oauthCodes,
  saveOAuth,
  pruneOAuthClients,
  registerRateOk,
  validRedirectUri,
  handleOAuthConfig,
  handleOAuthProtectedResource,
  handleOAuthRegister,
  handleOAuthAuthorize,
  handleOAuthToken
};
