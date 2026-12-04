'use strict';

// Plan 02 regression: agent onboarding identity over the real authenticated
// HTTP surface. Pairing is one-use, scoped and expiring; registration binds the
// exact verified pane instance; roles stay filtered; and a verified pane
// replacement invalidates the credential that was bound to the old instance.
// No install, no live credential, no real client configuration is touched.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const harness = require('./disposable-agent-harness');

const AGENT = 'tab:0/pane:7';
const ADMIN = 'fixture-onboarding-admin';

function setup(prefix, extra = {}) {
  const root = harness.tempRoot(prefix);
  const home = path.join(root, 'home');
  const project = path.join(root, 'project');
  const other = path.join(root, 'other');
  const bin = path.join(root, 'bin');
  const panesFile = path.join(root, 'panes.json');
  const modeFile = path.join(root, 'transport-mode');
  for (const directory of [home, project, other, bin]) fs.mkdirSync(directory, { recursive: true });
  const session = `easy-mcp-onboarding-${process.pid}-${Date.now()}`;
  const agent = harness.spawnAgentProcess({ binDir: bin, name: 'codex', cwd: project, paneId: 7, session });
  harness.writeZellijShim({ binDir: bin, panesFile, modeFile });
  harness.setTransportMode(modeFile, 'complete');
  const paneFor = file => [harness.paneEntry({ id: 7, command: `node ${file}`, cwd: project })];
  harness.writePanes(panesFile, paneFor(agent.file));
  const start = async (overrides = {}) => {
    const port = await harness.freePort();
    const child = await harness.startServer(harness.serverEnvironment({
      home, port, project, session, zellijBin: path.join(bin, 'zellij'), admin: ADMIN,
      extra: { EASY_MCP_ENABLE_AGENT_TASK_REPORTING: '1', ...(overrides || {}) }
    }));
    return { port, child };
  };
  const coordinationFiles = {
    pairings: path.join(home, 'agent-storage', 'coordination', 'pairings.json'),
    registrations: path.join(home, 'agent-storage', 'coordination', 'registrations.json')
  };
  return { root, home, project, other, bin, session, agent, paneFor, panesFile, start, coordinationFiles };
}

test('onboarding capability is gated, pairing is one-use and scoped, and roles stay filtered', async () => {
  const context = setup('easy-mcp-onboarding-scope-');
  let running;
  try {
    running = await context.start();
    const onboarding = await harness.request(running.port, '/api/agent-onboarding', { admin: ADMIN });
    assert.equal(onboarding.body.policy, 'terminal_only', 'terminal-only is the default onboarding choice');
    assert.equal(onboarding.body.default, 'terminal_only');
    assert.equal(onboarding.body.task_reporting_supported, true);
    assert.equal(onboarding.body.native_interfaces_supported, false, 'native interfaces stay separate from task reporting');

    const nativePairing = await harness.request(running.port, '/api/agent-pairing', { method: 'POST', admin: ADMIN, body: { role: 'observer' } });
    assert.equal(nativePairing.status, 503);
    assert.equal(nativePairing.body.error, 'native_agent_interfaces_unavailable');

    // Pairing requires an enabled pane with verified target continuity.
    const unpaired = await harness.request(running.port, '/api/agent-task-pairing', { method: 'POST', admin: ADMIN, body: { role: 'agent', agent_id: AGENT } });
    assert.equal(unpaired.status, 400, 'a pane that is not enabled cannot be paired');

    await harness.request(running.port, '/api/settings', { method: 'POST', admin: ADMIN, body: { enabledAgents: [AGENT] } });
    const wrongProject = await harness.request(running.port, '/api/agent-task-pairing', { method: 'POST', admin: ADMIN, body: { role: 'agent', agent_id: AGENT, project_root: context.other } });
    assert.equal(wrongProject.status, 400, 'pairing cannot escape the active workspace');

    const pairing = await harness.request(running.port, '/api/agent-task-pairing', { method: 'POST', admin: ADMIN, body: { role: 'agent', agent_id: AGENT, client_family: 'disposable' } });
    assert.equal(pairing.status, 200, JSON.stringify(pairing.body));
    assert.ok(pairing.body.pairing_code);
    assert.ok(Date.parse(pairing.body.expires_at) > Date.now(), 'pairing carries an expiry');
    assert.match(pairing.body.manual_configuration, /does not install packages/i);

    // Registration identity must match the pairing scope exactly.
    const wrongIdentity = await harness.request(running.port, '/agent/register', { method: 'POST', body: { pairingCode: pairing.body.pairing_code, agentId: 'tab:0/pane:99', projectRoot: context.project } });
    assert.equal(wrongIdentity.status, 400);
    const wrongRoot = await harness.request(running.port, '/agent/register', { method: 'POST', body: { pairingCode: pairing.body.pairing_code, agentId: AGENT, projectRoot: context.other } });
    assert.equal(wrongRoot.status, 400);

    const registration = await harness.request(running.port, '/agent/register', { method: 'POST', body: { pairingCode: pairing.body.pairing_code, agentId: AGENT, projectRoot: context.project, clientFamily: 'disposable', clientVersion: 'fixture', capabilities: { progress: true }, protocolVersion: '1' } });
    assert.equal(registration.status, 200, JSON.stringify(registration.body));
    assert.equal(registration.body.role, 'agent');
    assert.equal(registration.body.agent_id, AGENT);
    assert.equal(registration.body.policy.supervisor_tools, false);
    assert.equal(registration.body.policy.terminal_only_default, true);
    const token = registration.body.token;

    // The pairing challenge is single-use and stays consumed afterwards.
    const replay = await harness.request(running.port, '/agent/register', { method: 'POST', body: { pairingCode: pairing.body.pairing_code, agentId: AGENT, projectRoot: context.project } });
    assert.equal(replay.status, 400);
    assert.match(replay.body.error, /already used/);

    // Role-filtered catalog: the agent credential never reaches supervisor tools.
    const tools = await harness.request(running.port, '/mcp', { method: 'POST', token, body: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} } });
    const names = tools.body.result.tools.map(tool => tool.name);
    assert.ok(names.includes('agent_report_progress'));
    assert.equal(names.includes('read_file'), false);
    assert.equal(names.includes('send_to_agent'), false);
    const escalation = await harness.request(running.port, '/mcp', { method: 'POST', token, body: { jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'read_file', arguments: { path: 'secret' } } } });
    assert.equal(escalation.body.result.isError, true);

    // An observer credential is scoped to the event feed only.
    const observerPairing = await harness.request(running.port, '/api/agent-task-pairing', { method: 'POST', admin: ADMIN, body: { role: 'observer', scopes: { agent_instance_id: registration.body.agent_instance_id } } });
    assert.equal(observerPairing.status, 200, JSON.stringify(observerPairing.body));
    const observer = await harness.request(running.port, '/agent/register', { method: 'POST', body: { pairingCode: observerPairing.body.pairing_code, projectRoot: context.project } });
    assert.equal(observer.status, 200, JSON.stringify(observer.body));
    const observerReport = await harness.request(running.port, '/mcp', { method: 'POST', token: observer.body.token, body: { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'agent_report_completion', arguments: { run_id: 'run-1', outcome: 'completed', summary: 'observer may not report' } } } });
    assert.equal(observerReport.body.result.isError, true, 'an observer may not write agent events');

    // Expired challenges cannot be redeemed even though they were never used.
    const stalePairing = await harness.request(running.port, '/api/agent-task-pairing', { method: 'POST', admin: ADMIN, body: { role: 'observer' } });
    const stored = JSON.parse(fs.readFileSync(context.coordinationFiles.pairings, 'utf8')).map(item => item.pairing_id === stalePairing.body.pairing_id ? { ...item, expires_at: new Date(Date.now() - 1000).toISOString() } : item);
    harness.writeJson(context.coordinationFiles.pairings, stored);
    const expired = await harness.request(running.port, '/agent/register', { method: 'POST', body: { pairingCode: stalePairing.body.pairing_code, projectRoot: context.project } });
    assert.equal(expired.status, 400);
    assert.match(expired.body.error, /expired/);

    // Explicit revocation kills the credential immediately.
    const revoked = await harness.request(running.port, '/api/agent-revoke', { method: 'POST', admin: ADMIN, body: { agent_instance_id: registration.body.agent_instance_id } });
    assert.equal(revoked.body.revoked, 1);
    const afterRevoke = await harness.request(running.port, '/mcp', { method: 'POST', token, body: { jsonrpc: '2.0', id: 4, method: 'tools/list', params: {} } });
    assert.equal(afterRevoke.status, 401);
  } finally {
    if (running) await harness.stopServer(running.child);
    context.agent.child.kill('SIGKILL');
    fs.rmSync(context.root, { recursive: true, force: true });
  }
});

