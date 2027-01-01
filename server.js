#!/usr/bin/env node
/*
 * Easy MCP — server
 *
 * A small, dependency-free MCP server that exposes one local project folder
 * to web AI clients, plus a plain web dashboard for the human running it.
 *
 * Routes (all token-gated except none):
 *   POST /mcp            JSON-RPC 2.0 (initialize, tools/list, tools/call, ping)
 *   GET  /sse            MCP SSE transport (endpoint event -> /messages)
 *   POST /messages       MCP SSE transport messages
 *   POST /call           { name, arguments } convenience tool call
 *   GET  /               dashboard page
 *   GET  /api/dashboard  dashboard JSON
 *   POST /api/set-project { path }
 *   POST /api/set-public-url { url }   (called by the launcher)
 *   POST /api/stop-job   { id }
 *
 * Auth: Authorization: Bearer <token>, x-easy-mcp-token header, or ?token=.
 * Binds 127.0.0.1 only; remote access goes through the tunnel.
 */
'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const { PORT, TOKEN, ADMIN_SECRET, state, setProject, loadConfig, loadIssueReportingPolicy, saveConfig, saveWorkspaceRecord, saveCodexModelPromptPolicy, workspaceId, stableWorkspaceGeneration } = require('./lib/config');
const {
  safeEqual,
  isPublicPath,
  isLoopbackHost,
  isLocalAdminRequest,
  hostAllowed,
  bearerOf,
  realpathOrAncestor
} = require('./lib/security');
const { sendJson, readBody } = require('./lib/http-helpers');
const { getStats } = require('./lib/stats');
const { write: logEvent } = require('./lib/logger');
const { jobs, killJob } = require('./lib/jobs');
const { createTools, callTool, toolList, toolFailureHint } = require('./lib/tools');
const { createZellijController } = require('./lib/zellij');
const { normalizePolicy, POLICIES } = require('./lib/codex-model-prompt');
const { pickFolderNative } = require('./lib/picker');
const { startTunnel, setTunnel } = require('./lib/tunnel');
const {
  oauthTokens,
  handleOAuthConfig,
  handleOAuthProtectedResource,
  handleOAuthRegister,
  handleOAuthAuthorize,
  handleOAuthToken
} = require('./lib/oauth');
const {
  handleRpc,
  sseSessions,
  mcpSessions,
  notifyToolsChanged,
  CATALOG_REVISION
} = require('./lib/mcp');
const { renderDashboardHtml, dashboardData } = require('./lib/dashboard');
const coordination = require('./lib/agent-coordination');
const browserFeed = require('./lib/browser-completion-feed');
const { listTaskStatuses } = require('./lib/agent-tasks');
const { reconcileNativeObservation } = require('./lib/agent-observation');
const { NativeTelemetryServer } = require('./lib/native-telemetry');
const { handleNativeTelemetry } = require('./lib/native-telemetry-http');
const { createGoalController } = require('./lib/native-goals');
const browserWorker = require('./lib/browser-worker-inbox');
const { storageRoot } = require('./lib/persistent-store');
const { SupervisorRuntime, readControl } = require('./lib/supervisor-runtime');
const { createSseAuthority } = require('./lib/sse-authority');
const { createIssueReportingRuntime } = require('./lib/issue-report-runtime');
const { createIssueReportStore } = require('./lib/issue-report-store');
const { createGithubIssueProof } = require('./lib/github-issue-proof');
const { createGithubIssueReportService } = require('./lib/github-issue-report-service');
const { readManagedLaunch, applyHandoff, managedSettings, RESTART_EXIT } = require('./lib/managed-server');
const { createServerRestart } = require('./lib/server-restart');
const { findTunnel } = require('./lib/tunnel-registry');
const managedLaunch = readManagedLaunch();
applyHandoff(state, managedLaunch.handoff, managedLaunch.handoff ? loadConfig() : {});


let VERSION = '2.3.1';
try {
  VERSION = JSON.parse(fs.readFileSync(path.join(__dirname, 'package.json'), 'utf8')).version || VERSION;
} catch {}

const ZELLIJ = createZellijController({ asyncInventoryOnly: true, workspaceGeneration: () => state.workspaceGeneration });
let supervisorRuntime = null;
const nativeTelemetry = new NativeTelemetryServer({ file: path.join(storageRoot(), 'native-telemetry', 'registry.json') });
state.nativeGoalController = createGoalController({ enabled: false });
state.workspaceGeneration = null;
state.nativeTelemetryActivationEpoch = crypto.randomUUID();
function localSocket(req) {
  const address = String(req.socket?.remoteAddress || '').replace(/^::ffff:/, '');
  return address === '127.0.0.1' || address === '::1';
}
const currentWorkspace = () => workspaceId(state.projectRoot);
state.terminalAuthorizationRevision = 0;
const authorizationScope = () => JSON.stringify([currentWorkspace(), state.workspaceGeneration,
  state.enabledAgents, state.terminalAuthorizationRevision, state.nativeTelemetryActivationEpoch]);
