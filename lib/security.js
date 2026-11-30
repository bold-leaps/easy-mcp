'use strict';

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const net = require('net');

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

function pathComponents(abs) {
  const resolved = path.resolve(abs);
  const parsed = path.parse(resolved);
  const rest = resolved.slice(parsed.root.length).split(/[\\/]+/).filter(Boolean);
  return [parsed.root, ...rest];
}

function samePathComponent(a, b) {
  return process.platform === 'win32' ? String(a).toLowerCase() === String(b).toLowerCase() : a === b;
}

function hasMetadataComponent(abs) {
  return pathComponents(abs).some(component => samePathComponent(component, '.git'));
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
  const target = path.resolve(abs);
  const real = realpathOrAncestor(target);
  const root = realpathOrAncestor(projectRoot);
  // Protect metadata by its actual path components, not by repository
  // membership. A normal file inside a nested repository is project data.
  // Check both the lexical path and the resolved existing ancestor so symlink
  // aliases and writes below missing descendants cannot bypass this boundary.
  const rel = path.relative(root, target).split(path.sep).join('/');
  if (hasMetadataComponent(target) || hasMetadataComponent(real) || rel === '.gitmodules') {
    throw new Error('Writing git internals is blocked (Git metadata protection)');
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
  if (h === 'localhost' || h.endsWith('.localhost')) return true;
  const family = net.isIP(h);
  if (family === 4) {
    const octets = h.split('.').map(Number);
    if (octets.some(n => n < 0 || n > 255)) return true;
    const [a, b] = octets;
    return a === 0 || a === 10 || a === 127 || (a === 100 && b >= 64 && b <= 127) || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && (b === 0 || b === 168)) || (a === 198 && (b === 18 || b === 19 || b === 51)) || (a === 203 && b === 0) || a >= 224;
  }
  if (family === 6) {
    if (h.startsWith('::ffff:')) return isPrivateHost(h.slice(7));
    const parts = h.split('::');
    let nums = [];
    if (parts.length === 1) nums = parts[0].split(':').map(x => parseInt(x || '0', 16));
    else {
      const left = parts[0] ? parts[0].split(':').map(x => parseInt(x, 16)) : [];
      const right = parts[1] ? parts[1].split(':').map(x => parseInt(x, 16)) : [];
      nums = [...left, ...Array(8 - left.length - right.length).fill(0), ...right];
    }
    const first = nums[0] || 0;
    const second = nums[1] || 0;
    return nums.every(n => Number.isFinite(n)) && (nums.every(n => n === 0) || (first === 0 && nums[7] === 1) || (first & 0xfe00) === 0xfc00 || (first === 0xfe80) || first >= 0xff00 || (first === 0x2001 && second === 0x0db8) || (first === 0 && nums.slice(0, 6).every(n => n === 0)));
  }
  return false;
}

const PUBLIC_PATHS = new Set([
  '/.well-known/oauth-authorization-server',
  '/.well-known/openid-configuration',
  '/.well-known/oauth-protected-resource',
  '/oauth/register',
  '/oauth/authorize',
  '/oauth/token',
  '/agent/register'
  ,'/browser/completions'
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
