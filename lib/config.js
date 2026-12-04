'use strict';

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { loadDotEnv } = require('./env');
const { configure: configureLogger } = require('./logger');
const { normalizePolicy } = require('./codex-model-prompt');
const { loadPolicy, savePolicy } = require('./codex-model-policy-store');
const { withLock } = require('./persistent-store');
const { readReportingPolicy } = require('./issue-report-policy');

loadDotEnv();

const args = process.argv.slice(2);
function argValue(name, fallback) {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
}

const TUNNEL_ID = argValue('--tunnel-id', process.env.EASY_MCP_TUNNEL_ID || '');
const KEEP_TUNNEL = args.includes('--keep-tunnel') || process.env.EASY_MCP_KEEP_TUNNEL === '1' || Boolean(TUNNEL_ID);
const configuredPublicUrl = (!args.includes('--public-url') && KEEP_TUNNEL && !TUNNEL_ID)
  ? ''
  : argValue('--public-url', process.env.EASY_MCP_PUBLIC_URL || '').replace(/\/+$/, '');
let publicUrl = configuredPublicUrl;
let publicMcpUrl = '';
let publicMcpToken = '';
try {
  const parsed = new URL(configuredPublicUrl);
  if (parsed.pathname === '/mcp' || parsed.pathname.startsWith('/mcp/')) {
    publicMcpUrl = configuredPublicUrl;
    publicUrl = parsed.origin;
    publicMcpToken = decodeURIComponent(parsed.pathname.slice('/mcp/'.length));
  }
} catch {}

const PORT = Number(argValue('--port', process.env.EASY_MCP_PORT || '9494'));
const LOG_DIR = argValue('--log-dir', process.env.EASY_MCP_LOG_DIR || path.join(process.cwd(), 'playground', 'logs'));
const LOG_VERBOSITY = argValue('--log-verbosity', process.env.EASY_MCP_LOG_VERBOSITY || 'info');
const LOGGING = configureLogger({ directory: LOG_DIR, verbosity: LOG_VERBOSITY });
let TOKEN = process.env.EASY_MCP_TOKEN || argValue('--token', publicMcpToken || '');

const easyMcpHome = path.join(os.homedir(), '.easy-mcp');
const configFile = path.join(easyMcpHome, 'config.json');
const codexModelPromptPolicyFile = path.join(easyMcpHome, 'codex-model-prompt-policy.json');
const tokenFile = path.join(easyMcpHome, 'token');
const recentFile = path.join(easyMcpHome, 'recent-projects.json');
const installationFile = path.join(easyMcpHome, 'installation-id');

function installationId() {
  try {
    const existing = fs.readFileSync(installationFile, 'utf8').trim();
    if (/^[a-f0-9]{64}$/.test(existing)) return existing;
  } catch {}
  const generated = crypto.randomBytes(32).toString('hex');
  try {
    fs.mkdirSync(path.dirname(installationFile), { recursive: true, mode: 0o700 });
    fs.writeFileSync(installationFile, generated + '\n', { mode: 0o600 });
  } catch {}
  return generated;
}
const INSTALLATION_ID = installationId();

// Fail closed: never run unauthenticated. If no token was passed in (direct
// `node server.js` run), load or create the persistent one the launcher uses.
if (!TOKEN) {
  try { TOKEN = fs.readFileSync(tokenFile, 'utf8').trim(); } catch {}
  if (!TOKEN) {
    TOKEN = crypto.randomBytes(24).toString('hex');
    try {
      fs.mkdirSync(path.dirname(tokenFile), { recursive: true, mode: 0o700 });
      fs.writeFileSync(tokenFile, TOKEN + '\n', { mode: 0o600 });
    } catch {}
  }
}

// Per-process secret for the local dashboard control plane (/api/*). Embedded
// in the dashboard HTML, which is only served to loopback requests. Also written
// to ~/.easy-mcp/admin-secret so local tools/TUI can authenticate.
const ADMIN_SECRET = process.env.EASY_MCP_ADMIN_SECRET || crypto.randomBytes(32).toString('hex');
const adminFile = path.join(easyMcpHome, 'admin-secret');
try {
  fs.mkdirSync(path.dirname(adminFile), { recursive: true, mode: 0o700 });
  fs.writeFileSync(adminFile, ADMIN_SECRET + '\n', { mode: 0o600 });
} catch {}

function loadConfig() {
  try { return JSON.parse(fs.readFileSync(configFile, 'utf8')); } catch { return {}; }
}

// Fresh human-owned configuration, never a tool argument. Reporting remains
// disabled unless the policy and the reviewed runtime service both prove it.
function loadIssueReportingPolicy() { return readReportingPolicy(loadConfig()); }

function saveConfig(patch) {
  try { updateConfig(current => ({ ...current, ...patch })); return true; } catch { return false; }
}

