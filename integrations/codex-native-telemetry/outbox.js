'use strict';

const fs = require('fs');
const path = require('path');
const http = require('http');

const MAX_OUTBOX = 32;
const MAX_EVENT_BYTES = 4096;
const TIMEOUT_MS = 250;

function privateDir(dir) { fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); try { fs.chmodSync(dir, 0o700); } catch {} }
function readState(dir) {
  privateDir(dir);
  const file = path.join(dir, 'outbox.json');
  try { const state = JSON.parse(fs.readFileSync(file, 'utf8')); if (!state || typeof state !== 'object' || !Array.isArray(state.pending) || typeof state.sequence !== 'object') throw new Error('invalid outbox'); return { file, state }; } catch { return { file, state: { sequence: {}, pending: [] } }; }
}
function writeState(file, state) { const temp = file + '.tmp-' + process.pid; fs.writeFileSync(temp, JSON.stringify(state), { mode: 0o600 }); fs.renameSync(temp, file); try { fs.chmodSync(file, 0o600); } catch {} }
function targetFromEnv(env = process.env) {
  const target = env.EASY_MCP_NATIVE_TELEMETRY_URL;
  if (!target) return null;
  if (target.startsWith('unix://')) { const socketPath = target.slice('unix://'.length); if (!socketPath.startsWith('/')) throw new Error('Unix telemetry socket must be absolute'); return { kind: 'unix', socketPath }; }
  const url = new URL(target);
  if (url.protocol !== 'http:') throw new Error('telemetry transport must be loopback HTTP or Unix socket');
  if (!['127.0.0.1', 'localhost', '::1'].includes(url.hostname)) throw new Error('telemetry HTTP target must be loopback');
  return { kind: 'http', url };
}
function send(target, body, token, done) {
  const headers = { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body), authorization: 'Bearer ' + token };
  const request = target.kind === 'unix' ? http.request({ socketPath: target.socketPath, path: '/', method: 'POST', headers }) : http.request({ hostname: target.url.hostname, port: target.url.port || 80, path: target.url.pathname || '/', method: 'POST', headers });
  let settled = false;
  const finish = ok => { if (!settled) { settled = true; request.destroy(); done(ok); } };
  request.on('response', response => { response.resume(); response.on('end', () => finish(response.statusCode >= 200 && response.statusCode < 300)); });
  request.on('error', () => finish(false)); request.setTimeout(TIMEOUT_MS, () => finish(false)); request.end(body);
}
function emitTelemetry(event, { env = process.env, dataDir = env.PLUGIN_DATA } = {}, done = () => {}) {
  if (!dataDir || !env.EASY_MCP_NATIVE_TELEMETRY_TOKEN || !env.EASY_MCP_NATIVE_INSTANCE_ID || !env.EASY_MCP_NATIVE_EPOCH) return done({ sent: false, opted_in: false });
  let target; try { target = targetFromEnv(env); } catch { return done({ sent: false, rejected_target: true }); }
  if (!target) return done({ sent: false, opted_in: false });
  const { file, state } = readState(dataDir); const key = event.session_id; const sequence = (Number.isInteger(state.sequence[key]) ? state.sequence[key] : 0) + 1; state.sequence[key] = sequence;
  const payload = { protocol_version: 'native-telemetry-v1', instance_id: env.EASY_MCP_NATIVE_INSTANCE_ID, session_id: event.session_id, epoch: Number(env.EASY_MCP_NATIVE_EPOCH), event_type: event.event_type, sequence, idempotency_key: event.idempotency_key, fields: event.fields };
  if (env.EASY_MCP_NATIVE_AGENT_ID) payload.agent_id = env.EASY_MCP_NATIVE_AGENT_ID;
  const body = JSON.stringify(payload); if (Buffer.byteLength(body) > MAX_EVENT_BYTES) return done({ sent: false, rejected_size: true });
  state.pending.push({ payload, body }); state.pending = state.pending.slice(-MAX_OUTBOX);
  const item = state.pending[0]; send(target, item.body, env.EASY_MCP_NATIVE_TELEMETRY_TOKEN, ok => { if (ok) state.pending.shift(); writeState(file, state); done({ sent: ok, pending: state.pending.length }); });
}
module.exports = { MAX_OUTBOX, MAX_EVENT_BYTES, targetFromEnv, emitTelemetry };
