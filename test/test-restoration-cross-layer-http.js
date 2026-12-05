'use strict';

// Plan 07 cross-layer acceptance over the real HTTP control plane: the operator
// dashboard contract, exact-scope and revision-guarded remembered mutations,
// and the delayed reconciliation tick that must never resurrect a revoked
// grant or invent an observation timestamp.
//
// Everything here drives a disposable server through its public endpoints only,
// against a deterministic transport shim. It is the contract Agy's operator
// controls consume; browser monitoring and subscription state is Liv's layer
// and must never be inferred from these fields.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const harness = require('./disposable-agent-harness');

const RESTORABLE = 'tab:0/pane:7';
const UNPROVEN = 'tab:0/pane:12';
const ADMIN = 'fixture-cross-layer-admin';

function setup(prefix) {
  const root = harness.tempRoot(prefix);
  const home = path.join(root, 'home');
  const project = path.join(root, 'project');
  const bin = path.join(root, 'bin');
  const panesFile = path.join(root, 'panes.json');
  const modeFile = path.join(root, 'transport-mode');
  for (const directory of [home, project, bin]) fs.mkdirSync(directory, { recursive: true });
  const session = `easy-mcp-cross-${process.pid}-${Date.now()}`;
  const agent = harness.spawnAgentProcess({ binDir: bin, name: 'codex', cwd: project, paneId: 7, session });
  harness.writeZellijShim({ binDir: bin, panesFile, modeFile });
  harness.setTransportMode(modeFile, 'complete');
  harness.writePanes(panesFile, [
    harness.paneEntry({ id: 7, command: `node ${agent.file}`, cwd: project }),
    harness.paneEntry({ id: 12, command: '/bin/sh', cwd: project })
  ]);

  const start = async () => {
    const port = await harness.freePort();
    const child = await harness.startServer(harness.serverEnvironment({
      home, port, project, session, zellijBin: path.join(bin, 'zellij'), admin: ADMIN
    }));
    return { port, child };
  };
  const settings = (port, body = null) => harness.request(port, '/api/settings', { method: body ? 'POST' : 'GET', admin: ADMIN, body });
  const dashboard = port => harness.request(port, '/api/dashboard', { admin: ADMIN });
  const durable = () => harness.readConfig(home).rememberedAgentWorkspaces[fs.realpathSync(project)];
  const writeDurable = record => harness.writeJson(path.join(home, '.easy-mcp', 'config.json'), {
    ...harness.readConfig(home),
    rememberedAgentWorkspaces: { ...harness.readConfig(home).rememberedAgentWorkspaces, [fs.realpathSync(project)]: record }
  });
  const setTransportMode = mode => harness.setTransportMode(modeFile, mode);
  return { root, home, project, session, agent, start, settings, dashboard, durable, writeDurable, setTransportMode };
}

function assertNoMonitoredInference(report) {
  // Monitoring and subscription state belongs to the browser feed. The server
  // identity layers must neither carry it nor imply it.
  for (const key of Object.keys(report)) {
    assert.ok(!/monitor|subscri/i.test(key), `restoration layer must not carry monitoring state: ${key}`);
  }
}

