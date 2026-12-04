'use strict';

const crypto = require('crypto');
const path = require('path');
const { storageRoot, readJson, updateJson } = require('./persistent-store');
const { realpathOrAncestor, safeEqual, sha256hex } = require('./security');
const { reportingGuidance } = require('./issue-report-guidance');

const ROOT = path.join(storageRoot(), 'coordination');
const PAIRINGS_FILE = path.join(ROOT, 'pairings.json');
const REGISTRATIONS_FILE = path.join(ROOT, 'registrations.json');
const MAX_RECORDS = 200;
const MAX_BYTES = 512 * 1024;
const PAIRING_TTL_MS = 15 * 60 * 1000;

function now() { return new Date().toISOString(); }
function canonicalProject(projectRoot) { return realpathOrAncestor(path.resolve(String(projectRoot || '.'))); }
function tokenHash(token) { return crypto.createHash('sha256').update(String(token)).digest('hex'); }
function randomSecret() { return crypto.randomBytes(32).toString('base64url'); }
function requireRole(role) {
  if (!['agent', 'observer'].includes(role)) throw new Error('role must be agent or observer');
}
function readRecords(file) {
  const records = readJson(file, MAX_BYTES, []);
  if (!Array.isArray(records)) throw new Error('coordination store is invalid');
  return records;
}

function createPairing({ role = 'agent', agentId = null, projectRoot, scopes = {}, mode = 'terminal_only', clientFamily = null, expiresInMs = PAIRING_TTL_MS, target = null }) {
  requireRole(role);
  const project = canonicalProject(projectRoot);
  if (role === 'agent' && typeof agentId !== 'string' || role === 'agent' && !agentId.trim()) throw new Error('agent pairing requires an enabled agent_id');
  if (role === 'agent' && !target) throw new Error('agent pairing target continuity is required');
  const pairingId = crypto.randomUUID();
  const code = randomSecret();
  const expiresAt = new Date(Date.now() + Math.max(1000, Math.min(PAIRING_TTL_MS, Number(expiresInMs) || PAIRING_TTL_MS))).toISOString();
  if (target && (target.agent_id !== agentId || typeof target.session_id !== 'string' || typeof target.pane_identity !== 'string')) throw new Error('pairing target continuity is invalid');
  const scope = role === 'agent' ? { project_root: project, agent_id: agentId, mode, client_family: clientFamily || null, target } : {
    project_root: project,
    agent_instance_id: typeof scopes.agent_instance_id === 'string' ? scopes.agent_instance_id : null,
    task_id: typeof scopes.task_id === 'string' ? scopes.task_id : null,
    allow_summary: scopes.allow_summary === true,
    mode,
    client_family: clientFamily || null
  };
  updateJson(PAIRINGS_FILE, MAX_BYTES, [], current => [...(Array.isArray(current) ? current : []), {
    pairing_id: pairingId,
    code_hash: tokenHash(code),
    role,
    project_root: project,
    agent_id: role === 'agent' ? agentId : null,
    scopes: scope,
    mode,
    client_family: clientFamily || null,
    created_at: now(),
    expires_at: expiresAt,
    used_at: null,
    revoked_at: null
  }].slice(-MAX_RECORDS));
  return { pairing_id: pairingId, pairing_code: code, role, project_root: project, agent_id: role === 'agent' ? agentId : null, mode, expires_at: expiresAt, manual_configuration: 'Use the approved client MCP configuration path with the returned role-scoped credential; Easy MCP does not install packages or edit client configuration automatically.', reporting_guidance: reportingGuidance(role) };
}