async function freshScopedInventory() {
  const before = authorizationScope();
  const observation = await ZELLIJ.capturePanesAsync();
  if (before !== authorizationScope()) throw new Error('Agent authorization changed during inventory observation');
  return observation;
}
const bindingForAgent = async agentId => {
  if (!state.enabledAgents.includes(agentId)) return null;
  try { return ZELLIJ.authorizationTarget(agentId, state.enabledAgents, await freshScopedInventory()); } catch { return null; }
};
state.nativeTelemetryForAgent = async agentId => {
  if (state.nativeTelemetryEnabled !== true || !state.enabledAgents.includes(agentId)) return null;
  try {
    const observation = await freshScopedInventory();
    if (!observation.complete) return null;
    const view = ZELLIJ.inventoryView(observation);
    return nativeTelemetry.snapshotForAgent(agentId, id => view.authorizationTarget(id, state.enabledAgents),
      state.projectRoot, state.nativeTelemetryActivationEpoch);
  } catch { return null; }
};
// Initial inventory is collected asynchronously before listening below.
function authenticateCoordinationPrincipal(credential) {
  const principal = coordination.authenticate(credential, TOKEN, oauthTokens);
  if (principal && ['agent', 'observer'].includes(principal.role) && state.agentTaskReportingEnabled !== true) return null;
  // Synchronous consumers (the restart and current reporting write boundary)
  // may only reauthenticate non-terminal principals. Agent authority must
  // be established through the asynchronous fresh-continuity path.
  return principal?.role === 'agent' ? null : principal;
}
async function authenticateCoordinationPrincipalAsync(credential) {
  const principal = coordination.authenticate(credential, TOKEN, oauthTokens);
  if (principal?.role !== 'agent') return authenticateCoordinationPrincipal(credential);
  if (state.agentTaskReportingEnabled !== true || !principal.target || !state.enabledAgents.includes(principal.agent_id)) return null;
  try {
    const observation = await freshScopedInventory();
    if (!observation.complete) return null;
    const current = coordination.authenticate(credential, TOKEN, oauthTokens);
    if (!current || current.role !== 'agent' || current.principal_id !== principal.principal_id ||
        JSON.stringify(current) !== JSON.stringify(principal) || state.agentTaskReportingEnabled !== true) return null;
    let target = null;
    try { target = ZELLIJ.authorizationTarget(current.agent_id, state.enabledAgents, observation); } catch {}
    if (coordination.continuityMatches(current, target)) return current;
    // A verified mismatch is distinct from an unavailable inventory.
    coordination.revoke({ agentInstanceId: current.agent_instance_id });
  } catch {}
  return null;
}
const sseAuthority = createSseAuthority({ authenticate: authenticateCoordinationPrincipal, authenticateAsync: authenticateCoordinationPrincipalAsync, workspace: currentWorkspace });
// A preference reason is now explicit and stable. Records written by the
// earlier shape stored the same information under `reason`; migrating it on
// read keeps those preferences honestly labelled instead of silently
// reclassifying them as unverifiable guesses.
function rememberedPreference(entry) {
  if (!entry || typeof entry !== 'object') return entry;
  if (entry.pending_reason != null || typeof entry.reason !== 'string' || !entry.reason) return entry;
  const { reason, ...rest } = entry;
  return { ...rest, pending_reason: reason };
}
function workspaceRecord(workspace = currentWorkspace()) {
  const record = state.rememberedAgentWorkspaces[workspace];
  if (Array.isArray(record)) return { version: 1, policy: 'on', grants: record, pending: [], revoked: false, revision: 0 };
  if (!record || typeof record !== 'object') return { version: 2, policy: 'off', grants: [], pending: [], revoked: false, revision: 0 };
  return { version: Number.isSafeInteger(record.version) ? record.version : 1, policy: record.policy === 'on' ? 'on' : 'off', grants: Array.isArray(record.grants) ? record.grants : [], pending: Array.isArray(record.pending) ? record.pending.map(rememberedPreference) : [], revoked: record.revoked === true, revision: Number.isSafeInteger(record.revision) && record.revision >= 0 ? record.revision : 0 };
}
function durableWorkspaceRecord(workspace = currentWorkspace()) {
  const config = loadConfig();
  const records = config.rememberedAgentWorkspaces && typeof config.rememberedAgentWorkspaces === 'object' && !Array.isArray(config.rememberedAgentWorkspaces) ? config.rememberedAgentWorkspaces : {};
  const record = records[workspace];
  state.rememberedAgentWorkspaces = records;
  return workspaceRecord(workspace);
}
// The active workspace generation is always derived from this installation and
// the resolved workspace path. A remembered record never supplies its own
// generation: a record copied from another installation or another path is a
// scope mismatch that requires explicit human rebind, not a surviving grant.
function activeWorkspaceGeneration(workspace = currentWorkspace()) {
  return stableWorkspaceGeneration(workspace);
}
function restorableRememberedGrant(grant, workspace) {
  return grant && grant.workspace === String(workspace) && typeof grant.workspace_generation === 'string' && grant.workspace_generation && typeof grant.session_id === 'string' && grant.session_id && typeof grant.pane_identity === 'string' && grant.pane_identity && Number.isSafeInteger(grant.process_pid) && grant.process_pid > 0 && Number.isSafeInteger(grant.process_start_time_ticks) && grant.process_start_time_ticks > 0 && grant.continuity?.process_lifetime && Number.isSafeInteger(grant.continuity.process_lifetime.pid) && Number.isSafeInteger(grant.continuity.process_lifetime.start_time_ticks);
}
function rememberedIdentity(record, workspace, layers = {}) {
  // One read-only separation of the layers the operator must never confuse:
  // what the human remembered, what a fresh observation reports as present,
  // what is authorized right now, and what still needs an explicit rebind.
  // Browser monitoring/subscription state belongs to the browser feed; this
  // report never infers, mirrors or substitutes it.
  const grants = Array.isArray(record?.grants) ? record.grants : [];
  const preferences = Array.isArray(record?.pending) ? record.pending : [];
  const restored = [...new Set(Array.isArray(layers.restored) ? layers.restored : [])];
  const authorized = [...new Set(Array.isArray(layers.authorized) ? layers.authorized : restored)];
  const sessionAuthorized = [...new Set(Array.isArray(layers.sessionAuthorized) ? layers.sessionAuthorized : [])];
  const present = layers.present || null;
  return {
    workspace_id: workspace,
    installation_id: state.installationId,
    policy: record?.policy === 'on' ? 'on' : 'off',
    revoked: record?.revoked === true,
    revision: record?.revision ?? 0,
    desired_agent_ids: [...new Set([...grants, ...preferences].map(item => item?.agent_id).filter(Boolean))],
    remembered_grant_agent_ids: [...new Set(grants.map(item => item?.agent_id).filter(Boolean))],
    pending_agent_ids: [...new Set(preferences.map(item => item?.agent_id).filter(Boolean))],
    present_agent_ids: Array.isArray(present?.agent_ids) ? present.agent_ids : null,
    present_unsupported_agent_ids: Array.isArray(present?.unsupported_agent_ids) ? present.unsupported_agent_ids : null,
    present_observed_at: typeof present?.observed_at === 'string' ? present.observed_at : null,
    authorized_agent_ids: authorized,
    session_authorized_agent_ids: sessionAuthorized,
    remembered_authorized_agent_ids: restored,
    restored_agent_ids: restored,
    requires_rebind_agent_ids: [...new Set([...(restoreDetails(layers.report) || []), ...(layers.report?.preferences || [])].filter(item => item?.requires_rebind).map(item => item.agent_id).filter(Boolean))]
  };
}
function restoreDetails(report) {
  return Array.isArray(report?.details) ? report.details : [];
}
function unknownPresent(reason) {
  return { agent_ids: null, unsupported_agent_ids: null, observed_at: null, complete: false, reason };
}
function applyAuthorizationLayers(report, layers = {}) {
  // Live authorization, session-only authorization and remembered restoration
  // are patched onto the report so a control cannot read one layer as another.
  if (!report) return report;
  if (Array.isArray(layers.authorized)) report.authorized_agent_ids = [...new Set(layers.authorized)];
  if (Array.isArray(layers.sessionAuthorized)) report.session_authorized_agent_ids = [...new Set(layers.sessionAuthorized)];
  if (Array.isArray(layers.restored)) {
    report.restored_agent_ids = [...new Set(layers.restored)];
    report.remembered_authorized_agent_ids = [...new Set(layers.restored)];
  }
  return report;
}
function restoreWorkspace(record, workspace, rememberedOptIn = state.rememberedEnablementSessionOptIn === true, layers = {}, observation = null) {
  const grants = Array.isArray(record?.grants) ? record.grants : [];
  const preferences = Array.isArray(record?.pending) ? record.pending : [];
  const eligible = rememberedOptIn === true && record?.policy === 'on' && record.revoked !== true;
  const skipped = record?.revoked === true ? 'remembered_enablement_revoked' : record?.policy !== 'on' ? 'workspace_policy_disabled' : 'remembered_enablement_disabled';
  const result = eligible
    ? ZELLIJ.restoreRememberedAgents(grants, workspace, preferences, observation)
    : {
      enabledAgents: [], restored: 0, skipped, present: unknownPresent(skipped),
      details: grants.map(item => ({ agent_id: item?.agent_id || null, state: record?.revoked === true ? 'revoked' : 'policy_disabled', reason: record?.revoked === true ? 'remembered_enablement_revoked' : 'remembered_enablement_disabled', source: record?.revoked === true ? 'durable_revocation' : 'remembered_grant', observed_at: item?.revoked_at || null, recorded_at: item?.revoked_at || item?.observed_at || null, requires_rebind: true })),
      preferences: preferences.map(item => ({ agent_id: item?.agent_id || null, state: record?.revoked === true ? 'revoked' : 'policy_disabled', reason: item?.pending_reason || (record?.revoked === true ? 'remembered_enablement_revoked' : 'remembered_enablement_disabled'), source: record?.revoked === true ? 'durable_revocation' : 'remembered_preference', observed_at: item?.revoked_at || null, recorded_at: item?.revoked_at || item?.observed_at || null, requires_rebind: true }))
    };
  // `details` stays the single operator-facing row list (grants first, then
  // non-authorizing preferences); `preferences` exposes the same preference
  // rows separately so a viewer can distinguish the two layers.
  // `observed_at` is the evidence time of the underlying observation, so it is
  // absent when nothing was observed; `generated_at` is only when this report
  // was built and is never evidence about an agent.
  const present = result.present || unknownPresent(result.skipped || 'observation_unavailable');
  return { ...result, present, details: [...restoreDetails(result), ...(Array.isArray(result.preferences) ? result.preferences : [])], preferences: Array.isArray(result.preferences) ? result.preferences : [], enabledAgents: Array.isArray(result.enabledAgents) ? result.enabledAgents : [], ...rememberedIdentity(record, workspace, { ...layers, present, restored: result.enabledAgents, report: result }), observed_at: typeof present.observed_at === 'string' ? present.observed_at : null, generated_at: new Date().toISOString() };
}
function invalidateReplacedRegistrations(details = []) {
  // A verified process-lifetime replacement invalidates any onboarding
  // credential that was bound to the previous instance of this pane.
  const replaced = new Set(details.filter(item => item && item.state === 'changed_identity' && ['verified_process_lifetime_changed', 'identity_changed'].includes(item.reason)).map(item => item.agent_id).filter(Boolean));
  for (const agentId of replaced) { coordination.revoke({ agentId }); nativeTelemetry.invalidateAgent(agentId); }
  return [...replaced];
}
async function activateProject(project) {
  const observation = await freshScopedInventory();
  state.terminalAuthorizationRevision++;
  for (const agentId of state.enabledAgents) coordination.revoke({ agentId });
  const previousProject = state.projectRoot;
  setProject(project);
  const record = durableWorkspaceRecord();
  state.workspaceGeneration = activeWorkspaceGeneration(currentWorkspace());
  if (previousProject !== state.projectRoot) {
    state.nativeTelemetryActivationEpoch = crypto.randomUUID();
    nativeTelemetry.invalidateProject(previousProject);
  }
  state.rememberedAgents = record.grants;
  state.rememberEnabledAgents = record.policy === 'on' && record.revoked !== true;
  state.rememberedEnablementSessionOptIn = state.rememberEnabledAgents;
  state.enablementRestore = restoreWorkspace(record, currentWorkspace(), state.rememberedEnablementSessionOptIn, {}, observation);
  invalidateReplacedRegistrations(state.enablementRestore.details);
  state.enabledAgents = state.enablementRestore.enabledAgents;
  state.rememberedAuthorizedAgents = [...state.enabledAgents];
  state.ephemeralAuthorizedAgents = [];
  state.ephemeralAuthorizationGrants = [];
  state.sessionAuthorization = null;
}
const initialWorkspace = currentWorkspace();
const currentBrowserWorkerWorkspace = () => browserFeed.workspaceId(state.projectRoot);
const initialRecord = workspaceRecord(initialWorkspace);
state.workspaceGeneration = activeWorkspaceGeneration(initialWorkspace);
if (managedLaunch.handoff) state.rememberEnabledAgents = initialRecord.policy === 'on' && initialRecord.revoked !== true && managedLaunch.handoff.settings.rememberedEnablementSessionOptIn;
state.rememberedEnablementSessionOptIn = state.rememberEnabledAgents === true;
if (state.rememberEnabledAgents) {
  state.rememberedAgents = initialRecord.grants;
  state.enablementRestore = restoreWorkspace(initialRecord, initialWorkspace, state.rememberedEnablementSessionOptIn, {}, { panes: [], complete: false, observedAt: Date.now(), error: "initial_observation_pending" });
  invalidateReplacedRegistrations(state.enablementRestore.details);
  state.enabledAgents = state.enablementRestore.enabledAgents;
  state.rememberedAuthorizedAgents = [...state.enabledAgents];
  state.ephemeralAuthorizedAgents = [];
  state.ephemeralAuthorizationGrants = [];
  state.sessionAuthorization = null;
} else {
  state.enablementRestore = restoreWorkspace(initialRecord, initialWorkspace, false);
}
// Plan 15 reporting: default-off proof and writer wiring. Read-only tracker
// discovery is an explicit human-owned opt-in (`reportingTracker.probe_enabled`)
// and never runs while reporting is disabled or unprobed, so a default
// installation performs no tracker access whatsoever. Proof, tracker path and
// writer construction stay server-owned: no wire request can select a tracker,
// executable, destination, budget or authorization. Declared capabilities alone
// never make a write available - the adapter still requires a fresh verified
// proof and the exact external acceptance gate remains unpassed.
const REPORTING_PROOF_REFRESH_MS = 15000;
const reportingProof = createGithubIssueProof({ getPolicy: loadIssueReportingPolicy });
const reportingDiscoveryAllowed = () => {
  const policy = loadIssueReportingPolicy();
  return policy.enabled === true && policy.probeEnabled === true;
};
async function refreshReportingProof() {
  if (!reportingDiscoveryAllowed()) { reportingProof.invalidate(); return null; }
  try { return await reportingProof.refresh(); }
  catch { reportingProof.invalidate(); return null; }
}
const reportingProofTimer = setInterval(refreshReportingProof, REPORTING_PROOF_REFRESH_MS);
reportingProofTimer.unref();
if (reportingDiscoveryAllowed()) void refreshReportingProof();
const reportingStore = createIssueReportStore();
const issueReporting = createIssueReportingRuntime({
  getPolicy: loadIssueReportingPolicy,
  getState: () => ({ ...state, workspace: currentWorkspace(), workspaceActivation: state.nativeTelemetryActivationEpoch }),
  // Fresh, in-process read-only proof. Availability stays false until a
  // successful bounded discovery refresh proves the current capability.
  getProof: policy => reportingProof.get(policy),
  createService: spec => createGithubIssueReportService({ ...spec,
    store: reportingStore, gh_path: loadIssueReportingPolicy().ghPath,
    // The writer is bound to the same short-lived proof the capability surface
    // reports: same current policy revision, same fixed executable, unexpired.
    get_proof: policy => reportingProof.get(policy) }),
  readReceipt: ({ operation_id, scope }) => {
    const record = reportingStore.getReport(operation_id, scope);
    return { operation_id: record.id, state: record.public_state || record.state, kind: record.report_kind,
      receipts: record.receipts, verified_issue: record.verified_issue, native_issue_type: record.native_issue_type,
      canonical_labels: record.canonical_labels, verified_labels: record.verified_labels, fingerprint: record.fingerprint,
      search_complete: record.search_complete, reason: record.reason,
      receipt_timestamp: Number.isSafeInteger(record.updated_ms) ? new Date(record.updated_ms).toISOString() : null };
  }
});
let activeRequestCount = 0;
const serverRestart = createServerRestart({ launch: managedLaunch, state, port: PORT, token: TOKEN,
  hasOwnedTunnel: require('./lib/tunnel').hasOwnedTunnel,
  effectiveSettings: () => ({ ...managedSettings(state), supervisorRuntimeEnabled: state.supervisorRuntimeEnabled === true && supervisorRuntime?.ownsRunningControl() === true }),
  findTunnel: query => findTunnel({ ...query, prune: false }),
  activeRequests: () => activeRequestCount,
  busy: () => Boolean(supervisorRuntime?.inFlight) || [...jobs.values()].some(job => !job.finishedAt),
  shutdown: exitCode => shutdown(exitCode)
});
if (managedLaunch.handoff) {
  // A kept endpoint is checked again by the replacement before it listens.
  // Never silently generate a new public URL after an accepted restart.
  const verified = serverRestart.endpoint();
  if (JSON.stringify(verified) !== JSON.stringify(managedLaunch.handoff.tunnel)) throw new Error('managed restart endpoint changed');
}
const TOOLS = createTools(state, activateProject, ZELLIJ, { issueReporting, serverRestart });
function reconcileRememberedWorkspace(observation) {
  const priorAuthority = JSON.stringify([state.enabledAgents, state.rememberedEnablementSessionOptIn, state.workspaceGeneration]);
  try {
  const workspace = currentWorkspace();
  const record = durableWorkspaceRecord(workspace);
  const config = loadConfig();
  const records = config.rememberedAgentWorkspaces && typeof config.rememberedAgentWorkspaces === 'object' && !Array.isArray(config.rememberedAgentWorkspaces) ? config.rememberedAgentWorkspaces : {};
  const rememberedRecordExists = Object.prototype.hasOwnProperty.call(records, workspace);
  state.rememberedAgents = Array.isArray(record.grants) ? record.grants : [];
  const durableOptIn = record.policy === 'on' && record.revoked !== true;
  state.rememberEnabledAgents = durableOptIn;
  state.workspaceGeneration = activeWorkspaceGeneration(workspace);
  const ephemeral = new Set(state.ephemeralAuthorizedAgents || []);
  // A record written by another process is a preference, not permission for
  // this process to change its live authorization. Only an explicit local
  // opt-in (or startup/workspace activation) may enable remembered grants.
  const sessionReport = state.ephemeralAuthorizationGrants?.length && ZELLIJ.available
    ? ZELLIJ.verifySessionAuthorizations(state.ephemeralAuthorizationGrants, observation)
    : { complete: true, evidence: 'no_session_grants', observed_at: null, retained: [...ephemeral], details: [] };
  if (state.rememberedEnablementSessionOptIn !== true) {
    // A memory-only session keeps its human selections, but it is still worth
    // verifying identity read-only: an onboarding credential bound to a
    // verified-replaced instance must stop being presented as live.
    state.sessionAuthorization = { ...sessionReport, observed_at: sessionReport.observed_at ?? null };
    invalidateReplacedRegistrations(Array.isArray(sessionReport.details) ? sessionReport.details : []);
    state.enablementRestore = applyAuthorizationLayers(restoreWorkspace(record, workspace, false), { authorized: [...ephemeral], sessionAuthorized: [...ephemeral], restored: [] });
    return;
  }
  const sessionIds = sessionReport.complete ? new Set(sessionReport.retained) : ephemeral;
  state.sessionAuthorization = { ...sessionReport, observed_at: sessionReport.observed_at ?? null };
  if (!durableOptIn) {
    state.rememberedAuthorizedAgents = [];
    const authorizationRevoked = record.revoked === true;
    state.enabledAgents = authorizationRevoked ? [] : [...sessionIds];
    if (rememberedRecordExists || record.revoked === true) state.rememberedEnablementSessionOptIn = false;
    if (authorizationRevoked) { state.ephemeralAuthorizedAgents = []; state.ephemeralAuthorizationGrants = []; state.sessionAuthorization = { complete: true, evidence: 'durable_revocation', observed_at: null, retained: [], details: (state.sessionAuthorization?.details || []).map(item => ({ ...item, state: 'revoked', reason: 'external_durable_revocation', observed_at: null })) }; }
    state.enablementRestore = applyAuthorizationLayers(restoreWorkspace(record, workspace, false), { authorized: state.enabledAgents, sessionAuthorized: [...sessionIds], restored: [] });
    return;
  }
  if (!ZELLIJ.available) {
    state.rememberedAuthorizedAgents = [];
    state.enabledAgents = [...sessionIds];
    state.enablementRestore = {
      policy: 'on',
      enabledAgents: [],
      restored: 0,
      skipped: 'zellij_unavailable',
      present: unknownPresent('zellij_unavailable'),
      // Transport loss is observation uncertainty, not evidence of absence or
      // revocation: preferences survive and nothing is re-authorized.
      details: (Array.isArray(record.grants) ? record.grants : []).map(item => ({
        agent_id: item?.agent_id || null,
        state: 'observation_pending',
        reason: 'zellij_unavailable',
        source: 'remembered_grant',
        recorded_at: item?.observed_at || item?.revoked_at || null
      })),
      preferences: (Array.isArray(record.pending) ? record.pending : []).map(item => ({
        agent_id: item?.agent_id || null,
        state: 'observation_pending',
        reason: 'zellij_unavailable',
        source: 'remembered_preference',
        recorded_at: item?.observed_at || item?.revoked_at || null
      })),
      ...rememberedIdentity(record, workspace, { restored: [], authorized: [...sessionIds], sessionAuthorized: [...sessionIds], present: unknownPresent('zellij_unavailable') }),
      // No transport, no observation: `observed_at` stays null rather than
      // pretending something was seen now.
      observed_at: null,
      generated_at: new Date().toISOString()
    };
    return;
  }
  const report = restoreWorkspace(record, workspace, true, {}, observation);
  state.enablementRestore = report;
  // Preference rows are never evidence about a live process; only durable
  // grant decisions compared against the fresh inventory can change authority.
  const grantRows = (report.details || []).filter(item => item?.source !== 'remembered_preference');
  // A verified replacement of a granted pane invalidates the credential that
  // was bound to the previous process, not only the live enablement set.
  invalidateReplacedRegistrations([...(Array.isArray(sessionReport.details) ? sessionReport.details : []), ...grantRows]);
  // An incomplete inventory is observation uncertainty, not evidence that an
  // agent is still the granted process. Complete observations may restore an
  // exact grant or remove missing, revoked, or replaced agents; incomplete
  // observations restore nothing.
  const pending = grantRows.some(item => item.state === 'observation_pending');
  // An incomplete inventory cannot prove that the current pane is still the
  // granted process. Fail closed instead of preserving an authorization that
  // may refer to a revoked or replaced identity.
  const restored = pending ? [] : report.enabledAgents;
  state.rememberedAuthorizedAgents = restored;
  state.enabledAgents = [...new Set([...sessionIds, ...restored])];
  // The published report separates live authorization from the two ways it can
  // arise: this session's human selection and a restored remembered grant.
  applyAuthorizationLayers(report, { authorized: state.enabledAgents, sessionAuthorized: [...sessionIds], restored });
  // Keep the source sets bounded to the live authorization set.
  state.ephemeralAuthorizedAgents = [...sessionIds].filter(agentId => state.enabledAgents.includes(agentId));
  } finally {
    if (priorAuthority !== JSON.stringify([state.enabledAgents, state.rememberedEnablementSessionOptIn, state.workspaceGeneration])) state.terminalAuthorizationRevision++;
  }
}
let reconciliationInFlight = null;
function refreshRememberedWorkspace() {
  if (state.restartPending) return Promise.resolve();
  if (reconciliationInFlight) return reconciliationInFlight;
  const scope = currentWorkspace();
  // Do not publish an observation over a concurrent local selection or
  // project change. Durable revocation is reread by reconciliation.
  const signature = () => JSON.stringify([currentWorkspace(), state.workspaceGeneration, state.terminalAuthorizationRevision,
    state.rememberedEnablementSessionOptIn, state.ephemeralAuthorizationGrants, state.rememberedAgentWorkspaces[scope]]);
  const before = signature();
  const durableBefore = JSON.stringify(loadConfig().rememberedAgentWorkspaces?.[scope] ?? null);
  reconciliationInFlight = ZELLIJ.refreshInventory().then(observation => {
    if (!state.restartPending && before === signature()) {
      // A newer durable policy must not acquire authorization from an
      // inventory started under the previous policy. Still apply revocation.
      const unchanged = durableBefore === JSON.stringify(loadConfig().rememberedAgentWorkspaces?.[scope] ?? null);
      reconcileRememberedWorkspace(unchanged ? observation : {
        panes: [], complete: false, observedAt: Date.now(), error: 'durable_policy_changed'
      });
    }
  }).catch(() => logEvent('warn', 'agent_reconciliation_failed', { category: 'inventory_unavailable' }))
    .finally(() => { reconciliationInFlight = null; });
  return reconciliationInFlight;
}
const rememberedReconciliationTimer = setInterval(() => { void refreshRememberedWorkspace(); }, 5000);
rememberedReconciliationTimer.unref?.();
let contextRecoveryCache = null;
let contextRecoveryInFlight = null;
const CONTEXT_RECOVERY_CACHE_MS = 1500;

