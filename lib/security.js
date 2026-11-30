'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

function sha256hex(s) {
  return crypto.createHash('sha256').update(String(s)).digest('hex');
}

function safeEqual(a, b) {
  const ba = Buffer.from(String(a || ''));
  const bb = Buffer.from(String(b || ''));
  return ba.length === bb.length && ba.length > 0 && crypto.timingSafeEqual(ba, bb);
}

function realpathOrAncestor(abs) {
  let cur = abs;
  for (;;) {
    try { return fs.realpathSync(cur); } catch {}
    const parent = path.dirname(cur);
    if (parent === cur) return cur;
    cur = parent;
  }
}

function resolveInProject(p, projectRoot, skipJail) {
  const abs = path.resolve(projectRoot, String(p || '.'));
  if (skipJail) return abs; // --dangerously-skip-jail: any path on the machine
  const root = realpathOrAncestor(projectRoot);
  const rel = path.relative(root, abs);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Path escapes project folder: ${p}`);
  }
  // Symlink escape: the real location must also stay inside the project.
  const real = realpathOrAncestor(abs);
  const realRel = path.relative(root, real);
  if (realRel.startsWith('..') || path.isAbsolute(realRel)) {
    throw new Error(`Path escapes project folder: ${p}`);
  }
  return abs;
}

// When the shell is disabled, writes into .git internals could smuggle command
// execution back in through git itself (config keys, hooks). Block those.
function assertNotGitInternal(abs, projectRoot, disableShell) {
  if (!disableShell) return;
  const rel = path.relative(realpathOrAncestor(projectRoot), realpathOrAncestor(abs)).split(path.sep).join('/');
  if (rel === '.gitmodules' || rel === '.git/config' || rel.startsWith('.git/hooks/')) {
    throw new Error('Writing git internals is blocked while the shell is disabled');
  }
}

function relOf(abs, projectRoot) {
  const r = path.relative(projectRoot, abs);
  if (r.startsWith('..') || path.isAbsolute(r)) return abs.split(path.sep).join('/');
  return r === '' ? '.' : r.split(path.sep).join('/');
}

// fetch_url runs on this machine, so it must never reach private addresses
// (loopback, LAN, link-local) — the model only ever needs public docs.
function isPrivateHost(hostname) {
  const h = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (h === 'localhost' || h.endsWith('.localhost') || h === '::1' || h === '::' || h === '0.0.0.0') return true;
  if (h.includes(':')) {
    if (h.startsWith('::ffff:')) return isPrivateHost(h.slice(7));
    return h.startsWith('fe8') || h.startsWith('fe9') || h.startsWith('fea') || h.startsWith('feb') || h.startsWith('fc') || h.startsWith('fd');
  }
  const m = h.match(/^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
  if (!m) return false;
  const [a, b] = [Number(m[1]), Number(m[2])];
  return a === 127 || a === 10 || a === 0 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 169 && b === 254);
}

const PUBLIC_PATHS = new Set([
  '/.well-known/oauth-authorization-server',
  '/.well-known/openid-configuration',
  '/.well-known/oauth-protected-resource',
  '/oauth/register',
  '/oauth/authorize',
  '/oauth/token'
]);

function isPublicPath(p) {
  return PUBLIC_PATHS.has(p) || p.startsWith('/.well-known/oauth-protected-resource/');
}

function bearerOf(req, url) {
  const header = req.headers.authorization || '';
  return header.startsWith('Bearer ') ? header.slice(7)
    : (req.headers['x-easy-mcp-token'] || url.searchParams.get('token') || req._pathToken || '');
}

function authorized(req, url, masterToken, sseSessionTokens, oauthTokens) {
  if (!masterToken) return false; // fail closed
  const given = bearerOf(req, url);
  if (!given) return false;
  if (safeEqual(given, masterToken)) return true;
  const sid = url.searchParams.get('sessionId');
  if (sid && sseSessionTokens.has(sid) && safeEqual(given, sseSessionTokens.get(sid))) return true;
  const rec = oauthTokens.get(sha256hex(given));
  return !!(rec && rec.type === 'access' && (!rec.exp || rec.exp > Date.now()));
}

// Dashboard control plane: loopback Host + no tunnel/proxy headers. (Both
// cloudflared and Tailscale Funnel proxy from 127.0.0.1, so the socket IP
// alone cannot tell local from remote — Host + proxy headers can.)
function isLoopbackHost(host, port) {
  const h = String(host || '').toLowerCase();
  return h === `127.0.0.1:${port}` || h === `localhost:${port}` || h === `[::1]:${port}` || h === '127.0.0.1' || h === 'localhost' || h === '[::1]';
}

function hasTunnelHeaders(req) {
  const h = req.headers;
  return !!(h['cf-connecting-ip'] || h['cf-ray'] || h['x-forwarded-for'] || h['x-forwarded-host'] || h['forwarded'] || h['tailscale-user-login']);
}

function isLocalAdminRequest(req, port) {
  return isLoopbackHost(req.headers.host, port) && !hasTunnelHeaders(req);
}

function hostAllowed(req, port, publicUrl) {
  if (isLoopbackHost(req.headers.host, port)) return true;
  if (publicUrl) {
    try { return String(req.headers.host || '').toLowerCase() === new URL(publicUrl).host.toLowerCase(); } catch {}
  }
  return false;
}

module.exports = {
  sha256hex,
  safeEqual,
  realpathOrAncestor,
  resolveInProject,
  assertNotGitInternal,
  relOf,
  isPrivateHost,
  isPublicPath,
  bearerOf,
  authorized,
  isLoopbackHost,
  hasTunnelHeaders,
  isLocalAdminRequest,
  hostAllowed
};
