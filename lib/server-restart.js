'use strict';

const { ID, RESTART_EXIT, validHandoff, managedSettings, workspaceProof } = require('./managed-server');

// The parent/child channel is the only restart authority. The injected
// dependencies also let tests exercise refusal and response-flush ordering
// without signaling the test runner.
function createServerRestart({ launch, state, port, token, findTunnel, activeRequests, busy, shutdown, hasOwnedTunnel = () => false, effectiveSettings = () => managedSettings(state), proveWorkspace = workspaceProof, channel = process }) {
  const generation = launch.generation;
  const prior = launch.handoff ? {
    request_id: launch.handoff.request_id, previous_generation: launch.handoff.previous_generation,
    previous_pid: launch.handoff.previous_pid, state: 'replaced'
  } : null;
  let last = prior;
  let pending = null;
  let ready = false;
  function endpoint() {
    // A configured custom URL is not evidence that a locally owned,
    // non-kept quick tunnel survives the old child's exit.
    if (state.publicMcpUrl) {
      try {
        const url = new URL(state.publicMcpUrl);
        if (url.origin !== state.publicUrl || decodeURIComponent(url.pathname) !== '/mcp/' + token || url.search || url.hash) throw new Error('mismatch');
      } catch { throw new Error('restart_endpoint_unverified'); }
    }
    if (state.tunnelMode === 'none' && !state.publicUrl && !hasOwnedTunnel()) return { mode: 'none', url: '', id: null };
    if (state.keepTunnel) {
      const entry = state.tunnelId && findTunnel({ id: state.tunnelId });
      if (!entry || entry.port !== port || !entry.url || entry.url !== state.publicUrl || entry.kind !== 'cloudflare-quick') throw new Error('restart_endpoint_unverified');
      return { mode: 'kept', url: state.publicUrl, id: entry.id };
    }
    if (!hasOwnedTunnel() && ['custom', 'funnel'].includes(state.tunnelMode) && state.publicUrl) return { mode: state.tunnelMode, url: state.publicUrl, id: null };
    throw new Error('restart_endpoint_unverified');
  }
  const availability = () => {
    if (!generation || !channel.connected || typeof channel.send !== 'function') return 'restart_launcher_unavailable';
    if (!ready) return 'restart_server_not_ready';
    return null;
  };
  function status() {
    let endpointAvailable = false;
    try { endpoint(); endpointAvailable = true; } catch {}
    return { generation, pid: process.pid, managed: Boolean(generation), ready,
      restart_available: !availability() && !state.readOnly && !state.disableShell && !state.disabledTools?.includes('server_restart') && !pending && endpointAvailable,
      endpoint_continuity_verified: endpointAvailable,
      last_restart: last ? { ...last, ...(last === prior && !ready ? { state: 'starting' } : {}) } : null, pending: Boolean(pending) };
  }
  function abort(ticket, reason) {
    if (pending !== ticket) return;
    if (ticket.timer) clearTimeout(ticket.timer);
    pending = null;
    state.restartPending = false;
    last = { request_id: ticket.request_id, previous_generation: generation, previous_pid: process.pid, state: 'aborted', reason };
    if (ticket.sent && channel.connected) {
      try { channel.send({ kind: 'cancel-restart', generation, request_id: ticket.request_id }, () => {}); } catch {}
    }
  }
  function authorized(context) {
    const principal = context?.reauthenticate?.();
    return principal?.role === 'supervisor' && context?.singleRestartCall === true &&
      !state.readOnly && !state.disableShell && !state.disabledTools?.includes('server_restart');
  }
  function snapshot(requestId) {
    const handoff = { request_id: requestId, previous_generation: generation, previous_pid: process.pid,
      projectRoot: state.projectRoot, workspace: proveWorkspace(state.projectRoot), settings: effectiveSettings(), disabledTools: [...(state.disabledTools || [])],
      tunnel: endpoint() };
    if (!validHandoff(handoff)) throw new Error('restart_handoff_unverified');
    return handoff;
  }
  function request(args, context) {
    if (!args || typeof args !== 'object' || Array.isArray(args) ||
        Object.keys(args).sort().join(',') !== 'confirmation,expected_generation,request_id' ||
        args.confirmation !== true || typeof args.request_id !== 'string' || !ID.test(args.request_id) ||
        typeof args.expected_generation !== 'string') throw new Error('restart_requires_explicit_confirmation_and_generation');
    if (!authorized(context)) throw new Error('restart_supervisor_authorization_required');
    if (last?.request_id === args.request_id && last.previous_generation === args.expected_generation) return { ...last, generation };
    if (availability()) throw new Error(availability());
    if (generation !== args.expected_generation) throw new Error('restart_generation_changed');
    if (pending) throw new Error('restart_already_pending');
    if (activeRequests() !== 1 || busy()) throw new Error('restart_busy');
    const handoff = snapshot(args.request_id);
    const ticket = { request_id: args.request_id, handoff, context, sent: false, timer: null };
    pending = ticket;
    state.restartPending = true; // Admission fence before the response is sent.
    last = { request_id: ticket.request_id, previous_generation: generation, previous_pid: process.pid, state: 'accepted' };
    // Not before the HTTP response finishes; an aborted response cancels.
    context.onResponseFinished(() => {
      if (pending !== ticket) return;
      if (!authorized(context) || busy() || !channel.connected) return abort(ticket, 'restart_authority_or_activity_changed');
      try {
        const current = snapshot(ticket.request_id);
        if (JSON.stringify(current) !== JSON.stringify(handoff)) return abort(ticket, 'restart_handoff_changed');
        ticket.sent = true;
        ticket.timer = setTimeout(() => abort(ticket, 'restart_launcher_ack_timeout'), 3000);
        ticket.timer.unref?.();
        channel.send({ kind: 'request-restart', generation, handoff }, error => {
          if (error) abort(ticket, 'restart_launcher_send_failed');
        });
      } catch { abort(ticket, 'restart_handoff_failed'); }
    }, () => abort(ticket, 'restart_response_aborted'));
    return { ...last, generation, reconnect_required: true };
  }
  if (generation) {
    channel.on('message', message => {
      const ticket = pending;
      if (!ticket || !ticket.sent || message?.kind !== 'restart-decision' ||
          message.generation !== generation || message.request_id !== ticket.request_id) return;
      if (message.accepted !== true) return abort(ticket, 'restart_launcher_refused');
      // Recheck local authorization, endpoint and work immediately before
      // exiting. The launcher must still possess this exact approved ticket.
      try {
        if (!authorized(ticket.context) || busy() || activeRequests() !== 0 ||
            JSON.stringify(snapshot(ticket.request_id)) !== JSON.stringify(ticket.handoff)) return abort(ticket, 'restart_final_fence_changed');
        clearTimeout(ticket.timer);
        shutdown(RESTART_EXIT);
      } catch { abort(ticket, 'restart_shutdown_failed'); }
    });
    channel.on('disconnect', () => {
      if (pending) abort(pending, 'restart_launcher_disconnected');
      // A child without its managed launcher has no restart authority;
      // do not leave it orphaned under the same port.
      shutdown(0);
    });
  }
  return { request, status, availability, markReady: () => { ready = true; }, endpoint, prior };
}

module.exports = { createServerRestart };
