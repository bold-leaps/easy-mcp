'use strict';

const { sendJson, readBody } = require('./http-helpers');

function tokenOf(req) {
  const value = req.headers.authorization || '';
  return value.startsWith('Bearer ') ? value.slice(7).trim() : '';
}

function statusFor(error) {
  const message = String(error?.message || 'native telemetry request failed');
  if (/scope|client family|project|instance_id|session_id|epoch|event type/.test(message)) return 403;
  if (/credential|revoked|heartbeat expired|pairing is invalid/.test(message)) return 401;
  if (/capacity/.test(message)) return 429;
  return 400;
}

async function handleNativeTelemetry(req, res, { store, projectRoot, loopback, adminAuthorized }) {
  const path = new URL(req.url, 'http://127.0.0.1').pathname;
  const admin = path.startsWith('/api/native-telemetry/');
  const client = path.startsWith('/native-telemetry/v1/');
  if (!admin && !client) return false;
  if (!loopback) return sendJson(res, 404, { error: 'native telemetry is loopback-only' });
  if (admin && !adminAuthorized) return sendJson(res, 401, { error: 'Unauthorized' });
  try {
    const body = JSON.parse(await readBody(req, 32 * 1024) || '{}');
    if (admin && req.method === 'POST' && path === '/api/native-telemetry/pairing') {
      if (body.project_root && body.project_root !== projectRoot) throw new Error('pairing project must be the active project');
      return sendJson(res, 200, { success: true, ...store.createPairing({ projectRoot, clientFamily: body.client_family, scopes: { telemetry: true } }) });
    }
    if (admin && req.method === 'POST' && path === '/api/native-telemetry/revoke') {
      return sendJson(res, 200, { success: true, ...store.revoke(body.token) });
    }
    if (!client) return sendJson(res, 404, { error: 'Not found' });
    if (req.method === 'POST' && path === '/native-telemetry/v1/register') {
      if (body.project_root !== projectRoot) throw new Error('registration scope does not match project');
      return sendJson(res, 200, store.register({ pairingCode: body.pairing_code, projectRoot, clientFamily: body.client_family, clientVersion: body.client_version }));
    }
    const token = tokenOf(req);
    if (!token) return sendJson(res, 401, { error: 'native telemetry credential required' });
    if (req.method === 'POST' && path === '/native-telemetry/v1/events') return sendJson(res, 200, store.append(token, body));
    if (req.method === 'POST' && path === '/native-telemetry/v1/heartbeat') return sendJson(res, 200, store.heartbeat(token, body.sequence));
    if (req.method === 'POST' && path === '/native-telemetry/v1/reconnect') return sendJson(res, 200, store.reconnect(token, body.session_id));
    if (req.method === 'GET' && path === '/native-telemetry/v1/replay') return sendJson(res, 200, store.replay(token, new URL(req.url, 'http://127.0.0.1').searchParams.get('cursor') || '0'));
    if (req.method === 'GET' && path === '/native-telemetry/v1/snapshot') return sendJson(res, 200, store.snapshot(token));
    return sendJson(res, 404, { error: 'Not found' });
  } catch (error) {
    return sendJson(res, statusFor(error), { error: String(error.message || 'native telemetry request failed') });
  }
}

module.exports = { handleNativeTelemetry };
