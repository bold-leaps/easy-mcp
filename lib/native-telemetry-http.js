'use strict';

const { sendJson, readBody } = require('./http-helpers');
const { canonicalProjectRoot } = require('./native-telemetry');

function tokenOf(req) {
  const value = req.headers.authorization || '';
  return value.startsWith('Bearer ') ? value.slice(7).trim() : '';
}

function reply(res, status, body) {
  res.setHeader('Cache-Control', 'no-store');
  sendJson(res, status, body);
  return true;
}

function statusFor(error) {
  const message = String(error?.message || 'native telemetry request failed');
  if (/scope|client family|project|instance_id|session_id|epoch|event type|binding|generation/.test(message)) return 403;
  if (/credential|revoked|heartbeat expired|pairing is invalid|pairing is revoked/.test(message)) return 401;
  if (/capacity/.test(message)) return 429;
  return 400;
}

async function handleNativeTelemetry(req, res, { store, projectRoot, workspaceGeneration, loopback, localTransport = loopback, enabled = true, adminAuthorized, bindingForAgent, beforeSideEffect }) {
  const path = new URL(req.url, 'http://127.0.0.1').pathname;
  const admin = path.startsWith('/api/native-telemetry/');
  const client = path.startsWith('/native-telemetry/v1/');
  if (!admin && !client) return false;
  if ((typeof enabled === 'function' ? enabled() : enabled) !== true) return reply(res, 404, { error: 'native telemetry is disabled' });
  if (!localTransport) return reply(res, 404, { error: 'native telemetry is loopback-only' });
  try {
    const body = JSON.parse(await readBody(req, 32 * 1024) || '{}');
    if (typeof beforeSideEffect === 'function') await beforeSideEffect({ path, body });
    const activeProjectRoot = typeof projectRoot === 'function' ? projectRoot() : projectRoot;
    const activeGeneration = typeof workspaceGeneration === 'function' ? workspaceGeneration() : workspaceGeneration ?? null;
    if ((typeof enabled === 'function' ? enabled() : enabled) !== true) return reply(res, 404, { error: 'native telemetry is disabled' });
    const adminAllowed = typeof adminAuthorized === 'function' ? adminAuthorized() : adminAuthorized;
    if (admin && !adminAllowed) return reply(res, 401, { error: 'Unauthorized' });
    if (admin && req.method === 'POST' && path === '/api/native-telemetry/pairing') {
      if (body.project_root && canonicalProjectRoot(body.project_root) !== canonicalProjectRoot(activeProjectRoot)) throw new Error('pairing project must be the active project');
      const bindingTarget = body.agent_id ? await bindingForAgent?.(body.agent_id) : null;
      if ((typeof projectRoot === 'function' ? projectRoot() : projectRoot) !== activeProjectRoot ||
          (typeof workspaceGeneration === 'function' ? workspaceGeneration() : workspaceGeneration ?? null) !== activeGeneration ||
          (typeof enabled === 'function' ? enabled() : enabled) !== true ||
          (typeof adminAuthorized === 'function' ? adminAuthorized() : adminAuthorized) !== true) throw new Error('telemetry authorization changed');
      if (body.agent_id && !bindingTarget) throw new Error('verified agent binding is unavailable');
      return reply(res, 200, { success: true, ...store.createPairing({ projectRoot: activeProjectRoot, workspaceGeneration: activeGeneration, clientFamily: body.client_family, scopes: { agent_id: body.agent_id, binding_target: bindingTarget } }) });
    }
    if (admin && req.method === 'POST' && path === '/api/native-telemetry/revoke-pairing') {
      return reply(res, 200, { success: true, ...store.revokePairing({ pairingCode: body.pairing_code, pairingId: body.pairing_id, projectRoot: activeProjectRoot }) });
    }
    if (admin && req.method === 'POST' && path === '/api/native-telemetry/revoke') {
      return reply(res, 200, { success: true, ...store.revoke(body.token) });
    }
    if (!client) return reply(res, 404, { error: 'Not found' });
    if (req.method === 'POST' && path === '/native-telemetry/v1/register') {
      if (canonicalProjectRoot(body.project_root) !== canonicalProjectRoot(activeProjectRoot)) throw new Error('registration scope does not match project');
      const currentBinding = body.agent_id ? await bindingForAgent?.(body.agent_id) : null;
      if ((typeof projectRoot === 'function' ? projectRoot() : projectRoot) !== activeProjectRoot ||
          (typeof workspaceGeneration === 'function' ? workspaceGeneration() : workspaceGeneration ?? null) !== activeGeneration ||
          (typeof enabled === 'function' ? enabled() : enabled) !== true) throw new Error('telemetry authorization changed');
      return reply(res, 200, store.register({ pairingCode: body.pairing_code, projectRoot: activeProjectRoot, workspaceGeneration: activeGeneration, clientFamily: body.client_family, clientVersion: body.client_version, agentId: body.agent_id, clientSessionId: body.client_session_id, bindingTarget: currentBinding }));
    }
    const token = tokenOf(req);
    if (!token) return reply(res, 401, { error: 'native telemetry credential required' });
    store.assertProject(token, activeProjectRoot, activeGeneration);
    await store.assertLiveBindingAsync(token, bindingForAgent);
    store.assertProject(token, typeof projectRoot === 'function' ? projectRoot() : projectRoot, typeof workspaceGeneration === 'function' ? workspaceGeneration() : workspaceGeneration ?? null);
    if ((typeof enabled === 'function' ? enabled() : enabled) !== true) return reply(res, 404, { error: 'native telemetry is disabled' });
    if (req.method === 'POST' && path === '/native-telemetry/v1/events') return reply(res, 200, store.append(token, body));
    if (req.method === 'POST' && path === '/native-telemetry/v1/heartbeat') return reply(res, 200, store.heartbeat(token, body.sequence));
    if (req.method === 'POST' && path === '/native-telemetry/v1/reconnect') return reply(res, 200, store.reconnect(token, body.previous_session_id, body.session_id));
    if (req.method === 'GET' && path === '/native-telemetry/v1/replay') return reply(res, 200, store.replay(token, new URL(req.url, 'http://127.0.0.1').searchParams.get('cursor') || '0'));
    if (req.method === 'GET' && path === '/native-telemetry/v1/snapshot') return reply(res, 200, store.snapshot(token));
    return reply(res, 404, { error: 'Not found' });
  } catch (error) {
    return reply(res, statusFor(error), { error: String(error.message || 'native telemetry request failed') });
  }
}

module.exports = { handleNativeTelemetry };
