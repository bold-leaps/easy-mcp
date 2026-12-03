'use strict';

// Plan 07 regression: the remembered layers behave differently and are never
// conflated. A human deselection revokes authorization while keeping the
// non-authorizing preference for explicit rebind; forgetting erases the
// preference; opting out writes a durable revocation that dominates any later
// restoration; an absent inventory never erases a preference.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const harness = require('./disposable-agent-harness');

const AGENT = 'tab:0/pane:7';
const ABSENT = 'tab:0/pane:9';
const ADMIN = 'fixture-preference-admin';

function setup(prefix) {
  const root = harness.tempRoot(prefix);
  const home = path.join(root, 'home');
  const project = path.join(root, 'project');
  const bin = path.join(root, 'bin');
  const panesFile = path.join(root, 'panes.json');
  const modeFile = path.join(root, 'transport-mode');
  for (const directory of [home, project, bin]) fs.mkdirSync(directory, { recursive: true });
  const session = `easy-mcp-preference-${process.pid}-${Date.now()}`;
  const agent = harness.spawnAgentProcess({ binDir: bin, name: 'codex', cwd: project, paneId: 7, session });
  harness.writeZellijShim({ binDir: bin, panesFile, modeFile });
  harness.setTransportMode(modeFile, 'complete');
  const panes = [harness.paneEntry({ id: 7, command: `node ${agent.file}`, cwd: project })];
  harness.writePanes(panesFile, panes);

  const start = async () => {
    const port = await harness.freePort();
    const child = await harness.startServer(harness.serverEnvironment({
      home, port, project, session, zellijBin: path.join(bin, 'zellij'), admin: ADMIN
    }));
    return { port, child };
  };
  const settings = (port, body = null) => harness.request(port, '/api/settings', { method: body ? 'POST' : 'GET', admin: ADMIN, body });
  const durable = () => harness.readConfig(home).rememberedAgentWorkspaces[fs.realpathSync(project)];
  const setPanes = next => harness.writePanes(panesFile, next);
  return { root, home, project, panesFile, modeFile, session, agent, panes, start, settings, durable, setPanes };
}

test('deselection revokes authorization but keeps a rebindable preference', async () => {
  const context = setup('easy-mcp-preference-deselect-');
  let running;
  try {
    running = await context.start();
    const opted = await context.settings(running.port, { enabledAgents: [AGENT], rememberEnabledAgents: true });
    assert.deepEqual(opted.body.enabledAgents, [AGENT]);
    assert.equal(context.durable().grants.length, 1);

    // The human unticks the last pane. Authorization must die immediately
    // while the remembered preference survives for an explicit rebind.
    const deselected = await context.settings(running.port, { enabledAgents: [] });
    assert.deepEqual(deselected.body.enabledAgents, []);
    assert.deepEqual(deselected.body.enablementRestore.remembered_grant_agent_ids, []);
    assert.deepEqual(deselected.body.enablementRestore.pending_agent_ids, [AGENT]);
    const preference = harness.detailFor(deselected.body.enablementRestore, AGENT);
    assert.equal(preference.state, 'revoked');
    assert.equal(preference.reason, 'human_deselected');
    assert.equal(preference.requires_rebind, true);
    assert.equal(context.durable().grants.length, 0, 'the durable grant is revoked');
    assert.equal(context.durable().pending[0].agent_id, AGENT, 'the preference is not silently erased');
    await harness.stopServer(running.child);

    // Restart: the remembered preference must not restore itself.
    running = await context.start();
    const restarted = await context.settings(running.port);
    assert.deepEqual(restarted.body.enabledAgents, [], 'a deselected grant never returns on restart');
    assert.deepEqual(restarted.body.enablementRestore.desired_agent_ids, [AGENT]);
    assert.equal(harness.detailFor(restarted.body.enablementRestore, AGENT).state, 'revoked');

    // Explicit rebind through the authorized control plane restores it.
    const rebound = await context.settings(running.port, { enabledAgents: [AGENT], rememberEnabledAgents: true });
    assert.deepEqual(rebound.body.enabledAgents, [AGENT]);
    assert.equal(harness.detailFor(rebound.body.enablementRestore, AGENT).state, 'restored');
    assert.equal(context.durable().grants.length, 1);
  } finally {
    if (running) await harness.stopServer(running.child);
    context.agent.child.kill('SIGKILL');
    fs.rmSync(context.root, { recursive: true, force: true });
  }
});