function registerWithPairing({ pairingCode, agentId = null, projectRoot, clientFamily, clientVersion, instanceId, capabilities = {}, protocolVersion }) {
  const codeHash = tokenHash(pairingCode);
  let pairing;
  updateJson(PAIRINGS_FILE, MAX_BYTES, [], current => {
    const records = Array.isArray(current) ? current : [];
    pairing = records.find(item => item.code_hash === codeHash);
    if (!pairing || pairing.revoked_at || pairing.used_at || Date.parse(pairing.expires_at) <= Date.now()) throw new Error('Pairing code is invalid, expired, revoked, or already used');
    if (pairing.project_root !== canonicalProject(projectRoot) || (pairing.role === 'agent' && pairing.agent_id !== agentId)) throw new Error('Pairing scope does not match the requested identity and project');
    if (pairing.role === 'agent' && (!pairing.scopes?.target || pairing.scopes.target.agent_id !== pairing.agent_id || typeof pairing.scopes.target.session_id !== 'string' || typeof pairing.scopes.target.pane_identity !== 'string')) throw new Error('Pairing target continuity is unavailable');
    pairing = { ...pairing, used_at: now() };
    return records.map(item => item.pairing_id === pairing.pairing_id ? pairing : item);
  });
  const agentInstanceId = crypto.randomUUID();
  const sessionId = crypto.randomUUID();
  const token = randomSecret();
  const registration = {
    agent_instance_id: agentInstanceId,
    agent_id: pairing.role === 'agent' ? agentId : null,
    role: pairing.role,
    project_root: pairing.project_root,
    scopes: pairing.scopes || {},
    target: pairing.scopes?.target || null,
    client_family: typeof clientFamily === 'string' ? clientFamily.slice(0, 100) : pairing.client_family,
    client_version: typeof clientVersion === 'string' ? clientVersion.slice(0, 100) : null,
    capabilities: capabilities && typeof capabilities === 'object' && !Array.isArray(capabilities) ? capabilities : {},
    protocol_version: typeof protocolVersion === 'string' ? protocolVersion.slice(0, 50) : null,
    pairing_id: pairing.pairing_id,
    token_id: crypto.randomUUID(),
    token_hash: tokenHash(token),
    session_id: sessionId,
    session_generation: 1,
    heartbeat_sequence: 0,
    created_at: now(),
    last_seen_at: now(),
    revoked_at: null
  };
  updateJson(REGISTRATIONS_FILE, MAX_BYTES, [], current => [...(Array.isArray(current) ? current : []), registration].slice(-MAX_RECORDS));
  return { token, token_type: pairing.role, agent_instance_id: agentInstanceId, session_id: sessionId, agent_id: pairing.role === 'agent' ? agentId : null, project_root: pairing.project_root, role: pairing.role, protocol_version: '1', policy: { terminal_only_default: true, supervisor_tools: false, observer_scopes: pairing.role === 'observer' ? pairing.scopes : false }, reporting_guidance: reportingGuidance(pairing.role) };
}

function authenticate(token, masterToken, oauthTokens = null) {
  if (safeEqual(token, masterToken)) return { role: 'supervisor', principal_id: 'master-supervisor' };
  if (oauthTokens?.get) {
    const oauth = oauthTokens.get(sha256hex(token));
    if (oauth?.type === 'access' && (!oauth.exp || oauth.exp > Date.now())) return { role: 'supervisor', principal_id: 'oauth:' + (oauth.clientId || 'client') };
  }
  if (!token) return null;
  const registration = readRecords(REGISTRATIONS_FILE).find(item => item.token_hash === tokenHash(token) && item.role && !item.revoked_at && (item.role !== 'agent' || (item.target && typeof item.target.session_id === 'string' && typeof item.target.pane_identity === 'string')));
  if (!registration) return null;
  return { role: registration.role, principal_id: registration.token_id, agent_instance_id: registration.agent_instance_id, agent_id: registration.agent_id || null, project_root: registration.project_root, session_id: registration.session_id, session_generation: registration.session_generation, terminal_authority: registration.role === 'agent', target: registration.target || null, scopes: registration.scopes || (registration.role === 'agent' ? { project_root: registration.project_root, agent_id: registration.agent_id } : {}) };
}

function registrationFor(principal) {
  if (!principal?.agent_instance_id) throw new Error('Authenticated agent identity is required');
  const registration = readRecords(REGISTRATIONS_FILE).find(item => item.agent_instance_id === principal.agent_instance_id && item.token_id === principal.principal_id && !item.revoked_at && (item.role !== 'agent' || item.target));
  if (!registration) throw new Error('Agent registration is revoked or unavailable');
  return registration;
}