test('the dashboard separates remembered, present, authorized and session layers', async () => {
  const context = setup('easy-mcp-cross-layers-');
  let running;
  try {
    running = await context.start();
    const response = await context.settings(running.port, {
      enabledAgents: [RESTORABLE, UNPROVEN], rememberEnabledAgents: true
    });
    assert.equal(response.status, 200);
    const report = response.body.enablementRestore;
    assert.deepEqual(report.remembered_grant_agent_ids, [RESTORABLE], 'only a provable identity becomes a durable grant');
    assert.deepEqual(report.pending_agent_ids, [UNPROVEN], 'the unprovable selection is a non-authorizing preference');
    assert.deepEqual(report.desired_agent_ids, [RESTORABLE, UNPROVEN]);
    assert.ok(report.session_authorized_agent_ids.includes(UNPROVEN), 'the session layer still authorizes the human selection');
    assert.ok(report.authorized_agent_ids.includes(RESTORABLE) && report.authorized_agent_ids.includes(UNPROVEN));
    assert.ok(!report.remembered_authorized_agent_ids.includes(UNPROVEN), 'a session-only selection is never remembered authorization');
    assert.ok(report.present_agent_ids.includes(RESTORABLE) && report.present_agent_ids.includes(UNPROVEN));
    assert.deepEqual(report.present_unsupported_agent_ids, [UNPROVEN], 'present is not the same as verifiable');
    assert.deepEqual(response.body.sessionOnlyAgents, [UNPROVEN]);
    assert.equal(report.present_observed_at, report.observed_at, 'presence is backed by the observation it came from');
    assert.ok(report.generated_at && report.generated_at !== report.observed_at, 'report build time is not evidence');
    assertNoMonitoredInference(report);

    const snapshot = await context.dashboard(running.port);
    assert.deepEqual(snapshot.body.enablementRestore.authorized_agent_ids, report.authorized_agent_ids);
    assert.deepEqual(snapshot.body.sessionOnlyAgents, [UNPROVEN]);
    assert.ok(Array.isArray(snapshot.body.agentOnboarding.registrations));
  } finally {
    if (running) await harness.stopServer(running.child);
    context.agent.child.kill('SIGKILL');
    fs.rmSync(context.root, { recursive: true, force: true });
  }
});

test('a remembered write requires the exact scope and revision it was rendered for', async () => {
  const context = setup('easy-mcp-cross-scope-');
  let running;
  try {
    running = await context.start();
    const workspace = fs.realpathSync(context.project);
    const opted = await context.settings(running.port, { enabledAgents: [RESTORABLE], rememberEnabledAgents: true });
    const revision = opted.body.enablementRestore.revision;
    const installation = opted.body.enablementRestore.installation_id;
    assert.equal(opted.body.enablementRestore.workspace_id, workspace);
    assert.equal(context.durable().grants.length, 1);

    // A concurrent durable write (another control, another process) advances the
    // revision. A control still showing the old revision may not overwrite it.
    context.writeDurable({ ...context.durable(), revision: revision + 1 });
    const stale = await context.settings(running.port, {
      enabledAgents: [UNPROVEN], rememberEnabledAgents: true, rememberedRevision: revision
    });
    assert.equal(stale.status, 409);
    assert.equal(stale.body.error, 'REMEMBERED_AGENT_REVISION_CONFLICT');
    assert.equal(stale.body.reason, 'stale_client_revision');
    assert.equal(stale.body.revision, revision + 1, 'the server reports the current revision for a refresh');
    assert.equal(context.durable().revision, revision + 1, 'nothing was written');
    const current = await context.settings(running.port);
    assert.deepEqual(current.body.enabledAgents, [RESTORABLE], 'a rejected mutation changes no live state either');

    // A control rendered for another installation or another workspace may not
    // mutate this workspace's durable remembered state at all.
    const foreign = await context.settings(running.port, {
      enabledAgents: [], rememberEnabledAgents: false, rememberedInstallation: 'another-installation'
    });
    assert.equal(foreign.status, 409);
    assert.equal(foreign.body.error, 'REMEMBERED_SCOPE_INSTALLATION_MISMATCH');
    const otherWorkspace = await context.settings(running.port, {
      enabledAgents: [], rememberEnabledAgents: false, rememberedWorkspace: `${workspace}-other`
    });
    assert.equal(otherWorkspace.status, 409);
    assert.equal(otherWorkspace.body.error, 'REMEMBERED_SCOPE_WORKSPACE_MISMATCH');
    assert.equal(context.durable().policy, 'on', 'a foreign control revoked nothing');
    assert.equal(context.durable().grants.length, 1);

    // An explicit rebind from the exact current control succeeds against the
    // current revision and scope.
    const rebound = await context.settings(running.port, {
      enabledAgents: [RESTORABLE], rememberEnabledAgents: true,
      rememberedWorkspace: workspace, rememberedInstallation: installation, rememberedRevision: revision + 1
    });
    assert.equal(rebound.status, 200);
    assert.equal(rebound.body.enablementRestore.revision, revision + 2);
    assert.equal(context.durable().grants.length, 1);
    assert.deepEqual(rebound.body.enablementRestore.remembered_grant_agent_ids, [RESTORABLE]);
  } finally {
    if (running) await harness.stopServer(running.child);
    context.agent.child.kill('SIGKILL');
    fs.rmSync(context.root, { recursive: true, force: true });
  }
});