async function contextRecoverySnapshot(agentId = null) {
  const enabled = Array.isArray(state.enabledAgents) ? [...state.enabledAgents] : [];
  const key = JSON.stringify({ enabled, agentId: agentId || null });
  const now = Date.now();
  if (contextRecoveryCache?.key === key && now - contextRecoveryCache.at < CONTEXT_RECOVERY_CACHE_MS) {
    return { ...contextRecoveryCache.data, observation_state: 'fresh', source: 'cached_status' };
  }
  if (contextRecoveryInFlight?.key === key) return contextRecoveryInFlight.promise;
  const promise = ZELLIJ.statusSnapshot(enabled, agentId).then(status => {
    const data = { mode: 'suggest', observation_state: 'fresh', source: 'current_status', observed_at: new Date().toISOString(), agents: status.agents || [] };
    contextRecoveryCache = { key, at: Date.now(), data };
    return data;
  }).catch(error => {
    if (contextRecoveryCache?.key === key) return { ...contextRecoveryCache.data, observation_state: 'stale', source: 'stale_status', error: 'status_observation_failed' };
    return { mode: 'suggest', observation_state: 'unavailable', source: 'status_unavailable', observed_at: new Date().toISOString(), agents: [], error: 'status_observation_failed' };
  }).finally(() => { contextRecoveryInFlight = null; });
  contextRecoveryInFlight = { key, promise };
  return promise;
}

/**
 * Build the bounded delivery-retention diagnostic block for operator surfaces.
 *
 * Counts, caps, pressure state and refusal reason codes only: never instruction
 * text, storage paths, request identifiers or pane identity.
 *
 * @returns {object} Diagnostics, or an unavailable marker when the assembled
 *   transport exposes no delivery journal.
 */
function deliveryRetentionDiagnostics() {
  if (typeof ZELLIJ.retentionDiagnostics !== 'function') {
    return { version: 1, present: false, pressure: 'transport_unavailable' };
  }
  return ZELLIJ.retentionDiagnostics();
}

