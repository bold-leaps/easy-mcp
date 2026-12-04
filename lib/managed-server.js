'use strict';

// The launcher, not a remote MCP caller, owns the executable, arguments,
// environment, port and child lifecycle. Only an authenticated private IPC
// handoff followed by the reserved exit code permits one replacement.
const crypto = require('node:crypto');
const { spawn } = require('node:child_process');
const path = require('node:path');
const fs = require('node:fs');

const RESTART_EXIT = 75;
const GENERATION_ENV = 'EASY_MCP_MANAGED_GENERATION';
const HANDOFF_ENV = 'EASY_MCP_MANAGED_HANDOFF';
const ID = /^[A-Za-z0-9][A-Za-z0-9._-]{7,127}$/;
const uuid = value => typeof value === 'string' && /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/.test(value);
const exactKeys = (value, names) => Boolean(value && typeof value === 'object' && !Array.isArray(value) && Object.keys(value).sort().join(',') === [...names].sort().join(','));
const SETTINGS = ['readOnly', 'disableShell', 'skipJail', 'gitCommitEnabled',
  'agentTaskReportingEnabled', 'supervisorPilotEnabled', 'supervisorRuntimeEnabled',
  'nativeTelemetryEnabled', 'browserCompletionFeedEnabled', 'browserWorkerBridgeEnabled',
  'showToolArgumentPreviews', 'allowUnknownReadiness', 'rememberedEnablementSessionOptIn'];

function workspaceProof(projectRoot) {
  const resolved = fs.realpathSync(projectRoot);
  const stat = fs.statSync(resolved, { bigint: true });
  if (!stat.isDirectory()) throw new Error('restart_workspace_unavailable');
  return { resolved, device: String(stat.dev), inode: String(stat.ino) };
}

function validHandoff(value) {
  if (!exactKeys(value, ['projectRoot', 'workspace', 'settings', 'disabledTools', 'tunnel', 'request_id', 'previous_generation', 'previous_pid'])) return false;
  const { projectRoot, workspace, settings, disabledTools, tunnel, request_id, previous_generation, previous_pid } = value;
  if (typeof request_id !== 'string' || !ID.test(request_id) || !uuid(previous_generation) || !Number.isSafeInteger(previous_pid) || previous_pid < 1 ||
      typeof projectRoot !== 'string' || !path.isAbsolute(projectRoot) || projectRoot.length > 4096 ||
      !exactKeys(workspace, ['resolved', 'device', 'inode']) || typeof workspace.resolved !== 'string' || !path.isAbsolute(workspace.resolved) || workspace.resolved.length > 4096 ||
      typeof workspace.device !== 'string' || !/^\d+$/.test(workspace.device) ||
      typeof workspace.inode !== 'string' || !/^\d+$/.test(workspace.inode) ||
      !settings || Object.keys(settings).length !== SETTINGS.length || !SETTINGS.every(key => typeof settings[key] === 'boolean') ||
      !Array.isArray(disabledTools) || disabledTools.length > 512 || disabledTools.some(name => typeof name !== 'string' || !/^[a-z][a-z0-9_]{0,100}$/.test(name)) ||
      !exactKeys(tunnel, ['mode', 'url', 'id']) || !['none', 'custom', 'funnel', 'kept'].includes(tunnel.mode)) return false;
  if (tunnel.mode === 'none') return tunnel.url === '' && tunnel.id === null;
  try {
    const url = new URL(tunnel.url);
    if (url.protocol !== 'https:' || url.username || url.password || url.search || url.hash || url.pathname !== '/') return false;
  } catch { return false; }
  return tunnel.mode === 'kept' ? typeof tunnel.id === 'string' && ID.test(tunnel.id) : tunnel.id === null;
}

function readManagedLaunch() {
  const generation = process.env[GENERATION_ENV];
  const raw = process.env[HANDOFF_ENV];
  // Never leak launcher handoff metadata into shell or tunnel children.
  delete process.env[GENERATION_ENV];
  delete process.env[HANDOFF_ENV];
  if (!process.connected || typeof process.send !== 'function' || !uuid(generation)) {
    if (raw) throw new Error('managed restart handoff without launcher authority');
    return { generation: null, handoff: null };
  }
  let handoff = null;
  if (raw) {
    try { handoff = JSON.parse(raw); } catch { throw new Error('invalid managed restart handoff'); }
    if (!validHandoff(handoff) || generation === handoff.previous_generation) throw new Error('invalid managed restart handoff');
  }
  return { generation, handoff };
}

function managedSettings(state) {
  return Object.fromEntries(SETTINGS.map(key => [key, state[key] === true]));
}

