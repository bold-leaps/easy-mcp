'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');

const MAX_OUTBOX = 32;
const MAX_EVENT_BYTES = 4096;
const TIMEOUT_MS = 250;
const LOCK_STALE_MS = 5000;
const LOCK_WAIT_MS = 25;

function privateDir(dir) { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); try { fs.chmodSync(dir, 0o700); } catch {} }
function readState(dir) {
  privateDir(dir);
  const file = path.join(dir, 'outbox.json');
  try { const state = JSON.parse(fs.readFileSync(file, 'utf8')); if (!state || typeof state !== 'object' || !Array.isArray(state.pending) || typeof state.sequence !== 'object') throw new Error('invalid outbox'); return { file, state }; } catch { return { file, state: { sequence: {}, pending: [] } }; }
}
function writeState(file, state) { const temp = file + '.tmp-' + process.pid; fs.writeFileSync(temp, JSON.stringify(state), { mode: 0o600 }); fs.renameSync(temp, file); try { fs.chmodSync(file, 0o600); } catch {} }
function withLock(dir, work, done, started = Date.now()) {
  const lock = path.join(dir, 'outbox.lock');
  try { fs.mkdirSync(lock, { mode: 0o700 }); fs.writeFileSync(path.join(lock, 'owner'), String(process.pid), { mode: 0o600 }); }
  catch {
    try { if (Date.now() - fs.statSync(lock).mtimeMs > LOCK_STALE_MS) { fs.unlinkSync(path.join(lock, 'owner')); fs.rmdirSync(lock); } } catch {}
    if (Date.now() - started > LOCK_STALE_MS * 2) return done({ sent: false, lock_timeout: true });
    return setTimeout(() => withLock(dir, work, done, started), LOCK_WAIT_MS);
  }
  let released = false;
  const release = () => { if (released) return; released = true; try { fs.unlinkSync(path.join(lock, 'owner')); } catch {} try { fs.rmdirSync(lock); } catch {} };
  work(result => { release(); done(result); });
}
function targetFromEnv(env = process.env) {
  const target = env.EASY_MCP_NATIVE_TELEMETRY_URL;
  if (!target) return null;
  if (target.startsWith('unix://')) { const socketPath = target.slice('unix://'.length); if (!socketPath.startsWith('/')) throw new Error('Unix telemetry socket must be absolute'); return { kind: 'unix', socketPath }; }
  const url = new URL(target);
  if (url.protocol !== 'http:') throw new Error('telemetry transport must be loopback HTTP or Unix socket');
  if (!['127.0.0.1', 'localhost', '::1'].includes(url.hostname)) throw new Error('telemetry HTTP target must be loopback');
  return { kind: 'http', url };
}
function send(target, body, token, done, route = null) {
  const headers = { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), authorization: 'Bearer ' + token };
  const request = target.kind === 'unix' ? http.request({ socketPath: target.socketPath, path: route || '/', method: 'POST', headers }) : http.request({ hostname: target.url.hostname, port: target.url.port || 80, path: route || target.url.pathname || '/', method: 'POST', headers });
  let settled = false;
  const finish = (ok, text = '') => { if (!settled) { settled = true; request.destroy(); done(ok, text); } };
  let responseBody = ''; request.on('response', response => { response.on('data', chunk => { responseBody += chunk; }); response.on('end', () => finish(response.statusCode >= 200 && response.statusCode < 300, responseBody)); });
  request.on('error', () => finish(false)); request.setTimeout(TIMEOUT_MS, () => finish(false)); request.end(body);
}
function postJson(target, route, body, token, done) { send(target, JSON.stringify(body), token || '', (ok, text) => { let parsed = null; try { parsed = JSON.parse(text || '{}'); } catch {} done(ok ? parsed : { error: parsed?.error || 'request rejected' }); }, route); }
function emitTelemetryOnce(event, { env = process.env, dataDir = env.PLUGIN_DATA } = {}, done = () => {}) {
  if (!dataDir || (!env.EASY_MCP_NATIVE_PAIRING_CODE && !env.EASY_MCP_NATIVE_TELEMETRY_TOKEN)) return done({ sent: false, opted_in: false });
  let target; try { target = targetFromEnv(env); } catch { return done({ sent: false, rejected_target: true }); }
  if (!target) return done({ sent: false, opted_in: false });
  const { file, state } = readState(dataDir);
  const registration = state.registration || (env.EASY_MCP_NATIVE_TELEMETRY_TOKEN ? { token: env.EASY_MCP_NATIVE_TELEMETRY_TOKEN, instance_id: env.EASY_MCP_NATIVE_INSTANCE_ID, epoch: Number(env.EASY_MCP_NATIVE_EPOCH), session_id: env.EASY_MCP_NATIVE_SESSION_ID || event.session_id } : null);
  const continueWith = (active, finish) => {
    const sequenceKey = [active.instance_id, event.session_id, active.epoch].join(':');
    const sequence = (Number.isInteger(state.sequence[sequenceKey]) ? state.sequence[sequenceKey] : 0) + 1;
    state.sequence[sequenceKey] = sequence;
    const payload = { protocol_version: 'native-telemetry-v1', instance_id: active.instance_id, session_id: event.session_id, epoch: Number(active.epoch), event_type: event.event_type, sequence, idempotency_key: event.idempotency_key, fields: event.fields };
    if (env.EASY_MCP_NATIVE_AGENT_ID) payload.agent_id = env.EASY_MCP_NATIVE_AGENT_ID;
    const body = JSON.stringify(payload); if (Buffer.byteLength(body) > MAX_EVENT_BYTES) return finish({ sent: false, rejected_size: true });
    state.pending.push({ payload, body }); state.pending = state.pending.slice(-MAX_OUTBOX);
    const flush = () => {
      if (!state.pending.length) { writeState(file, state); return finish({ sent: true, pending: 0 }); }
      send(target, state.pending[0].body, active.token, (ok) => {
        if (!ok) { writeState(file, state); return finish({ sent: false, receipt_unknown: true, pending: state.pending.length }); }
        state.pending.shift(); flush();
      }, '/native-telemetry/v1/events');
    };
    flush();
  };
  const ensure = cb => {
    if (!registration) return postJson(target, '/native-telemetry/v1/register', { pairing_code: env.EASY_MCP_NATIVE_PAIRING_CODE, project_root: env.EASY_MCP_NATIVE_PROJECT_ROOT, client_family: 'codex', client_version: env.EASY_MCP_NATIVE_CLIENT_VERSION || 'unknown', client_session_id: event.session_id, agent_id: env.EASY_MCP_NATIVE_AGENT_ID }, '', result => {
      if (!result?.token || !result.instance_id || !Number.isInteger(result.epoch) || result.session_id !== event.session_id) { state.registration_error = result?.error || 'registration failed'; writeState(file, state); return cb(null); }
      state.registration = { token: result.token, instance_id: result.instance_id, epoch: result.epoch, session_id: result.session_id }; writeState(file, state); cb(state.registration);
    });
    if (registration.session_id !== event.session_id) return postJson(target, '/native-telemetry/v1/reconnect', { previous_session_id: registration.session_id, session_id: event.session_id }, registration.token, receipt => {
      if (!receipt?.session_id || receipt.session_id !== event.session_id || !Number.isInteger(receipt.epoch) || receipt.instance_id !== registration.instance_id) return cb(null);
      state.pending = []; state.sequence = { [event.session_id]: 0 };
      registration.session_id = receipt.session_id; registration.epoch = receipt.epoch; state.registration = registration; writeState(file, state); cb(registration);
    });
    cb(registration);
  };
  ensure(active => { if (!active) return done({ sent: false, registration_failed: true }); continueWith(active, done); });
}
let emissionChain = Promise.resolve();
function emitTelemetry(event, options = {}, done = () => {}) {
  const dataDir = options.dataDir || options.env?.PLUGIN_DATA || process.env.PLUGIN_DATA;
  emissionChain = emissionChain.then(() => new Promise(resolve => {
    if (!dataDir) return emitTelemetryOnce(event, options, result => { done(result); resolve(); });
    withLock(dataDir, finish => emitTelemetryOnce(event, options, result => finish(result)), result => { done(result); resolve(); });
  }));
  return emissionChain;
}
module.exports = { MAX_OUTBOX, MAX_EVENT_BYTES, targetFromEnv, emitTelemetry };