const server = http.createServer((req, res) => {
  // Do not admit any new work between accepting a restart and shutting
  // down. In-flight handlers are counted to completion even if a client
  // disconnects before its tool finishes.
  if (state.restartPending) return sendJson(res, 503, { error: 'server_restart_pending' });
  activeRequestCount++;
  handleHttpRequest(req, res).catch(() => {
    if (!res.headersSent) sendJson(res, 500, { error: 'request_failed' });
    else res.end();
  }).finally(() => { activeRequestCount--; });
});
function flushRestartSse(stream, data) {
  return new Promise(resolve => {
    let settled = false;
    const finish = ok => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      stream.off('close', closed);
      resolve(ok);
    };
    const closed = () => finish(false);
    const timer = setTimeout(closed, 1500);
    stream.once('close', closed);
    try {
      if (stream.destroyed || stream.writableEnded) return finish(false);
      stream.write(data, error => finish(!error));
    } catch { finish(false); }
  });
}
async function handleHttpRequest(req, res) {
  const url = new URL(req.url, 'http://127.0.0.1');
  const requestPath = url.pathname.replace(/^\/mcp\/[^/]+$/, '/mcp/:token');
  logEvent('info', 'http_request', { method: req.method, route: requestPath });

  // Token-in-path form: /mcp/<token> (one-paste link, no '?' for strict URL fields)
  const pathTokenMatch = url.pathname.match(/^\/mcp\/([^/]+)$/);
  if (pathTokenMatch) {
    req._pathToken = decodeURIComponent(pathTokenMatch[1]);
    url.pathname = '/mcp';
  }
  const browserToken = req.headers.authorization?.startsWith('Bearer ') ? req.headers.authorization.slice(7) : '';
  const browserRoute = (url.pathname === '/browser/completions' && req.method === 'GET');
  const browserWorkerRoute = url.pathname.startsWith('/browser/worker/') || url.pathname.startsWith('/api/browser-worker/');
  let browserPrincipal = null;
  let browserWorkerPrincipal = null;
  let browserAuthStoreError = false;
  if (browserToken) {
    try { browserPrincipal = browserFeed.authenticate(browserToken, state); } catch { browserAuthStoreError = true; }
    try {
      const authenticatedWorker = browserWorker.authenticate(browserToken, state, { projectRoot: state.projectRoot, workspaceId: currentBrowserWorkerWorkspace() });
      if (authenticatedWorker) {
        browserWorkerPrincipal = { ...authenticatedWorker, role: 'browser_worker' };
        // Keep the raw credential request-local and non-enumerable. Tool
        // outputs, logs and structured MCP results must not expose it.
        Object.defineProperty(browserWorkerPrincipal, 'token', { value: browserToken, enumerable: false, configurable: false, writable: false });
      }
    } catch { browserAuthStoreError = true; }
  }
  if (browserPrincipal && !browserRoute) return sendJson(res, 403, { error: 'browser_observer_endpoint_only' });
  // A provisioned browser worker may use either the extension HTTP bridge or
  // the worker-role MCP facade. The bearer token is the credential for both
  // paths; it is never accepted as a tool argument or returned in MCP data.
  if (browserWorkerPrincipal && !browserWorkerRoute && url.pathname !== '/mcp') return sendJson(res, 403, { error: 'browser_worker_endpoint_only' });
  const requestCredential = bearerOf(req, url);
  const legacySessionId = url.searchParams.get('sessionId');
  const legacyPost = url.pathname === '/messages' ||
    (url.pathname === '/mcp' && req.method === 'POST' && legacySessionId !== null);
  let principal;
  if (legacyPost) {
    principal = !browserPrincipal && !browserWorkerPrincipal && sseSessions.has(legacySessionId)
      ? await sseAuthority.authorizeAsync({ id: legacySessionId, credential: requestCredential, endpoint: url.pathname, method: req.method })
      : null;
    if (!principal) return sendJson(res, 401, { error: 'Unauthorized' });
  } else {
    principal = browserPrincipal || browserWorkerPrincipal || await authenticateCoordinationPrincipalAsync(requestCredential);
  }

  // Keep the originating bearer and the derived SSE token inside this
  // request closure only. No tool arguments or exposed principal carry it.
  const reportingPrincipalKey = value => value ? JSON.stringify([value.role, value.principal_id,
    value.agent_instance_id || null, value.agent_id || null, value.session_id || null,
    value.session_generation ?? null, value.project_root || null]) : null;
  const initialReportingPrincipalKey = reportingPrincipalKey(principal);
  let restartReplyCommitted = false;
  const executionContext = {
    singleRestartCall: false,
    onResponseFinished: (finished, aborted) => {
      res.once('finish', () => setImmediate(() => restartReplyCommitted ? finished() : aborted()));
      res.once('close', () => { if (!res.writableFinished) aborted(); });
      if (res.destroyed && !res.writableFinished) aborted();
    },
    reauthenticateAsync: async () => {
      if (!initialReportingPrincipalKey || !['supervisor', 'agent'].includes(principal?.role)) return null;
      const fresh = legacyPost
        ? (sseSessions.has(legacySessionId) ? await sseAuthority.authorizeAsync({ id: legacySessionId, credential: requestCredential, endpoint: url.pathname, method: req.method }) : null)
        : await authenticateCoordinationPrincipalAsync(requestCredential);
      return fresh && reportingPrincipalKey(fresh) === initialReportingPrincipalKey ? fresh : null;
    },
    reauthenticate: () => {
    if (!initialReportingPrincipalKey || !['supervisor', 'agent'].includes(principal?.role)) return null;
    const fresh = legacyPost
      ? (sseSessions.has(legacySessionId) ? sseAuthority.authorize({ id: legacySessionId, credential: requestCredential, endpoint: url.pathname, method: req.method }) : null)
      : authenticateCoordinationPrincipal(requestCredential);
    return fresh && reportingPrincipalKey(fresh) === initialReportingPrincipalKey ? fresh : null;
  } };

  // Browser-to-localhost hardening: block Private Network Access preflights,
  // DNS-rebinding Host headers, and cross-site form/fetch posts to loopback.
  if (req.headers['access-control-request-private-network'] === 'true') {
    logEvent('warn', 'http_rejected', { method: req.method, route: requestPath, reason: 'private_network_preflight' });
    res.writeHead(403);
    return res.end();
  }
  if (!hostAllowed(req, PORT, state.publicUrl)) {
    logEvent('warn', 'http_rejected', { method: req.method, route: requestPath, reason: 'host_not_allowed' });
    res.writeHead(403);
    return res.end();
  }
  if (isLoopbackHost(req.headers.host, PORT) && req.method !== 'GET' && req.method !== 'HEAD' && req.headers['sec-fetch-site'] === 'cross-site') {
    res.writeHead(403);
    return res.end();
  }

  // CORS only where web MCP clients need it — never on /oauth/* or /api/*,
  // and never a reflected origin (that let any website read responses).
  const corsPath = url.pathname === '/mcp' || url.pathname === '/sse' || url.pathname === '/messages' || url.pathname.startsWith('/.well-known/');
  if (corsPath) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS, DELETE, HEAD');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, Mcp-Session-Id, x-easy-mcp-token, mcp-protocol-version, mcp-method, mcp-name, *');
    res.setHeader('Access-Control-Expose-Headers', 'Mcp-Session-Id, *');
    res.setHeader('Access-Control-Max-Age', '86400');
  }
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    return res.end();
  }

  try {
    const nativeHandled = await handleNativeTelemetry(req, res, {
      store: nativeTelemetry,
      projectRoot: () => state.projectRoot,
      workspaceGeneration: () => state.nativeTelemetryActivationEpoch,
      loopback: isLoopbackHost(req.headers.host, PORT),
      localTransport: localSocket(req),
      enabled: () => state.nativeTelemetryEnabled === true,
      adminAuthorized: () => isLocalAdminRequest(req, PORT) && safeEqual(req.headers['x-easy-mcp-admin'] || '', ADMIN_SECRET),
      bindingForAgent
    });
    if (nativeHandled) return;

    if (url.pathname === '/api/browser-worker/revoke' && req.method === 'POST') {
      if (state.browserWorkerBridgeEnabled !== true || !isLocalAdminRequest(req, PORT) || !safeEqual(req.headers['x-easy-mcp-admin'] || '', ADMIN_SECRET)) return sendJson(res, 503, { error: 'browser_worker_bridge_unavailable' });
      try { const body = JSON.parse(await readBody(req) || '{}'); return sendJson(res, 200, { success: true, ...browserWorker.revoke({ state, projectRoot: state.projectRoot, workspaceId: currentBrowserWorkerWorkspace(), workerId: body.worker_id }) }); } catch (error) { return sendJson(res, 400, { error: error.message }); }
    }
    if (url.pathname === '/api/browser-worker/review' && req.method === 'POST') {
      if (state.browserWorkerBridgeEnabled !== true || !isLocalAdminRequest(req, PORT) || !safeEqual(req.headers['x-easy-mcp-admin'] || '', ADMIN_SECRET)) return sendJson(res, 503, { error: 'browser_worker_bridge_unavailable' });
      try { const body = JSON.parse(await readBody(req) || '{}'); return sendJson(res, 200, { success: true, ...browserWorker.review({ state, projectRoot: state.projectRoot, workspaceId: currentBrowserWorkerWorkspace(), assignmentId: body.assignment_id, attemptId: body.attempt_id, target: body.target, outcome: body.outcome, evidence: body.evidence }) }); } catch (error) { return sendJson(res, 400, { error: error.message }); }
    }
    if (url.pathname === '/api/browser-worker/provision' || url.pathname === '/api/browser-worker/assign' || url.pathname === '/api/browser-worker/continue') {
      if (state.browserWorkerBridgeEnabled !== true || !isLocalAdminRequest(req, PORT) || !safeEqual(req.headers['x-easy-mcp-admin'] || '', ADMIN_SECRET)) return sendJson(res, 503, { error: 'browser_worker_bridge_unavailable' });
      try {
        const body = JSON.parse(await readBody(req) || '{}');
        if (url.pathname.endsWith('/provision')) return sendJson(res, 200, { success: true, ...browserWorker.provision({ state, projectRoot: state.projectRoot, workspaceId: currentBrowserWorkerWorkspace(), workerId: body.worker_id }) });
        const value = url.pathname.endsWith('/continue')
          ? browserWorker.continueAssignment({ state, projectRoot: state.projectRoot, workspaceId: currentBrowserWorkerWorkspace(), parentAssignmentId: body.parent_assignment_id, parentAttemptId: body.parent_attempt_id, parentTarget: body.parent_target, workerId: body.worker_id, assignmentId: body.assignment_id, taskId: body.task_id, attemptId: body.attempt_id, target: body.target, payload: body.payload })
          : browserWorker.publish({ state, projectRoot: state.projectRoot, workspaceId: currentBrowserWorkerWorkspace(), workerId: body.worker_id, assignmentId: body.assignment_id, taskId: body.task_id, attemptId: body.attempt_id, target: body.target, payload: body.payload });
        return sendJson(res, 200, { success: true, ...value });
      } catch (error) { return sendJson(res, 400, { error: error.message }); }
    }
    if (url.pathname === '/api/browser-worker/wakeups' && req.method === 'GET') {
      if (state.browserWorkerBridgeEnabled !== true || !isLocalAdminRequest(req, PORT) || !safeEqual(req.headers['x-easy-mcp-admin'] || '', ADMIN_SECRET)) return sendJson(res, 503, { error: 'browser_worker_bridge_unavailable' });
      try { return sendJson(res, 200, browserWorker.wakeups({ state, projectRoot: state.projectRoot, workspaceId: currentBrowserWorkerWorkspace(), afterCursor: url.searchParams.get('after_cursor') ?? '0', limit: url.searchParams.get('limit') ?? '50' })); } catch (error) { return sendJson(res, 400, { error: error.message }); }
    }
    if (url.pathname === '/browser/worker/inbox' && req.method === 'GET') {
      if (state.browserWorkerBridgeEnabled !== true || !browserWorkerPrincipal) return sendJson(res, 401, { error: 'browser_worker_unauthorized' });
      try { return sendJson(res, 200, { protocol_version: 1, assignments: browserWorker.inbox({ principal: browserWorkerPrincipal }) }); } catch (error) { return sendJson(res, 400, { error: error.message }); }
    }
    if ((url.pathname === '/browser/worker/ack' || url.pathname === '/browser/worker/result') && req.method === 'POST') {
      if (state.browserWorkerBridgeEnabled !== true || !browserWorkerPrincipal) return sendJson(res, 401, { error: 'browser_worker_unauthorized' });
      try {
        const body = JSON.parse(await readBody(req) || '{}');
        const freshPrincipal = browserWorker.authenticate(browserToken, state, { projectRoot: state.projectRoot, workspaceId: currentBrowserWorkerWorkspace() });
        if (!freshPrincipal) return sendJson(res, 401, { error: 'browser_worker_unauthorized' });
        const expectedScope = freshPrincipal.scope;
        if (!body.scope || body.scope.server_id !== expectedScope.server_id || body.scope.workspace_id !== expectedScope.workspace_id || body.scope.worker_id !== freshPrincipal.worker_id) return sendJson(res, 400, { error: 'browser_worker_scope_mismatch' });
        const result = browserWorker.update({ principal: freshPrincipal, state, projectRoot: state.projectRoot, workspaceId: currentBrowserWorkerWorkspace(), token: browserToken, assignmentId: body.assignment_id, revision: body.revision, attemptId: body.attempt_id, target: body.target, kind: url.pathname.endsWith('/ack') ? 'ack' : 'result', outcome: body.outcome, summary: body.summary, result: body.result });
        return sendJson(res, 200, { success: true, ...result });
      } catch (error) { return sendJson(res, 400, { error: error.message }); }
    }

    if (url.pathname === '/browser/completions' && req.method === 'GET') {
      res.setHeader('Cache-Control', 'no-store');
      if (state.browserCompletionFeedEnabled !== true || !state.browserServerId) return sendJson(res, 503, { error: 'browser_completion_feed_unavailable' });
      if (browserAuthStoreError) return sendJson(res, 503, { error: 'browser_completion_feed_unavailable' });
      if (!browserPrincipal) return sendJson(res, 401, { error: 'browser_observer_unauthorized' });
      res.setHeader('Cache-Control', 'no-store');
      try {
        const feed = browserFeed.poll({ state, principal: browserPrincipal, projectRoot: state.projectRoot, afterCursor: url.searchParams.get('after_cursor') ?? '0', limit: Number(url.searchParams.get('limit') || 50) });
        return sendJson(res, 200, feed);
      } catch (err) {
        const status = err.message === 'browser_observer_scope_mismatch' ? 403 : ['browser_observer_invalid_cursor', 'browser_observer_invalid_limit', 'browser_observer_cursor_ahead'].includes(err.message) ? 400 : 503;
        return sendJson(res, status, { error: status === 403 ? 'browser_observer_scope_mismatch' : status === 400 ? err.message : ['browser_completion_feed_capacity', 'browser_completion_feed_identity_changed', 'browser_completion_feed_identity_unknown'].includes(err.message) ? err.message : 'browser_completion_feed_unavailable' });
      }
    }

    const isAdminRoute = url.pathname === '/' || url.pathname === '/dashboard' || url.pathname.startsWith('/api/');
    if (isAdminRoute) {
      // Dashboard control plane: local browser only — never through the
      // tunnel, never with an MCP/OAuth token.
      if (!isLocalAdminRequest(req, PORT)) return sendJson(res, 404, { error: 'Not found' });
      if (url.pathname.startsWith('/api/') && !safeEqual(req.headers['x-easy-mcp-admin'] || '', ADMIN_SECRET)) {
        return sendJson(res, 401, { error: 'Unauthorized' });
      }
    } else if (!isPublicPath(url.pathname) && !principal) {
      if (url.pathname === '/mcp') {
        const base = state.publicUrl || `http://${req.headers.host || '127.0.0.1:' + PORT}`;
        res.setHeader('WWW-Authenticate', `Bearer resource_metadata="${base}/.well-known/oauth-protected-resource"`);
      }
      return sendJson(res, 401, { error: 'Unauthorized' });
    }

    if (url.pathname === '/.well-known/oauth-authorization-server' || url.pathname === '/.well-known/openid-configuration') {
      const base = state.publicUrl || `http://${req.headers.host || '127.0.0.1:' + PORT}`;
      return handleOAuthConfig(req, res, base);
    }

    if (url.pathname === '/.well-known/oauth-protected-resource') {
      const base = state.publicUrl || `http://${req.headers.host || '127.0.0.1:' + PORT}`;
      return handleOAuthProtectedResource(req, res, base);
    }

    if (url.pathname.startsWith('/.well-known/oauth-protected-resource')) {
      const base = state.publicUrl || `http://${req.headers.host || '127.0.0.1:' + PORT}`;
      const suffix = url.pathname.slice('/.well-known/oauth-protected-resource'.length) || '/mcp';
      return handleOAuthProtectedResource(req, res, base, suffix);
    }

    if (url.pathname === '/oauth/register' && req.method === 'POST') {
      return handleOAuthRegister(req, res);
    }

    if (url.pathname === '/oauth/authorize') {
      const base = state.publicUrl || `http://${req.headers.host || '127.0.0.1:' + PORT}`;
      return handleOAuthAuthorize(req, res, url, base);
    }

    if (url.pathname === '/oauth/token' && req.method === 'POST') {
      return handleOAuthToken(req, res, TOKEN);
    }

    if (url.pathname === '/agent/register' && req.method === 'POST') {
      if (state.agentTaskReportingEnabled !== true) return sendJson(res, 503, { success: false, error: 'agent_task_reporting_unavailable' });
      try {
        const body = JSON.parse(await readBody(req, 256 * 1024) || '{}');
        const result = coordination.registerWithPairing(body);
        return sendJson(res, 200, result);
      } catch (err) {
        return sendJson(res, 400, { success: false, error: err.message });
      }
    }

    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/dashboard')) {
      // no-store: the page embeds a per-process admin secret; a cached copy
      // from a previous run would silently break every dashboard action.
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store' });
      return res.end(renderDashboardHtml(ADMIN_SECRET));
    }

    if (req.method === 'GET' && url.pathname === '/api/dashboard') {
      // The local owner feed can include command text. Do not cache it.
      res.setHeader('Cache-Control', 'no-store');
      return sendJson(res, 200, dashboardData({
        state,
        stats: getStats(),
        jobs,
        tools: TOOLS,
        sseSessions,
        port: PORT,
        token: TOKEN,
        version: VERSION,
        zellij: ZELLIJ,
        agentRegistrations: state.agentTaskReportingEnabled === true || state.nativeAgentInterfacesSupported === true ? coordination.listRegistrations() : []
      }));
    }

    if (req.method === 'GET' && url.pathname === '/api/browser-observer/options') {
      const verifiedOrigin = browserFeed.verifiedTunnelOrigin(state);
      const browserWorkspaceId = browserFeed.workspaceId(state.projectRoot);
      const scopedSubscriptions = browserFeed.listSubscriptions({ state, projectRoot: state.projectRoot });
      if (state.browserCompletionFeedEnabled !== true || !state.browserServerId) return sendJson(res, 200, { enabled: false, configured: state.browserCompletionFeedEnabled === true, server_id: state.browserServerId || null, workspace_id: browserWorkspaceId, project_root: state.projectRoot, verified_origin: verifiedOrigin, origin_requires_confirmation: !verifiedOrigin, enabled_agents: [], tasks: [], subscriptions: scopedSubscriptions });
      let tasks = [];
      try {
        tasks = listTaskStatuses(state.projectRoot).map(item => ({ task_id: item.task_id, agent_id: typeof item.agent_id === 'string' ? item.agent_id.slice(0, 120) : '', state: typeof item.state === 'string' ? item.state.slice(0, 40) : 'unknown', target: item.target && item.target.session_id && item.target.pane_identity ? { session_id: item.target.session_id, pane_identity: item.target.pane_identity } : null }));
      } catch {}
      return sendJson(res, 200, {
        enabled: state.browserCompletionFeedEnabled === true && Boolean(state.browserServerId),
        configured: state.browserCompletionFeedEnabled === true,
        server_id: state.browserServerId || null,
        workspace_id: browserWorkspaceId,
        project_root: state.projectRoot,
        verified_origin: verifiedOrigin,
        origin_requires_confirmation: !verifiedOrigin,
        enabled_agents: [],
        future_agent_monitoring: 'disabled_until_process_continuity_is_proven',
        tasks,
        subscriptions: scopedSubscriptions,
        restoration: { state: 'scoped_durable_subscriptions', server_id: state.browserServerId, workspace_id: browserWorkspaceId }
      });
    }

    if (req.method === 'GET' && url.pathname === '/api/status') {
      return sendJson(res, 200, {
        status: 'online',
        project: state.projectRoot,
        toolsCount: TOOLS.filter(t => !(state.disabledTools || []).includes(t.name)).length,
        sseSessions: sseSessions.size,
        uptimeSec: Math.floor((Date.now() - state.startedAt) / 1000),
        version: VERSION,
        serverGeneration: `${process.pid}-${state.startedAt}`,
        // Bounded delivery-retention diagnostics: counts and reason codes so a
        // stalled instruction-file sweep is visible without exposing any
        // instruction text, path or request identifier.
        delivery_retention: deliveryRetentionDiagnostics()
      });
    }

    if (req.method === 'GET' && url.pathname === '/api/agent-status') {
      const agentId = url.searchParams.get('agent_id') || null;
      const before = authorizationScope();
      const status = await ZELLIJ.statusSnapshot(state.enabledAgents, agentId);
      const agents = await Promise.all(status.agents.map(async agent => reconcileNativeObservation(agent, await state.nativeTelemetryForAgent(agent.agent_id))));
      if (before !== authorizationScope()) return sendJson(res, 409, { error: 'Agent authorization changed during status observation' });
      return sendJson(res, 200, {
        ...status,
        // The polled operator surface carries retention pressure too, so a
        // stalled instruction sweep is visible without reading server logs.
        delivery_retention: deliveryRetentionDiagnostics(),
        agents
      });
    }

    if (req.method === 'GET' && url.pathname === '/api/native-goals/capabilities') {
      const capabilities = typeof state.nativeGoalController?.capabilities === 'function'
        ? state.nativeGoalController.capabilities()
        : { supported: false, operations: [], reason: 'native_goal_interface_unavailable' };
      return sendJson(res, 200, { protocol_version: 1, ...capabilities, dispatch_policy: capabilities.supported ? 'explicit_capability_only' : 'disabled', terminal_fallback: false });
    }

    if (req.method === 'GET' && url.pathname === '/api/context-recovery') {
      const agentId = url.searchParams.get('agent_id') || null;
      return sendJson(res, 200, await contextRecoverySnapshot(agentId));
    }

    if (req.method === 'POST' && url.pathname === '/api/codex-model-prompt') {
      if (state.readOnly) return sendJson(res, 403, { success: false, error: 'server_read_only' });
      const body = JSON.parse(await readBody(req) || '{}');
      const policy = state.codexModelPromptPolicy;
      if (!['1', '2', '3'].includes(policy)) {
        return sendJson(res, 403, { success: false, error: 'model_prompt_policy_does_not_authorize_selection' });
      }
      if (body.confirm_visible_prompt !== true || body.agent_id == null) {
        return sendJson(res, 400, { success: false, error: 'explicit_visible_prompt_confirmation_required' });
      }
      if (typeof body.expected_occurrence !== 'string' || typeof body.expected_model !== 'string') {
        return sendJson(res, 400, { success: false, error: 'confirmed_prompt_identity_required' });
      }
      if (body.expected_option !== policy) {
        return sendJson(res, 409, { success: false, error: 'confirmed_policy_changed' });
      }
      try {
        const revision = state.terminalAuthorizationRevision;
        const result = await ZELLIJ.resolveCodexModelPrompt(
          body.agent_id,
          state.enabledAgents,
          policy,
          {
            confirmVisiblePrompt: true,
            expectedOccurrence: body.expected_occurrence,
            expectedModel: body.expected_model,
            expectedOption: body.expected_option,
            projectRoot: () => state.projectRoot,
            isAuthorized: () => !state.readOnly && state.terminalAuthorizationRevision === revision &&
              state.enabledAgents.includes(body.agent_id) &&
              state.codexModelPromptPolicy === body.expected_option
          }
        );
        return sendJson(res, 200, { success: true, result });
      } catch (error) {
        return sendJson(res, 409, { success: false, error: error.message });
      }
    }

    if (req.method === 'POST' && url.pathname === '/api/set-project') {
      const { path: p } = JSON.parse(await readBody(req) || '{}');
      try {
        await activateProject(p);
        return sendJson(res, 200, { success: true, project: state.projectRoot });
      } catch (err) {
        return sendJson(res, 400, { success: false, error: err.message });
      }
    }

    if (req.method === 'POST' && url.pathname === '/api/pick-folder') {
      const ac = new AbortController();
      req.on('close', () => { if (!res.writableEnded) ac.abort(); });
      const result = await pickFolderNative({ signal: ac.signal });
      if (result.status === 'ok') {
        try {
          await activateProject(result.path);
          return sendJson(res, 200, { success: true, status: 'ok', project: state.projectRoot });
        } catch (err) {
          return sendJson(res, 400, { success: false, status: 'error', error: err.message });
        }
      }
      return sendJson(res, 200, { success: false, status: result.status, error: result.error || null });
    }

    if (req.method === 'POST' && url.pathname === '/api/set-tunnel') {
      const { mode } = JSON.parse(await readBody(req) || '{}');
      try {
        await setTunnel(mode, PORT, TOKEN, state);
        return sendJson(res, 200, {
          success: !state.tunnelError,
          tunnelMode: state.tunnelMode,
          publicUrl: state.publicUrl || null,
          error: state.tunnelError || null
        });
      } catch (err) {
        return sendJson(res, 200, { success: false, tunnelMode: state.tunnelMode, error: err.message });
      }
    }

    if (req.method === 'POST' && url.pathname === '/api/set-public-url') {
      const { url: u } = JSON.parse(await readBody(req) || '{}');
      const clean = String(u || '').trim().replace(/\/+$/, '');
      if (!/^https:\/\//.test(clean)) return sendJson(res, 400, { success: false, error: 'url must be https://...' });
      state.publicMcpUrl = '';
      try {
        const parsed = new URL(clean);
        if (parsed.pathname === '/mcp' || parsed.pathname.startsWith('/mcp/')) {
          state.publicMcpUrl = clean;
          state.publicUrl = parsed.origin;
        } else state.publicUrl = clean;
      } catch { state.publicUrl = clean; }
      state.tunnelMode = 'custom';
      return sendJson(res, 200, { success: true, publicUrl: state.publicUrl });
    }

    if (req.method === 'GET' && url.pathname === '/api/settings') {
      return sendJson(res, 200, {
        readOnly: state.readOnly,
        disableShell: state.disableShell,
        gitCommitEnabled: state.gitCommitEnabled,
        gitCommitSupported: state.gitCommitSupported,
        agentTaskReportingEnabled: state.agentTaskReportingEnabled,
        nativeAgentInterfacesSupported: state.nativeAgentInterfacesSupported === true,
        allowUnknownReadiness: state.allowUnknownReadiness === true,
        showToolArgumentPreviews: state.showToolArgumentPreviews !== false,
        skipJail: state.skipJail,
        disabledTools: state.disabledTools,
        enabledAgents: state.enabledAgents,
        sessionOnlyAgents: state.sessionAuthorization?.details?.filter(item => item.state === 'session_only').map(item => item.agent_id) || [],
        sessionAuthorization: state.sessionAuthorization,
        rememberEnabledAgents: state.rememberEnabledAgents,
        rememberedEnablementSessionOptIn: state.rememberedEnablementSessionOptIn === true,
        installationId: state.installationId,
        workspaceId: currentWorkspace(),
        codexModelPromptPolicy: state.codexModelPromptPolicy,
        enablementRestore: state.enablementRestore,
        zellij: ZELLIJ.snapshot({ displayOnly: true, enabledAgents: state.enabledAgents }),
        agentOnboarding: { policy: state.agentOnboardingPolicy, task_reporting_supported: state.agentTaskReportingEnabled === true, native_interfaces_supported: state.nativeAgentInterfacesSupported === true, registrations: state.agentTaskReportingEnabled === true || state.nativeAgentInterfacesSupported === true ? coordination.listRegistrations() : [] }
      });
    }

    if (req.method === 'GET' && url.pathname === '/api/agent-onboarding') {
      return sendJson(res, 200, { policy: state.agentOnboardingPolicy, task_reporting_supported: state.agentTaskReportingEnabled === true, native_interfaces_supported: state.nativeAgentInterfacesSupported === true, default: 'terminal_only', manual_configuration: state.agentTaskReportingEnabled === true ? 'Task-role pairing is explicit and scoped; native goal/telemetry control remains unavailable. Easy MCP does not install packages or edit persistent client configuration automatically.' : state.nativeAgentInterfacesSupported === true ? 'Pairing is explicit and scoped. Easy MCP does not install packages or edit persistent client configuration automatically.' : 'Task-role and native pairing, registration, credentials, reporting, and observer feeds are unavailable until explicitly enabled.', registrations: state.agentTaskReportingEnabled === true || state.nativeAgentInterfacesSupported === true ? coordination.listRegistrations() : [] });
    }

    if (req.method === 'POST' && url.pathname === '/api/browser-observer/provision') {
      try {
        res.setHeader('Cache-Control', 'no-store');
        const body = JSON.parse(await readBody(req) || '{}');
        const observation = body.scope?.agent_bindings ? await freshScopedInventory() : null;
        const configuration = browserFeed.provisionConnection({ state, projectRoot: state.projectRoot, scope: body.scope || {}, origin: body.origin || '', originConfirmed: body.origin_confirmed === true,
          validateTarget: binding => {
            if (!observation?.complete) throw new Error('browser_observer_target_validation_unavailable');
            return ZELLIJ.authorizationTarget(binding.agent_id, state.enabledAgents, observation);
          } });
        return sendJson(res, 200, { success: true, configuration });
      } catch (err) { return sendJson(res, ['browser_completion_feed_unavailable', 'browser_observer_capacity', 'browser_observer_target_validation_unavailable'].includes(err.message) ? 503 : 400, { success: false, error: err.message }); }
    }

    if (req.method === 'POST' && url.pathname === '/api/browser-observer/revoke') {
      try {
        const body = JSON.parse(await readBody(req) || '{}');
        return sendJson(res, 200, browserFeed.revoke({ state, subscriptionId: body.subscription_id }));
      } catch (err) { return sendJson(res, err.message === 'browser_completion_feed_unavailable' ? 503 : 400, { success: false, error: err.message }); }
    }

    if (req.method === 'POST' && url.pathname === '/api/agent-pairing') {
      if (state.nativeAgentInterfacesSupported !== true) return sendJson(res, 503, { success: false, error: 'native_agent_interfaces_unavailable' });
      const body = JSON.parse(await readBody(req) || '{}');
      if (body.role === 'agent' && !state.enabledAgents.includes(body.agent_id)) return sendJson(res, 400, { success: false, error: 'Agent must be enabled in the TUI before pairing' });
      if (body.project_root && realpathOrAncestor(body.project_root) !== realpathOrAncestor(state.projectRoot)) return sendJson(res, 400, { success: false, error: 'Pairing project must be the active project' });
      try {
        const target = body.role === 'agent' ? ZELLIJ.authorizationTarget(body.agent_id, state.enabledAgents, await freshScopedInventory()) : null;
        if (state.nativeAgentInterfacesSupported !== true) throw new Error('native agent interfaces unavailable');
        return sendJson(res, 200, { success: true, ...coordination.createPairing({ role: body.role, agentId: body.agent_id, projectRoot: state.projectRoot, scopes: body.scopes, mode: body.mode || 'terminal_only', clientFamily: body.client_family, target }) });
      } catch (err) { return sendJson(res, 400, { success: false, error: err.message }); }
    }

    if (req.method === 'POST' && url.pathname === '/api/agent-task-pairing') {
      if (state.agentTaskReportingEnabled !== true) return sendJson(res, 503, { success: false, error: 'agent_task_reporting_unavailable' });
      const body = JSON.parse(await readBody(req) || '{}');
      if (!['agent', 'observer'].includes(body.role)) return sendJson(res, 400, { success: false, error: 'role must be agent or observer' });
      if (body.role === 'agent' && !state.enabledAgents.includes(body.agent_id)) return sendJson(res, 400, { success: false, error: 'Agent must be enabled in the TUI before pairing' });
      if (body.project_root && realpathOrAncestor(body.project_root) !== realpathOrAncestor(state.projectRoot)) return sendJson(res, 400, { success: false, error: 'Pairing project must be the active project' });
      try {
        const target = body.role === 'agent' ? ZELLIJ.authorizationTarget(body.agent_id, state.enabledAgents, await freshScopedInventory()) : null;
        if (state.agentTaskReportingEnabled !== true) throw new Error('task reporting unavailable');
        return sendJson(res, 200, { success: true, ...coordination.createPairing({ role: body.role, agentId: body.agent_id, projectRoot: state.projectRoot, scopes: body.scopes, mode: 'task_reporting', clientFamily: body.client_family, target }) });
      } catch (err) { return sendJson(res, 400, { success: false, error: err.message }); }
    }

    if (req.method === 'POST' && url.pathname === '/api/agent-revoke') {
      if (state.nativeAgentInterfacesSupported !== true && state.agentTaskReportingEnabled !== true) return sendJson(res, 503, { success: false, error: 'agent_task_reporting_unavailable' });
      const body = JSON.parse(await readBody(req) || '{}');
      return sendJson(res, 200, { success: true, ...coordination.revoke({ agentInstanceId: body.agent_instance_id, agentId: body.agent_id }) });
    }

    if (req.method === 'POST' && url.pathname === '/api/settings') {
      const body = JSON.parse(await readBody(req) || '{}');
      const needsObservation = Array.isArray(body.enabledAgents)
        ? body.enabledAgents.length > 0
        : body.rememberEnabledAgents === true && state.enabledAgents.length > 0;
      const beforeRecord = JSON.stringify(durableWorkspaceRecord(currentWorkspace()));
      let selectionObservation = { panes: [], complete: false, observedAt: Date.now(), error: 'no_positive_selection_observation' };
      if (needsObservation) {
        try { selectionObservation = await freshScopedInventory(); }
        catch { return sendJson(res, 409, { success: false, error: 'AGENT_AUTHORIZATION_CHANGED' }); }
        if (beforeRecord !== JSON.stringify(durableWorkspaceRecord(currentWorkspace()))) return sendJson(res, 409, { success: false, error: 'REMEMBERED_AGENT_REVISION_CONFLICT' });
        if (!selectionObservation.complete) {
          logEvent('warn', 'agent_selection_rejected', { reason: 'AGENT_INVENTORY_UNAVAILABLE' });
          return sendJson(res, 503, { success: false, error: 'AGENT_INVENTORY_UNAVAILABLE' });
        }
        if (Array.isArray(body.enabledAgents)) {
          const observed = new Set(selectionObservation.panes.map(pane => pane.agentId));
          const missing = body.enabledAgents.filter(id => typeof id !== 'string' || !observed.has(id));
          if (missing.length) {
            logEvent('warn', 'agent_selection_rejected', { reason: 'AGENT_NOT_OBSERVED', missing_count: missing.length });
            return sendJson(res, 409, { success: false, error: 'AGENT_NOT_OBSERVED' });
          }
        }
      }
      state.terminalAuthorizationRevision++;

      if (typeof body.readOnly === 'boolean') state.readOnly = body.readOnly;
      if (typeof body.disableShell === 'boolean') state.disableShell = body.disableShell;
      if (typeof body.gitCommitEnabled === 'boolean') {
        state.gitCommitEnabled = body.gitCommitEnabled;
        saveConfig({ gitCommitEnabled: state.gitCommitEnabled });
      }
      if (typeof body.showToolArgumentPreviews === 'boolean') {
        state.showToolArgumentPreviews = body.showToolArgumentPreviews;
        saveConfig({ showToolArgumentPreviews: state.showToolArgumentPreviews });
      }
      if (typeof body.allowUnknownReadiness === 'boolean') {
        if (!saveConfig({ allowUnknownReadiness: body.allowUnknownReadiness })) return sendJson(res, 500, { success: false, error: 'unknown_readiness_policy_persistence_failed' });
        state.allowUnknownReadiness = body.allowUnknownReadiness;
      }
      if (typeof body.skipJail === 'boolean') state.skipJail = body.skipJail;
      if (body.codexModelPromptPolicy != null) {
        if (!POLICIES.has(String(body.codexModelPromptPolicy))) {
          return sendJson(res, 400, { success: false, error: 'invalid_codex_model_prompt_policy' });
        }
        const nextPolicy = normalizePolicy(body.codexModelPromptPolicy);
        if (!saveCodexModelPromptPolicy(nextPolicy)) {
          return sendJson(res, 500, { success: false, error: 'codex_model_prompt_policy_persistence_failed' });
        }
        state.codexModelPromptPolicy = nextPolicy;
      }
      if (Array.isArray(body.disabledTools)) {
        const names = new Set(TOOLS.filter(tool => !tool.agentTool).map(tool => tool.name));
        state.disabledTools = [...new Set(body.disabledTools.filter(name => typeof name === 'string' && names.has(name)))];
      }
      const workspace = currentWorkspace();
      const record = durableWorkspaceRecord(workspace);
      const rememberedMutationRequested = Array.isArray(body.enabledAgents) || typeof body.rememberEnabledAgents === 'boolean' || body.forgetRememberedAgents === true;
      if (rememberedMutationRequested) {
        // A durable remembered write may only come from the exact control it
        // was rendered for: same installation, same workspace, same revision.
        // A stale or foreign control is rejected without any mutation, so a
        // concurrent UI change or a copied request cannot overwrite a newer
        // durable decision.
        if (body.rememberedInstallation != null && String(body.rememberedInstallation) !== String(state.installationId)) {
          return sendJson(res, 409, { success: false, error: 'REMEMBERED_SCOPE_INSTALLATION_MISMATCH', installation_id: state.installationId, workspace_id: workspace, revision: record.revision });
        }
        if (body.rememberedWorkspace != null && String(body.rememberedWorkspace) !== String(workspace)) {
          return sendJson(res, 409, { success: false, error: 'REMEMBERED_SCOPE_WORKSPACE_MISMATCH', installation_id: state.installationId, workspace_id: workspace, revision: record.revision });
        }
        if (body.rememberedRevision !== undefined) {
          if (!Number.isSafeInteger(body.rememberedRevision) || body.rememberedRevision < 0) return sendJson(res, 400, { success: false, error: 'REMEMBERED_REVISION_INVALID' });
          if (body.rememberedRevision !== record.revision) return sendJson(res, 409, { success: false, error: 'REMEMBERED_AGENT_REVISION_CONFLICT', reason: 'stale_client_revision', revision: record.revision, installation_id: state.installationId, workspace_id: workspace });
        }
      }
      const selectionChanged = Array.isArray(body.enabledAgents);
      const rememberChanged = typeof body.rememberEnabledAgents === 'boolean';
      const forgetRequested = body.forgetRememberedAgents === true;
      const previousEnabled = new Set(state.enabledAgents);
      let nextEnabled = state.enabledAgents;
      if (Array.isArray(body.enabledAgents)) {
        nextEnabled = body.enabledAgents.length ? ZELLIJ.validEnabledAgents(body.enabledAgents, { fresh: true, observation: selectionObservation }) : [];
      }
      const sessionGrants = selectionChanged ? ZELLIJ.rememberedAgentGrants(nextEnabled, workspace, selectionObservation) : (state.ephemeralAuthorizationGrants || []);
      const nextPolicy = rememberChanged ? body.rememberEnabledAgents : (record.policy === 'on' && !record.revoked);
      const hadRememberedPolicy = record.policy === 'on' && record.revoked !== true;
      const observedAt = new Date().toISOString();
      let nextGrants = record.grants;
      let nextPending = record.pending;
      if (selectionChanged && nextPolicy) {
        const fresh = new Map(ZELLIJ.rememberedAgentGrants(nextEnabled, workspace, selectionObservation).map(grant => [grant.agent_id, grant]));
        // Do not block the local TUI settings request on a synchronous Zellij
        // inventory. Fresh target validation happens before each delivery;
        // this mutation only reconciles the asynchronously maintained list.
        const desired = new Map();
        for (const grant of record.grants) if (nextEnabled.includes(grant?.agent_id)) desired.set(grant.agent_id, grant);
        for (const agentId of nextEnabled) if (fresh.has(agentId) && restorableRememberedGrant(fresh.get(agentId), workspace)) desired.set(agentId, fresh.get(agentId));
        // A human deselection revokes the durable authorization but keeps the
        // non-authorizing preference so the operator can rebind explicitly.
        const remembered = new Map([...record.grants, ...record.pending].filter(item => item?.agent_id).map(item => [item.agent_id, item]));
        const preferences = new Map();
        for (const grant of fresh.values()) {
          if (!restorableRememberedGrant(grant, workspace)) preferences.set(grant.agent_id, { ...grant, pending_reason: 'identity_not_restorable' });
        }
        for (const [agentId, previous] of remembered) {
          if (desired.has(agentId) || preferences.has(agentId)) continue;
          preferences.set(agentId, nextEnabled.includes(agentId)
            ? { ...previous, pending_reason: 'not_currently_observed' }
            : { ...previous, pending_reason: 'human_deselected', revoked_at: observedAt });
        }
        nextGrants = [...desired.values()];
        nextPending = [...preferences.values()];
      } else if (rememberChanged && nextPolicy) {
        const observed = ZELLIJ.rememberedAgentGrants(nextEnabled, workspace, selectionObservation);
        const fresh = observed.filter(grant => restorableRememberedGrant(grant, workspace));
        const desired = new Map(record.grants.map(grant => [grant.agent_id, grant]));
        for (const grant of fresh) desired.set(grant.agent_id, grant);
        const preferences = new Map();
        for (const grant of observed) if (!restorableRememberedGrant(grant, workspace)) preferences.set(grant.agent_id, { ...grant, pending_reason: 'identity_not_restorable' });
        for (const previous of [...record.grants, ...record.pending]) {
          if (previous?.agent_id && !desired.has(previous.agent_id) && !preferences.has(previous.agent_id)) {
            preferences.set(previous.agent_id, { ...previous, pending_reason: 'not_currently_observed' });
          }
        }
        nextGrants = [...desired.values()];
        nextPending = [...preferences.values()];
      }
      if (forgetRequested) { nextGrants = []; nextPending = []; }
      const persistenceAction = selectionChanged || rememberChanged || forgetRequested;
      if (persistenceAction) {
        // Only turning an active remembered policy off is a revocation. A
        // workspace that was never opted in must not gain a tombstone.
        const optOut = rememberChanged && body.rememberEnabledAgents === false && hadRememberedPolicy;
        // Opting out authorizes nothing, but the previous items stay recorded
        // as bounded non-authorizing revocation evidence so a stale write can
        // never be mistaken for a live grant and the operator sees why.
        const revocationEvidence = [...record.grants, ...record.pending]
          .filter(item => item && item.agent_id)
          .slice(-256)
          .map(item => ({ ...item, pending_reason: item.pending_reason || 'revocation_tombstone', revoked_at: item.revoked_at || observedAt }));
        const nextRecord = { version: 2, policy: nextPolicy ? 'on' : 'off', grants: nextPolicy ? nextGrants : [], pending: nextPolicy ? nextPending : revocationEvidence, revoked: optOut, revision: record.revision + 1 };
        const persisted = saveWorkspaceRecord(workspace, record.revision, nextRecord);
        if (!persisted.ok) {
          logEvent('warn', 'agent_selection_persistence_failed', {
            reason: /^[A-Z0-9_]{1,80}$/.test(String(persisted.error || '')) ? persisted.error : 'PERSISTENCE_ERROR'
          });
          return sendJson(res, persisted.error === 'REMEMBERED_AGENT_REVISION_CONFLICT' ? 409 : 500, { success: false, error: persisted.error, revision: persisted.revision });
        }
        state.rememberedAgentWorkspaces = persisted.config.rememberedAgentWorkspaces;
        state.rememberedAgents = nextRecord.grants;
        state.rememberEnabledAgents = nextPolicy;
        state.rememberedEnablementSessionOptIn = nextPolicy;
        state.enablementRestore = restoreWorkspace(nextRecord, workspace, state.rememberedEnablementSessionOptIn, {}, selectionObservation);
      }
      state.enabledAgents = nextEnabled;
      state.ephemeralAuthorizationGrants = sessionGrants;
      // The session layer reports what this request actually observed. When the
      // selection did not change, no new inventory was read, so the envelope
      // keeps the previous evidence time instead of claiming a fresh one.
      state.sessionAuthorization = {
        complete: selectionChanged ? true : state.sessionAuthorization?.complete === true,
        evidence: selectionChanged ? 'fresh_session_observation' : 'stored_session_grants',
        retained: [...nextEnabled],
        details: sessionGrants.map(grant => ({ agent_id: grant.agent_id, state: restorableRememberedGrant(grant, workspace) ? 'session_verified' : 'session_only', reason: restorableRememberedGrant(grant, workspace) ? 'current_identity_matches' : 'identity_not_restorable', observed_at: selectionChanged ? observedAt : (state.sessionAuthorization?.observed_at || grant.observed_at || null) })),
        observed_at: selectionChanged ? observedAt : (state.sessionAuthorization?.observed_at || null)
      };
      if (nextPolicy) {
        state.rememberedAuthorizedAgents = state.enablementRestore.enabledAgents.filter(agentId => nextEnabled.includes(agentId));
        state.ephemeralAuthorizedAgents = [...nextEnabled];
      } else {
        state.rememberedAuthorizedAgents = [];
        state.ephemeralAuthorizedAgents = [...nextEnabled];
      }
      // Published layers: live authorization equals the enabled set, while the
      // session selection and the restored remembered grants stay separate.
      applyAuthorizationLayers(state.enablementRestore, {
        authorized: state.enabledAgents,
        sessionAuthorized: [...nextEnabled],
        restored: state.rememberedAuthorizedAgents
      });
      if (selectionChanged) for (const agentId of previousEnabled) if (!nextEnabled.includes(agentId)) { coordination.revoke({ agentId }); nativeTelemetry.invalidateAgent(agentId); }
      notifyToolsChanged();
      return sendJson(res, 200, {
        success: true,
        readOnly: state.readOnly,
        disableShell: state.disableShell,
        gitCommitEnabled: state.gitCommitEnabled,
        gitCommitSupported: state.gitCommitSupported,
        agentTaskReportingEnabled: state.agentTaskReportingEnabled,
        nativeAgentInterfacesSupported: state.nativeAgentInterfacesSupported === true,
        showToolArgumentPreviews: state.showToolArgumentPreviews !== false,
        skipJail: state.skipJail,
        disabledTools: state.disabledTools,
        enabledAgents: state.enabledAgents,
        sessionOnlyAgents: state.sessionAuthorization?.details?.filter(item => item.state === 'session_only').map(item => item.agent_id) || [],
        sessionAuthorization: state.sessionAuthorization,
        rememberEnabledAgents: state.rememberEnabledAgents,
        rememberedEnablementSessionOptIn: state.rememberedEnablementSessionOptIn === true,
        installationId: state.installationId,
        workspaceId: currentWorkspace(),
        codexModelPromptPolicy: state.codexModelPromptPolicy,
        enablementRestore: state.enablementRestore,
        zellij: ZELLIJ.snapshot({ displayOnly: true, enabledAgents: state.enabledAgents }),
        agentOnboarding: { policy: state.agentOnboardingPolicy, task_reporting_supported: state.agentTaskReportingEnabled === true, native_interfaces_supported: state.nativeAgentInterfacesSupported === true, registrations: state.agentTaskReportingEnabled === true || state.nativeAgentInterfacesSupported === true ? coordination.listRegistrations() : [] },
        tools: TOOLS.filter(tool => !tool.agentTool).map(tool => ({ name: tool.name, description: tool.description, enabled: !state.disabledTools.includes(tool.name) && !(tool.requiresGitCommit && state.gitCommitSupported === false) && !(tool.requiresAgentTaskReporting && state.agentTaskReportingEnabled === false) && !tool.availabilityRefusal?.('supervisor'), unavailable_reason: tool.requiresGitCommit && state.gitCommitSupported === false ? 'git_commit_transaction_unavailable' : tool.requiresAgentTaskReporting && state.agentTaskReportingEnabled === false ? 'agent_task_reporting_unavailable' : tool.availabilityRefusal?.('supervisor') || null }))
      });
    }

    if (req.method === 'POST' && url.pathname === '/api/stop-job') {
      if (state.readOnly) return sendJson(res, 403, { success: false, error: 'Server is read-only' });
      const { id } = JSON.parse(await readBody(req) || '{}');
      const job = jobs.get(id);
      if (!job) return sendJson(res, 404, { success: false, error: 'Unknown job' });
      killJob(job);
      job.status = 'stopped';
      return sendJson(res, 200, { success: true });
    }

    if (req.method === 'POST' && url.pathname === '/call') {
      const { name, arguments: toolArgs } = JSON.parse(await readBody(req) || '{}');
      executionContext.singleRestartCall = name === 'server_restart';
      try {
        const result = await callTool(TOOLS, name, toolArgs, state, principal?.role || 'supervisor', principal, executionContext);
        if (executionContext.singleRestartCall) restartReplyCommitted = JSON.parse(result)?.state === 'accepted';
        return sendJson(res, 200, { success: true, result });
      } catch (err) {
        const hint = toolFailureHint(err, TOOLS, name, state, principal?.role || 'supervisor');
        return sendJson(res, 400, { success: false, error: err.message,
          ...(hint ? { reporting_hint: hint } : {}) });
      }
    }

    if (url.pathname === '/mcp' && req.method === 'POST') {
      const raw = await readBody(req);
      let parsed;
      try {
        parsed = JSON.parse(raw || '{}');
      } catch {
        return sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } });
      }
      const messages = Array.isArray(parsed) ? parsed : [parsed];
      executionContext.singleRestartCall = !Array.isArray(parsed) && parsed?.method === 'tools/call' &&
        parsed?.params?.name === 'server_restart' && (typeof parsed.id === 'string' || typeof parsed.id === 'number');
      const isInit = messages.some(m => m && m.method === 'initialize');
      let sessionId = req.headers['mcp-session-id'];
      if (isInit) {
        sessionId = crypto.randomBytes(16).toString('hex');
        mcpSessions.set(sessionId, { createdAt: Date.now() });
      }
      const outs = [];
      for (const m of messages) {
        logEvent('info', 'mcp_request', { method: m?.method || 'unknown', tool: m?.method === 'tools/call' ? m?.params?.name : undefined, transport: 'streamable_http' });
        const out = await handleRpc(m, { tools: TOOLS, state, role: principal?.role || 'supervisor', principal, executionContext, version: VERSION, catalogRevision: CATALOG_REVISION });
        if (out) outs.push(out);
        if (executionContext.singleRestartCall) restartReplyCommitted = out?.result?.isError === false && out.result.structuredContent?.state === 'accepted';
      }
      if (!outs.length) {
        res.writeHead(202);
        return res.end();
      }
      const payload = Array.isArray(parsed) ? outs : outs[0];
      const sseId = legacyPost ? legacySessionId : null;
      const sseRes = sseId && sseSessions.get(sseId);
      if (sseRes) {
        const event = `event: message\ndata: ${JSON.stringify(payload)}\n\n`;
        if (executionContext.singleRestartCall && restartReplyCommitted) restartReplyCommitted = await flushRestartSse(sseRes, event);
        else { try { sseRes.write(event); } catch {} }
      } else if (legacyPost) restartReplyCommitted = false;
      const body = JSON.stringify(payload);
      const headers = { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) };
      if (sessionId) headers['Mcp-Session-Id'] = sessionId;
      res.writeHead(200, headers);
      return res.end(body);
    }

    if (url.pathname === '/mcp' && req.method === 'GET') {
      const accept = req.headers.accept || '';
      if (!accept.includes('text/event-stream')) {
        // Plain GET (e.g. URL validators): answer with a JSON status so connectors can probe the endpoint.
        return sendJson(res, 200, {
          status: 'online',
          service: 'Easy MCP',
          protocolVersion: '2025-03-26',
          catalogRevision: CATALOG_REVISION,
          toolsCount: TOOLS.length,
          tools: toolList(TOOLS, state.skipJail, state, principal?.role || 'supervisor').map(t => t.name)
        });
      }
      // Legacy SSE transport: bind the endpoint to the actual authenticated
      // principal before opening the stream.
      const binding = sseAuthority.open({ principal, credential: requestCredential, endpoint: '/mcp' });
      if (!binding) return sendJson(res, 403, { error: 'sse_role_unavailable' });
      if (req.socket) { req.socket.setKeepAlive(true, 10000); req.socket.setNoDelay(true); }
      res.writeHead(200, {
        'Content-Type': 'text/event-stream',
        'Cache-Control': 'no-cache, no-transform',
        Connection: 'keep-alive',
        'X-Accel-Buffering': 'no'
      });
      const proto = req.headers['x-forwarded-proto'] || 'https';
      const host = req.headers['x-forwarded-host'] || req.headers.host;
      const { id: sseId, token: sseToken } = binding;
      const endpointUri = `${proto}://${host}/mcp?sessionId=${sseId}&token=${sseToken}`;
      res.write(`: ${' '.repeat(4096)}\n\n`);
      res.write(`event: endpoint\ndata: ${endpointUri}\n\n`);
      sseSessions.set(sseId, res);
      const ping = setInterval(() => {
        try {
          res.write(': ping\n\n');
          res.write('event: ping\ndata: {}\n\n');
        } catch {}
      }, 20000);
      const cleanup = () => {
        clearInterval(ping);
        sseSessions.delete(sseId);
        sseAuthority.close(sseId);
      };
      req.on('close', cleanup);
      res.on('close', cleanup);
      return;
    }

    if (url.pathname === '/mcp' && req.method === 'DELETE') {
      const sessionId = req.headers['mcp-session-id'];
      if (sessionId) mcpSessions.delete(sessionId);
      res.writeHead(200);
      return res.end();
    }

    if (req.method === 'GET' && url.pathname === '/sse') {
      const binding = sseAuthority.open({ principal, credential: requestCredential, endpoint: '/messages' });
      if (!binding) return sendJson(res, 403, { error: 'sse_role_unavailable' });
      const { id: sessionId, token: sseToken } = binding;
      res.writeHead(200, { 'Content-Type': 'text/event-stream', 'Cache-Control': 'no-cache', Connection: 'keep-alive' });
      sseSessions.set(sessionId, res);
      const q = TOKEN ? `?token=${sseToken}&sessionId=${sessionId}` : `?sessionId=${sessionId}`;
      res.write(`event: endpoint\ndata: /messages${q}\n\n`);
      const ping = setInterval(() => res.write(': ping\n\n'), 25000);
      const cleanup = () => {
        clearInterval(ping);
        sseSessions.delete(sessionId);
        sseAuthority.close(sessionId);
      };
      req.on('close', cleanup);
      res.on('close', cleanup);
      return;
    }

    if (req.method === 'POST' && url.pathname === '/messages') {
      const sessionId = url.searchParams.get('sessionId');
      const sse = sseSessions.get(sessionId);
      const msg = JSON.parse(await readBody(req) || '{}');
      executionContext.singleRestartCall = msg?.method === 'tools/call' && msg?.params?.name === 'server_restart' &&
        (typeof msg.id === 'string' || typeof msg.id === 'number');
      logEvent('info', 'mcp_request', { method: msg?.method || 'unknown', tool: msg?.method === 'tools/call' ? msg?.params?.name : undefined, transport: 'sse' });
      const out = await handleRpc(msg, { tools: TOOLS, state, role: principal?.role || 'supervisor', principal, executionContext, version: VERSION, catalogRevision: CATALOG_REVISION });
      if (out && sse) {
        const event = `event: message\ndata: ${JSON.stringify(out)}\n\n`;
        if (executionContext.singleRestartCall && out?.result?.isError === false && out.result.structuredContent?.state === 'accepted') {
          restartReplyCommitted = await flushRestartSse(sse, event);
        } else sse.write(event);
      }
      res.writeHead(202);
      return res.end();
    }

    return sendJson(res, 404, { error: 'Not found' });
  } catch (err) {
    logEvent('error', 'request_error', { method: req.method, route: requestPath, error_type: err?.name || 'Error' });
    return sendJson(res, 500, { error: err.message });
  }
}