function registerSession(principal, { agent_instance_id: instanceId, session_id: sessionId, capabilities = {}, status = null } = {}) {
  const registration = registrationFor(principal);
  if (instanceId !== registration.agent_instance_id) throw new Error('agent_instance_id does not match the authenticated registration');
  if (typeof sessionId !== 'string' || !sessionId.trim()) throw new Error('session_id is required');
  let output;
  updateJson(REGISTRATIONS_FILE, MAX_BYTES, [], current => {
    const records = Array.isArray(current) ? current : [];
    const existing = records.find(item => item.agent_instance_id === registration.agent_instance_id);
    if (!existing || existing.revoked_at) throw new Error('Agent registration is revoked or unavailable');
    const generation = existing.session_id === sessionId ? existing.session_generation : existing.session_generation + 1;
    const updated = { ...existing, session_id: sessionId, session_generation: generation, capabilities: capabilities && typeof capabilities === 'object' ? capabilities : existing.capabilities, last_seen_at: now(), last_status: status || existing.last_status || null };
    output = { agent_instance_id: updated.agent_instance_id, agent_id: updated.agent_id, session_id: updated.session_id, session_generation: updated.session_generation, role: updated.role, project_root: updated.project_root, last_seen_at: updated.last_seen_at, reporting_guidance: reportingGuidance(updated.role) };
    return records.map(item => item.agent_instance_id === updated.agent_instance_id ? updated : item);
  });
  return output;
}

function heartbeat(principal, sequence, status = null) {
  const registration = registrationFor(principal);
  if (!Number.isInteger(sequence) || sequence < 1) throw new Error('heartbeat sequence must be a positive integer');
  let output;
  updateJson(REGISTRATIONS_FILE, MAX_BYTES, [], current => {
    const records = Array.isArray(current) ? current : [];
    const existing = records.find(item => item.agent_instance_id === registration.agent_instance_id);
    if (!existing || existing.revoked_at || existing.session_id !== principal.session_id) throw new Error('session is revoked or stale');
    if (sequence < existing.heartbeat_sequence) throw new Error('heartbeat sequence regressed');
    const receipt = now();
    const updated = { ...existing, heartbeat_sequence: Math.max(sequence, existing.heartbeat_sequence), last_seen_at: receipt, last_status: status || existing.last_status || null };
    output = { accepted: sequence >= existing.heartbeat_sequence, duplicate: sequence === existing.heartbeat_sequence, server_received_at: receipt, configuration_revision: 'agent-policy-v1' };
    return records.map(item => item.agent_instance_id === updated.agent_instance_id ? updated : item);
  });
  return output;
}

function getAssignment(principal) {
  const registration = registrationFor(principal);
  return { agent_instance_id: registration.agent_instance_id, agent_id: registration.agent_id, project_root: registration.project_root, role: registration.role, session_id: registration.session_id, capabilities: registration.capabilities, policy: { may_report_own_events: true, may_read_other_agents: false, may_use_supervisor_tools: false } };
}

function revoke({ agentInstanceId, agentId }) {
  let count = 0;
  updateJson(REGISTRATIONS_FILE, MAX_BYTES, [], current => (Array.isArray(current) ? current : []).map(item => {
    if ((agentInstanceId && item.agent_instance_id === agentInstanceId) || (agentId && item.agent_id === agentId)) { count += 1; return { ...item, revoked_at: now() }; }
    return item;
  }));
  updateJson(PAIRINGS_FILE, MAX_BYTES, [], current => (Array.isArray(current) ? current : []).map(item => {
    if ((agentInstanceId && item.scopes?.agent_instance_id === agentInstanceId) || (agentId && item.scopes?.agent_id === agentId)) return { ...item, revoked_at: item.revoked_at || now() };
    return item;
  }));
  return { revoked: count };
}

function continuityMatches(principal, target) {
  if (!principal?.target) return true;
  return Boolean(target && target.agent_id === principal.target.agent_id && target.session_id === principal.target.session_id && target.pane_identity === principal.target.pane_identity);
}

function listRegistrations() {
  return readRecords(REGISTRATIONS_FILE).map(item => ({ agent_instance_id: item.agent_instance_id, agent_id: item.agent_id, role: item.role, project_root: item.project_root, client_family: item.client_family, client_version: item.client_version, session_id: item.session_id, last_seen_at: item.last_seen_at, revoked: Boolean(item.revoked_at), created_at: item.created_at }));
}

module.exports = { ROOT, PAIRINGS_FILE, REGISTRATIONS_FILE, createPairing, registerWithPairing, authenticate, registrationFor, continuityMatches, registerSession, heartbeat, getAssignment, revoke, listRegistrations };