test('forgetting erases preferences and opting out dominates restoration', async () => {
  const context = setup('easy-mcp-preference-forget-');
  let running;
  try {
    running = await context.start();
    await context.settings(running.port, { enabledAgents: [AGENT], rememberEnabledAgents: true });

    const forgotten = await context.settings(running.port, { forgetRememberedAgents: true });
    assert.deepEqual(forgotten.body.enablementRestore.desired_agent_ids, []);
    assert.equal(context.durable().grants.length, 0);
    assert.equal(context.durable().pending.length, 0);
    assert.equal(context.durable().policy, 'on', 'forgetting a preference is not an opt-out');
    await harness.stopServer(running.child);

    running = await context.start();
    const afterForget = await context.settings(running.port);
    assert.deepEqual(afterForget.body.enabledAgents, [], 'a forgotten selection cannot come back');
    assert.deepEqual(afterForget.body.enablementRestore.desired_agent_ids, []);

    // Opt-out writes a durable revocation that survives and dominates.
    await context.settings(running.port, { enabledAgents: [AGENT], rememberEnabledAgents: true });
    const optedOut = await context.settings(running.port, { rememberEnabledAgents: false });
    assert.equal(optedOut.body.rememberEnabledAgents, false);
    assert.equal(context.durable().revoked, true, 'turning off an active policy is a revocation');
    await harness.stopServer(running.child);

    running = await context.start();
    const afterOptOut = await context.settings(running.port);
    assert.deepEqual(afterOptOut.body.enabledAgents, []);
    assert.equal(afterOptOut.body.enablementRestore.skipped, 'remembered_enablement_revoked');
    assert.equal(harness.detailFor(afterOptOut.body.enablementRestore, AGENT).state, 'revoked');
  } finally {
    if (running) await harness.stopServer(running.child);
    context.agent.child.kill('SIGKILL');
    fs.rmSync(context.root, { recursive: true, force: true });
  }
});

test('a legacy preference reason is preserved rather than reclassified', async () => {
  const context = setup('easy-mcp-preference-legacy-');
  let running;
  try {
    // A record written by an older shape stored the reason under `reason`.
    // Reading it must not silently relabel the operator's stored state.
    fs.mkdirSync(path.join(context.home, '.easy-mcp'), { recursive: true });
    const workspace = fs.realpathSync(context.project);
    harness.writeJson(path.join(context.home, '.easy-mcp', 'config.json'), {
      rememberedAgentWorkspaces: {
        [workspace]: {
          version: 2, policy: 'on', revoked: false, revision: 1, grants: [],
          pending: [{
            agent_id: AGENT, workspace, workspace_generation: 'legacy-generation',
            session_id: 'legacy-session', pane_identity: 'legacy-pane', process_pid: 1,
            process_start_time_ticks: 1, reason: 'inventory_unavailable'
          }]
        }
      }
    });
    running = await context.start();
    const report = (await context.settings(running.port)).body.enablementRestore;
    assert.deepEqual(report.desired_agent_ids, [AGENT], 'a legacy preference is still visible');
    const detail = harness.detailFor(report, AGENT);
    assert.equal(detail.source, 'remembered_preference');
    assert.equal(detail.reason, 'inventory_unavailable');
    assert.equal(detail.state, 'observation_pending');
    assert.deepEqual((await context.settings(running.port)).body.enabledAgents, [], 'a preference is never a grant');
  } finally {
    if (running) await harness.stopServer(running.child);
    context.agent.child.kill('SIGKILL');
    fs.rmSync(context.root, { recursive: true, force: true });
  }
});

test('an inventory that no longer lists a remembered pane keeps the preference', async () => {
  const context = setup('easy-mcp-preference-inventory-');
  let running;
  try {
    running = await context.start();
    await context.settings(running.port, { enabledAgents: [AGENT], rememberEnabledAgents: true });
    assert.equal(context.durable().grants.length, 1);

    // A stale/partial inventory must not erase the remembered preference.
    context.setPanes([harness.paneEntry({ id: 9, command: 'node /nonexistent/easy-mcp-absent-codex', cwd: context.project })]);
    await new Promise(resolve => setTimeout(resolve, 5200));
    const gone = await context.settings(running.port);
    assert.deepEqual(gone.body.enabledAgents, [], 'an absent pane is not authorized');
    assert.deepEqual(gone.body.enablementRestore.desired_agent_ids, [AGENT], 'absence never erases the preference');
    assert.deepEqual(context.durable().grants.map(item => item.agent_id), [AGENT]);
    assert.equal(harness.detailFor(gone.body.enablementRestore, AGENT).state, 'missing');
    assert.equal(harness.detailFor(gone.body.enablementRestore, AGENT).requires_rebind, true);
    assert.equal(harness.detailFor(gone.body.enablementRestore, ABSENT), null, 'an unremembered pane is never inferred');
  } finally {
    if (running) await harness.stopServer(running.child);
    context.agent.child.kill('SIGKILL');
    fs.rmSync(context.root, { recursive: true, force: true });
  }
});