const serverMetaFile = path.join(require('os').homedir(), '.easy-mcp', 'server.json');
const { cleanupOwnedServerMetadata } = require('./lib/launcher-readiness');
const cleanupMeta = () => cleanupOwnedServerMetadata(serverMetaFile, process.pid);
process.on('exit', cleanupMeta);

let shuttingDown = false;
function shutdown(exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  try { if (exitCode === RESTART_EXIT) supervisorRuntime?.quiesce(); else supervisorRuntime?.stop(); } catch {}
  clearInterval(rememberedReconciliationTimer);
  clearInterval(reportingProofTimer);
  try { ZELLIJ.close(); } catch {}
  logEvent('info', 'server_stopping', { reason: exitCode === RESTART_EXIT ? 'managed_restart' : 'signal' });
  cleanupMeta();
  try { require('./lib/tunnel').stopTunnel(state); } catch {}
  for (const stream of sseSessions.values()) { try { stream.end(); } catch {} }
  const forceExit = setTimeout(() => process.exit(exitCode), 1500);
  forceExit.unref();
  server.close(() => process.exit(exitCode));
  // The restart admission fence has already proved zero active handlers.
  // Close persistent transports only after the accepted response flushed.
  if (exitCode === RESTART_EXIT) server.closeAllConnections?.();
}
process.on('SIGINT', () => shutdown());
process.on('SIGTERM', () => shutdown());

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`Port ${PORT} is already in use — Easy MCP may already be running. Stop the old instance or use --port <n>.`);
    process.exit(1);
  }
  throw err;
});