test('disable-all survives a delayed reconciliation tick without new authorization', async () => {
  const context = setup('easy-mcp-cross-disable-');
  let running;
  try {
    running = await context.start();
    await context.settings(running.port, { enabledAgents: [RESTORABLE], rememberEnabledAgents: true });
    const deselected = await context.settings(running.port, { enabledAgents: [] });
    const revokedAt = deselected.body.enablementRestore.revision;
    assert.equal(context.durable().grants.length, 0, 'disable-all revoked the durable grant');
    assert.deepEqual(context.durable().pending.map(item => item.agent_id), [RESTORABLE]);

    // Let the periodic reconciliation tick run against the surviving pane. A
    // revoked grant must not come back because the pane is still visible.
    const settled = await harness.waitForAsync(async () => {
      const snapshot = await context.dashboard(running.port);
      return snapshot.body.enablementRestore.revision === revokedAt && Array.isArray(snapshot.body.enablementRestore.present_agent_ids) ? snapshot.body.enablementRestore : null;
    }, 20000, 'a reconciliation tick after disable-all');
    assert.deepEqual(settled.authorized_agent_ids, [], 'nothing re-authorizes itself');
    assert.deepEqual(settled.remembered_grant_agent_ids, []);
    assert.deepEqual(settled.pending_agent_ids, [RESTORABLE], 'the remembered selection survives for explicit rebind');
    const preference = harness.detailFor(settled, RESTORABLE);
    assert.equal(preference.state, 'revoked');
    assert.ok(preference.observed_at, 'the revocation keeps its own time');
    assert.notEqual(preference.observed_at, settled.generated_at, 'a report timestamp never replaces a durable fact');
    assert.equal(settled.observed_at, settled.present_observed_at, 'the report cites the observation it really made');
    assert.ok(settled.present_agent_ids.includes(RESTORABLE), 'the pane is still present while unauthorized');
    assertNoMonitoredInference(settled);

    // An unreachable transport is uncertainty: the remembered selection and the
    // durable record both survive untouched.
    context.setTransportMode('incomplete');
    const blind = await harness.waitForAsync(async () => {
      const snapshot = await context.dashboard(running.port);
      const report = snapshot.body.enablementRestore;
      return report.present_agent_ids === null ? report : null;
    }, 20000, 'a reconciliation tick with an incomplete transport');
    assert.deepEqual(blind.authorized_agent_ids, []);
    assert.equal(blind.present_agent_ids, null, 'an unusable transport reports unknown presence, not absence');
    assert.equal(blind.observed_at, null, 'no observation, so no observation time is claimed');
    const blindRow = harness.detailFor(blind, RESTORABLE);
    assert.equal(blindRow.state, 'revoked', 'a durable revocation is not downgraded to uncertainty');
    assert.equal(blindRow.observed_at, preference.observed_at, 'the revocation time survives an blind tick');
    assert.equal(context.durable().pending.length, 1, 'an unreachable transport erased nothing');
  } finally {
    if (running) await harness.stopServer(running.child);
    context.agent.child.kill('SIGKILL');
    fs.rmSync(context.root, { recursive: true, force: true });
  }
});