test('a verified pane replacement invalidates the bound onboarding credential', async () => {
  const context = setup('easy-mcp-onboarding-replace-');
  let running;
  let replacement;
  try {
    running = await context.start();
    await harness.request(running.port, '/api/settings', { method: 'POST', admin: ADMIN, body: { enabledAgents: [AGENT] } });
    const pairing = await harness.request(running.port, '/api/agent-task-pairing', { method: 'POST', admin: ADMIN, body: { role: 'agent', agent_id: AGENT } });
    const registration = await harness.request(running.port, '/agent/register', { method: 'POST', body: { pairingCode: pairing.body.pairing_code, agentId: AGENT, projectRoot: context.project } });
    assert.equal(registration.status, 200, JSON.stringify(registration.body));
    const token = registration.body.token;

    const before = await harness.request(running.port, '/mcp', { method: 'POST', token, body: { jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} } });
    assert.equal(before.status, 200);

    // The granted process dies and a different process takes the same pane.
    context.agent.child.kill('SIGKILL');
    await harness.waitFor(() => !harness.processAlive(context.agent.child.pid), 5000, 'fixture agent process to exit');
    replacement = harness.spawnAgentProcess({ binDir: context.bin, name: 'codex', cwd: context.project, paneId: 7, session: context.session });
    await harness.waitFor(() => harness.processAlive(replacement.child.pid), 5000, 'replacement process');

    await new Promise(resolve => setTimeout(resolve, 5200));
    const afterReplacement = await harness.request(running.port, '/mcp', { method: 'POST', token, body: { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} } });
    assert.equal(afterReplacement.status, 401, 'a credential bound to a replaced instance cannot report');

    const dashboard = await harness.request(running.port, '/api/dashboard', { admin: ADMIN });
    const listed = (dashboard.body.agentOnboarding?.registrations || []).filter(item => item.agent_instance_id === registration.body.agent_instance_id);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].revoked, true, 'reconciliation marks the stale registration revoked for the operator');
    assert.equal(dashboard.body.sessionOnlyAgents.includes(AGENT), false, 'a replaced pane is not presented as a usable session grant');
  } finally {
    if (running) await harness.stopServer(running.child);
    if (replacement) replacement.child.kill('SIGKILL');
    context.agent.child.kill('SIGKILL');
    fs.rmSync(context.root, { recursive: true, force: true });
  }
});
