'use strict';

const { reportingGuidance } = require('./issue-report-guidance');

const MANIFESTS = new Map();

function registerManifest(manifest) {
  if (!manifest || typeof manifest.family !== 'string' || !manifest.family.trim()) throw new Error('adapter manifest requires a family');
  const clean = {
    family: manifest.family.trim().slice(0, 80),
    version_probe: typeof manifest.version_probe === 'string' ? manifest.version_probe.slice(0, 200) : 'manual verification required',
    mcp_transport: manifest.mcp_transport || 'unknown',
    auth_support: manifest.auth_support || 'unknown',
    configuration_scope: manifest.configuration_scope || 'manual',
    setup_command_template: manifest.setup_command_template || null,
    reload_requirements: manifest.reload_requirements || 'manual confirmation required',
    registration_hook: manifest.registration_hook || 'manual',
    capabilities: Array.isArray(manifest.capabilities) ? manifest.capabilities.slice(0, 50) : [],
    verified: manifest.verified === true
  };
  MANIFESTS.set(clean.family, Object.freeze(clean));
  return clean;
}

for (const family of ['codex', 'pi', 'pig', 'antigravity', 'claude', 'generic']) registerManifest({ family, version_probe: 'title/command is only a hypothesis; verify installed version manually', mcp_transport: 'manual', auth_support: 'role-scoped credential', configuration_scope: 'project-local where supported, otherwise manual', reload_requirements: 'do not restart an active agent without approval', registration_hook: 'agent_register', capabilities: ['heartbeat', 'status', 'progress', 'completion'], verified: false });

function getManifest(family) { return MANIFESTS.get(String(family || '').toLowerCase()) || null; }
function listManifests() { return [...MANIFESTS.values()].map(item => ({ ...item })); }
function manualFallback(family, endpointHint = '<approved Easy MCP endpoint>') {
  const manifest = getManifest(family) || getManifest('generic');
  return { family: manifest.family, verified: false, instructions: ['Confirm the installed client family and exact version from the client itself.', 'Use the client-supported MCP configuration path; do not paste credentials into prompts or repositories.', 'Configure the role-scoped endpoint ' + endpointHint + ' only after human approval.', 'Restart/reload only with explicit approval; terminal delivery remains the fallback.', reportingGuidance()] };
}

module.exports = { registerManifest, getManifest, listManifests, manualFallback };