function updateConfig(updater) {
  fs.mkdirSync(easyMcpHome, { recursive: true, mode: 0o700 });
  return withLock(configFile, () => {
    let current = {};
    try {
      const text = fs.readFileSync(configFile, 'utf8');
      current = JSON.parse(text);
      if (!current || typeof current !== 'object' || Array.isArray(current)) throw new Error('config_not_object');
    } catch (error) {
      if (error.code !== 'ENOENT') throw new Error(`config_unreadable:${error.message}`);
    }
    const next = updater(current);
    if (!next || typeof next !== 'object' || Array.isArray(next)) throw new Error('config_update_invalid');
    const temporary = `${configFile}.${process.pid}.${Date.now()}.tmp`;
    fs.writeFileSync(temporary, JSON.stringify(next, null, 2) + '\n', { mode: 0o600 });
    fs.renameSync(temporary, configFile);
    return next;
  });
}

function saveWorkspaceRecord(workspace, expectedRevision, record) {
  if (typeof workspace !== 'string' || !workspace || !Number.isSafeInteger(expectedRevision) || expectedRevision < 0 || !record || typeof record !== 'object') return { ok: false, error: 'remembered_agent_revision_invalid' };
  try {
    const next = updateConfig(current => {
      const records = current.rememberedAgentWorkspaces && typeof current.rememberedAgentWorkspaces === 'object' && !Array.isArray(current.rememberedAgentWorkspaces) ? current.rememberedAgentWorkspaces : {};
      const previous = records[workspace];
      const previousRevision = previous && typeof previous === 'object' && Number.isSafeInteger(previous.revision) && previous.revision >= 0 ? previous.revision : 0;
      if (previousRevision !== expectedRevision) {
        const conflict = new Error('remembered_agent_revision_conflict');
        conflict.code = 'REMEMBERED_AGENT_REVISION_CONFLICT';
        conflict.revision = previousRevision;
        throw conflict;
      }
      return { ...current, rememberEnabledAgents: record.policy === 'on', rememberedAgents: Array.isArray(record.grants) ? record.grants : [], rememberedAgentWorkspaces: { ...records, [workspace]: record } };
    });
    return { ok: true, config: next };
  } catch (error) {
    return { ok: false, error: error.code === 'REMEMBERED_AGENT_REVISION_CONFLICT' ? error.code : 'remembered_agent_persistence_failed', revision: error.revision };
  }
}

function stableWorkspaceGeneration(workspace) {
  return `workspace-${crypto.createHash('sha256').update(`${INSTALLATION_ID}\0${workspace}`).digest('hex').slice(0, 40)}`;
}

function loadCodexModelPromptPolicy() {
  return loadPolicy(codexModelPromptPolicyFile, initialConfig.codexModelPromptPolicy);
}

function saveCodexModelPromptPolicy(policy) {
  return savePolicy(codexModelPromptPolicyFile, policy);
}

function workspaceId(value) {
  const requested = path.resolve(String(value || process.cwd()));
  try { return fs.realpathSync(requested); } catch { return requested; }
}

function loadRecents() {
  try {
    const list = JSON.parse(fs.readFileSync(recentFile, 'utf8'));
    return Array.isArray(list) ? list.filter(x => typeof x === 'string') : [];
  } catch { return []; }
}

function saveRecents(recentProjects) {
  try {
    fs.mkdirSync(path.dirname(recentFile), { recursive: true });
    fs.writeFileSync(recentFile, JSON.stringify(recentProjects.slice(0, 10), null, 2));
  } catch {}
}

const initialConfig = loadConfig();

const positionalProject = args.find(a => !a.startsWith('--') && ![argValue('--port', ''), argValue('--token', ''), argValue('--public-url', ''), argValue('--log-dir', ''), argValue('--log-verbosity', '')].includes(a));
const initialProject = path.resolve(argValue('--project', process.env.EASY_MCP_PROJECT || positionalProject || process.cwd()));
const recentProjects = [...new Set([initialProject, ...loadRecents()])].slice(0, 10);