// No raw session-only agent identifiers or grants cross the restart. Normal
// startup must reverify remembered grants using the existing restoration
// authority. A false session opt-in is additionally preserved by the server.
function applyHandoff(state, handoff, durableConfig = {}) {
  if (!handoff) return;
  if (!validHandoff(handoff) || JSON.stringify(workspaceProof(handoff.projectRoot)) !== JSON.stringify(handoff.workspace)) throw new Error('managed restart workspace is unavailable or changed');
  state.projectRoot = handoff.projectRoot;
  state.recentProjects = [...new Set([state.projectRoot, ...(state.recentProjects || [])])].slice(0, 10);
  const authorityFlags = new Set(['gitCommitEnabled', 'agentTaskReportingEnabled',
    'supervisorPilotEnabled', 'supervisorRuntimeEnabled', 'nativeTelemetryEnabled',
    'browserCompletionFeedEnabled', 'browserWorkerBridgeEnabled', 'allowUnknownReadiness']);
  for (const key of SETTINGS) {
    if (key === 'rememberedEnablementSessionOptIn') continue;
    // A changed persistent permission cannot become broader merely because
    // the old process had it enabled. Session-only safety toggles retain
    // their exact last owner-selected value.
    state[key] = authorityFlags.has(key)
      ? state[key] === true && handoff.settings[key] === true && durableConfig[key] !== false
      : handoff.settings[key];
  }
  state.disabledTools = [...new Set(handoff.disabledTools)];
  state.tunnelMode = handoff.tunnel.mode === 'kept' ? 'custom' : handoff.tunnel.mode;
  state.publicUrl = handoff.tunnel.url;
  state.publicMcpUrl = '';
  state.keepTunnel = handoff.tunnel.mode === 'kept';
  state.tunnelId = handoff.tunnel.id;
}

function verifySnapshot(snapshot, env) {
  try {
    if (JSON.stringify(workspaceProof(snapshot.projectRoot)) !== JSON.stringify(snapshot.workspace)) return false;
    if (snapshot.tunnel.mode === 'kept') {
      const entry = require('./tunnel-registry').findTunnel({ id: snapshot.tunnel.id, prune: false });
      if (!entry || entry.kind !== 'cloudflare-quick' || entry.url !== snapshot.tunnel.url || entry.port !== Number(env.EASY_MCP_PORT)) return false;
    }
    return true;
  } catch { return false; }
}

function startManagedServer({ args, env, stdio, enabled = false, onChild = () => {}, onExit = () => {}, spawnImpl = spawn, verifyHandoff = verifySnapshot }) {
  // The replacement always uses the same fixed executable and launcher args.
  // Never honor a path, executable, port, or arbitrary env from an IPC message.
  const baseEnv = { ...env };
  delete baseEnv[GENERATION_ENV];
  delete baseEnv[HANDOFF_ENV];
  const childArgs = [...args];
  const childStdio = [...stdio, ...(enabled ? ['ipc'] : [])];
  let child = null, stopping = false, pending = null, generation = null;

  function launch(handoff = null) {
    generation = enabled ? crypto.randomUUID() : null;
    const launchEnv = { ...baseEnv, ...(enabled ? { [GENERATION_ENV]: generation } : {}) };
    if (handoff) launchEnv[HANDOFF_ENV] = JSON.stringify(handoff);
    const currentGeneration = generation;
    const current = spawnImpl(process.execPath, childArgs, { env: launchEnv, stdio: childStdio });
    child = current;
    pending = null;
    onChild(current);
    current.on('message', message => {
      if (!enabled || child !== current || stopping || !message || message.generation !== currentGeneration) return;
      if (message.kind === 'cancel-restart' && pending?.request_id === message.request_id) {
        pending = null;
        return;
      }
      if (message.kind !== 'request-restart') return;
      const snapshot = message.handoff;
      const accepted = !pending && validHandoff(snapshot) && snapshot.previous_generation === currentGeneration && snapshot.previous_pid === current.pid && verifyHandoff(snapshot, baseEnv);
      if (accepted) pending = snapshot;
      // Keep the accepted ticket until exact cancellation or child exit.
      // An uncertain ACK send must not drop a ticket the child may already
      // have received; without exit 75 the ticket has no effect.
      if (current.connected) {
        try {
          current.send({ kind: 'restart-decision', generation: currentGeneration,
            request_id: snapshot?.request_id, accepted }, () => {});
        } catch {}
      }
    });
    let failed = false;
    current.once('error', () => { failed = true; pending = null; if (child === current) onExit(1, null); });
    current.once('exit', (code, signal) => {
      if (child !== current || failed) return;
      const replacement = !stopping && !signal && code === RESTART_EXIT && pending;
      child = null;
      pending = null;
      if (replacement) {
        // Old child is already reaped. No port selection, tunnel recreation,
        // unrelated PID kill or retry loop is involved.
        try { launch(replacement); } catch { onExit(1, null); }
      } else onExit(code ?? (signal ? 1 : 0), signal);
    });
  }
  launch();
  return {
    stop() {
      stopping = true; pending = null;
      try { child?.kill('SIGTERM'); } catch {}
    },
    get child() { return child; }
  };
}

module.exports = { RESTART_EXIT, ID, validHandoff, readManagedLaunch, managedSettings, workspaceProof, applyHandoff, startManagedServer };