// Bound initial observation before publishing startup readiness.
refreshRememberedWorkspace().then(() => server.listen(PORT, '127.0.0.1', () => {
  try {
    fs.mkdirSync(path.dirname(serverMetaFile), { recursive: true, mode: 0o700 });
    fs.writeFileSync(serverMetaFile, JSON.stringify({
      port: PORT,
      pid: process.pid,
      token: TOKEN,
      adminSecret: ADMIN_SECRET,
      project: state.projectRoot,
      startedAt: state.startedAt
    }, null, 2) + '\n', { mode: 0o600 });
  } catch {}
  console.log(`Easy MCP server on http://127.0.0.1:${PORT} — project: ${state.projectRoot}`);
  logEvent('info', 'server_started', { port: PORT, version: VERSION });
  if (state.supervisorRuntimeEnabled === true) {
    supervisorRuntime = new SupervisorRuntime({ state, zellij: ZELLIJ, intervalMs: Number(process.env.EASY_MCP_SUPERVISOR_INTERVAL_MS || 5000) });
    const priorControl = managedLaunch.handoff ? readControl(supervisorRuntime.scope()) : null;
    // Do not reactivate a runtime that an operator stopped after handoff.
    if (!managedLaunch.handoff || (priorControl?.state === 'running' && priorControl.owner_pid === managedLaunch.handoff.previous_pid)) {
      supervisorRuntime.start({ dispatch: state.supervisorPilotEnabled === true }).catch(error => logEvent('error', 'supervisor_runtime_start_failed', { error_type: error?.name || 'Error' }));
    }
  }
  const tunnelStartup = managedLaunch.handoff
    ? require('./lib/tunnel').resumeManagedTunnel(state, PORT, TOKEN)
    : startTunnel(state.tunnelMode, PORT, TOKEN, state);
  Promise.resolve(tunnelStartup).then(() => serverRestart.markReady()).catch(err => { state.tunnelError = err.message; });
  if (state.skipJail) console.log('WARNING: --dangerously-skip-jail is ON. The AI can access the whole machine.');
}));