let initialTunnelMode = process.env.EASY_MCP_TUNNEL || initialConfig.tunnel || 'cloudflare';
if (!['cloudflare', 'funnel', 'none'].includes(initialTunnelMode)) initialTunnelMode = 'cloudflare';
const state = {
  installationId: INSTALLATION_ID,
  projectRoot: initialProject,
  recentProjects,
  readOnly: args.includes('--read-only') || process.env.EASY_MCP_READ_ONLY === '1',
  disableShell: !args.includes('--enable-shell') && process.env.EASY_MCP_ENABLE_SHELL !== '1',
  // Deliberately independent from Shell and off by default for upgrades/new installs.
  gitCommitEnabled: process.env.EASY_MCP_ENABLE_GIT_COMMIT === '1' || initialConfig.gitCommitEnabled === true,
  // The ref/index transaction is intentionally unavailable until an approved
  // recovery protocol proves it safe under external concurrency.
  gitCommitSupported: false,
  agentTaskReportingEnabled: process.env.EASY_MCP_ENABLE_AGENT_TASK_REPORTING === '1' || initialConfig.agentTaskReportingEnabled === true,
  supervisorPilotEnabled: process.env.EASY_MCP_ENABLE_SUPERVISOR_DISPATCH === '1' || initialConfig.supervisorPilotEnabled === true,
  supervisorRuntimeEnabled: process.env.EASY_MCP_ENABLE_SUPERVISOR_RUNTIME === '1' || initialConfig.supervisorRuntimeEnabled === true,
  nativeAgentInterfacesSupported: false,
  nativeTelemetryEnabled: process.env.EASY_MCP_ENABLE_NATIVE_TELEMETRY === '1' || initialConfig.nativeTelemetryEnabled === true,
  browserCompletionFeedEnabled: process.env.EASY_MCP_ENABLE_BROWSER_COMPLETION_FEED === '1',
  browserWorkerBridgeEnabled: process.env.EASY_MCP_ENABLE_BROWSER_WORKER_BRIDGE === '1' || initialConfig.browserWorkerBridgeEnabled === true,
  // The installation identity is stable across launcher/server restarts and
  // does not embed the tunnel URL. An explicit browser ID remains supported
  // for deliberate migration or multi-instance separation.
  browserServerId: process.env.EASY_MCP_BROWSER_SERVER_ID || initialConfig.browserServerId || INSTALLATION_ID,
  showToolArgumentPreviews: process.env.EASY_MCP_SHOW_TOOL_ARGUMENT_PREVIEWS !== '0' && initialConfig.showToolArgumentPreviews !== false,
  allowUnknownReadiness: process.env.EASY_MCP_ALLOW_UNKNOWN_READINESS === '1' || initialConfig.allowUnknownReadiness === true,
  skipJail: args.includes('--dangerously-skip-jail') || process.env.EASY_MCP_SKIP_JAIL === '1',
  disabledTools: [],
  enabledAgents: [],
  rememberEnabledAgents: process.env.EASY_MCP_REMEMBER_ENABLED_AGENTS === '1' || initialConfig.rememberEnabledAgents === true,
  codexModelPromptPolicy: loadCodexModelPromptPolicy(),
  rememberedAgents: Array.isArray(initialConfig.rememberedAgents) ? initialConfig.rememberedAgents : [],
  // Live authorization is deliberately separate from the durable preference.
  // The server fills these after it has observed the current workspace.
  rememberedAuthorizedAgents: [],
  ephemeralAuthorizedAgents: [],
  ephemeralAuthorizationGrants: [],
  sessionAuthorization: null,
  rememberedEnablementSessionOptIn: false,
  rememberedAgentWorkspaces: initialConfig.rememberedAgentWorkspaces && typeof initialConfig.rememberedAgentWorkspaces === 'object' && !Array.isArray(initialConfig.rememberedAgentWorkspaces)
    ? initialConfig.rememberedAgentWorkspaces
    : {},
  enablementRestore: null,
  agentOnboardingPolicy: 'terminal_only',
  publicUrl,
  publicMcpUrl,
  tunnelMode: configuredPublicUrl ? 'custom' : initialTunnelMode,
  keepTunnel: KEEP_TUNNEL,
  tunnelId: TUNNEL_ID || null,
  tunnelError: '',
  tunnelNotice: '',
  previousPublicUrl: '',
  startedAt: Date.now()
};

const initialWorkspaceRecord = state.rememberedAgentWorkspaces[workspaceId(initialProject)];
if (initialWorkspaceRecord && typeof initialWorkspaceRecord === 'object' && !Array.isArray(initialWorkspaceRecord)) {
  if (initialWorkspaceRecord.revoked === true) state.rememberEnabledAgents = false;
  else if (process.env.EASY_MCP_REMEMBER_ENABLED_AGENTS !== '1') state.rememberEnabledAgents = initialWorkspaceRecord.policy === 'on';
  state.rememberedAgents = Array.isArray(initialWorkspaceRecord.grants) ? initialWorkspaceRecord.grants : [];
}

function setProject(p) {
  const abs = path.resolve(String(p));
  if (!fs.existsSync(abs) || !fs.statSync(abs).isDirectory()) throw new Error(`Not a folder: ${p}`);
  state.projectRoot = abs;
  const i = state.recentProjects.indexOf(abs);
  if (i >= 0) state.recentProjects.splice(i, 1);
  state.recentProjects.unshift(abs);
  if (state.recentProjects.length > 10) state.recentProjects.length = 10;
  saveRecents(state.recentProjects);
}

module.exports = {
  PORT,
  TOKEN,
  ADMIN_SECRET,
  LOG_DIR,
  LOG_VERBOSITY,
  LOGGING,
  easyMcpHome,
  configFile,
  codexModelPromptPolicyFile,
  loadConfig,
  loadIssueReportingPolicy,
  saveConfig,
  saveWorkspaceRecord,
  stableWorkspaceGeneration,
  workspaceId,
  saveCodexModelPromptPolicy,
  state,
  setProject
};
