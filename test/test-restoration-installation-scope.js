'use strict';

// Plan 07 regression: remembered grants are bound to this installation and
// workspace identity, and every layer (durable grant, live authorization,
// non-authorizing preference) stays separately observable across a real
// disposable server restart.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const harness = require('./disposable-agent-harness');

const AGENT = 'tab:0/pane:7';
const SHELL = 'tab:0/pane:8';

function setup(prefix) {
  const root = harness.tempRoot(prefix);
  const home = path.join(root, 'home');
  const project = path.join(root, 'project');
  const bin = path.join(root, 'bin');
  const panesFile = path.join(root, 'panes.json');
  const modeFile = path.join(root, 'transport-mode');
  for (const directory of [home, project, bin]) fs.mkdirSync(directory, { recursive: true });
  const session = `easy-mcp-restoration-${process.pid}-${Date.now()}`;
  const agent = harness.spawnAgentProcess({ binDir: bin, name: 'codex', cwd: project, paneId: 7, session });
  harness.writeZellijShim({ binDir: bin, panesFile, modeFile });
  harness.setTransportMode(modeFile, 'complete');
  harness.writePanes(panesFile, [
    harness.paneEntry({ id: 7, command: `node ${agent.file}`, cwd: project }),
    harness.paneEntry({ id: 8, command: '/bin/sh', cwd: project })
  ]);
  return { root, home, project, bin, panesFile, modeFile, session, agent };
}

async function start(context, port, extra = {}) {
  return harness.startServer(harness.serverEnvironment({
    home: context.home,
    port,
    project: context.project,
    session: context.session,
    zellijBin: path.join(context.bin, 'zellij'),
    admin: 'fixture-restoration-admin',
    extra
  }));
}

test('remembered grants restore only for the installation that minted them', async () => {
  const context = setup('easy-mcp-restoration-install-');
  const port = await harness.freePort();
  let server;
  try {
    // Default off: an existing live pane is never enabled or remembered.
    server = await start(context, port);
    const initial = await harness.request(port, '/api/settings', { method: 'GET', admin: 'fixture-restoration-admin' });
    assert.deepEqual(initial.body.enabledAgents, [], 'restoration must be opt-in');
    assert.equal(initial.body.enablementRestore.skipped, 'workspace_policy_disabled');

    // Opt in with one restorable identity and one session-only pane.
    const opted = await harness.request(port, '/api/settings', {
      method: 'POST', admin: 'fixture-restoration-admin', body: { enabledAgents: [AGENT, SHELL], rememberEnabledAgents: true }
    });
    assert.deepEqual(opted.body.enabledAgents, [AGENT, SHELL], 'both panes stay usable in this session');
    assert.deepEqual(opted.body.sessionOnlyAgents, [SHELL], 'the unverifiable pane is reported honestly');
    assert.deepEqual(opted.body.enablementRestore.restored_agent_ids, [AGENT]);
    assert.deepEqual(opted.body.enablementRestore.remembered_grant_agent_ids, [AGENT]);
    assert.deepEqual(opted.body.enablementRestore.pending_agent_ids, [SHELL]);

    const durable = harness.readConfig(context.home).rememberedAgentWorkspaces[fs.realpathSync(context.project)];
    assert.equal(durable.revoked, false, 'opt-in with no prior policy must not write a revocation tombstone');
    assert.equal(durable.grants.length, 1, 'only the exact verifiable identity becomes a grant');
    assert.equal(durable.grants[0].agent_id, AGENT);
    assert.equal(durable.grants[0].workspace, fs.realpathSync(context.project));
    assert.equal(durable.pending.length, 1);
    assert.equal(durable.pending[0].agent_id, SHELL);
    assert.equal(durable.pending[0].pending_reason, 'identity_not_restorable');
    await harness.stopServer(server);

    // Restart in the same installation with the same still-running process.
    const restartPort = await harness.freePort();
    server = await start(context, restartPort);
    const restarted = await harness.request(restartPort, '/api/settings', { method: 'GET', admin: 'fixture-restoration-admin' });
    assert.deepEqual(restarted.body.enabledAgents, [AGENT], 'only the verified surviving identity is re-authorized');
    const restoredDetail = harness.detailFor(restarted.body.enablementRestore, AGENT);
    assert.equal(restoredDetail.state, 'restored');
    assert.equal(restoredDetail.reason, 'exact_identity_match');
    const pendingDetail = harness.detailFor(restarted.body.enablementRestore, SHELL);
    assert.equal(pendingDetail.state, 'unsupported_identity', 'an unverifiable preference is not observation pending forever');
    assert.equal(pendingDetail.reason, 'identity_not_restorable');
    assert.equal(pendingDetail.requires_rebind, true);
    assert.deepEqual(restarted.body.enablementRestore.desired_agent_ids, [AGENT, SHELL], 'preferences survive the restart');
    await harness.stopServer(server);

    // The same durable record on a different installation must not carry over.
    const copiedHome = path.join(context.root, 'home-copied');
    fs.mkdirSync(path.join(copiedHome, '.easy-mcp'), { recursive: true });
    fs.copyFileSync(path.join(context.home, '.easy-mcp', 'config.json'), path.join(copiedHome, '.easy-mcp', 'config.json'));
    const copiedPort = await harness.freePort();
    server = await harness.startServer(harness.serverEnvironment({
      home: copiedHome,
      port: copiedPort,
      project: context.project,
      session: context.session,
      zellijBin: path.join(context.bin, 'zellij'),
      admin: 'fixture-restoration-admin'
    }));
    const copied = await harness.request(copiedPort, '/api/settings', { method: 'GET', admin: 'fixture-restoration-admin' });
    assert.deepEqual(copied.body.enabledAgents, [], 'a copied record never authorizes another installation');
    const mismatch = harness.detailFor(copied.body.enablementRestore, AGENT);
    assert.equal(mismatch.state, 'changed_identity');
    assert.equal(mismatch.reason, 'workspace_generation_mismatch');
    assert.equal(mismatch.scope_mismatch, true);
    assert.equal(mismatch.requires_rebind, true);

    // Explicit human rebind on the new installation mints a fresh grant.
    const rebound = await harness.request(copiedPort, '/api/settings', {
      method: 'POST', admin: 'fixture-restoration-admin', body: { enabledAgents: [AGENT], rememberEnabledAgents: true }
    });
    assert.deepEqual(rebound.body.enabledAgents, [AGENT]);
    const reboundDetail = harness.detailFor(rebound.body.enablementRestore, AGENT);
    assert.equal(reboundDetail.state, 'restored');
    assert.equal(reboundDetail.reason, 'exact_identity_match');
    const durableCopied = harness.readConfig(copiedHome).rememberedAgentWorkspaces[fs.realpathSync(context.project)];
    assert.equal(durableCopied.grants.length, 1);
    assert.notEqual(
      durableCopied.grants[0].workspace_generation,
      harness.readConfig(context.home).rememberedAgentWorkspaces[fs.realpathSync(context.project)].grants[0].workspace_generation,
      'the rebound grant is bound to the new installation identity'
    );
  } finally {
    await harness.stopServer(server);
    context.agent.child.kill('SIGKILL');
    fs.rmSync(context.root, { recursive: true, force: true });
  }
});

test('replacement and inventory loss never restore or erase remembered state', async () => {
  const context = setup('easy-mcp-restoration-replace-');
  const port = await harness.freePort();
  let server;
  try {
    server = await start(context, port);
    const opted = await harness.request(port, '/api/settings', {
      method: 'POST', admin: 'fixture-restoration-admin', body: { enabledAgents: [AGENT], rememberEnabledAgents: true }
    });
    assert.deepEqual(opted.body.enabledAgents, [AGENT]);
    await harness.stopServer(server);

    // The granted process dies and a different process takes the same pane id.
    context.agent.child.kill('SIGKILL');
    await harness.waitFor(() => !harness.processAlive(context.agent.child.pid), 5000, 'fixture process to exit');
    const replacement = harness.spawnAgentProcess({ binDir: context.bin, name: 'codex', cwd: context.project, paneId: 7, session: context.session });
    const restartPort = await harness.freePort();
    server = await start(context, restartPort);
    const afterReplacement = await harness.request(restartPort, '/api/settings', { method: 'GET', admin: 'fixture-restoration-admin' });
    assert.deepEqual(afterReplacement.body.enabledAgents, [], 'a recycled pane identity is never re-authorized');
    const detail = harness.detailFor(afterReplacement.body.enablementRestore, AGENT);
    assert.equal(detail.state, 'changed_identity');
    assert.equal(detail.reason, 'identity_changed');
    assert.equal(detail.requires_rebind, true);
    assert.deepEqual(afterReplacement.body.enablementRestore.desired_agent_ids, [AGENT], 'the remembered preference survives replacement');

    // Transport loss is uncertainty: nothing is authorized and nothing is lost.
    harness.setTransportMode(context.modeFile, 'incomplete');
    await new Promise(resolve => setTimeout(resolve, 5200));
    const observed = await harness.request(restartPort, '/api/settings', { method: 'GET', admin: 'fixture-restoration-admin' });
    assert.deepEqual(observed.body.enabledAgents, []);
    const pending = harness.detailFor(observed.body.enablementRestore, AGENT);
    assert.equal(pending.state, 'observation_pending');
    assert.deepEqual(observed.body.enablementRestore.desired_agent_ids, [AGENT]);
    harness.setTransportMode(context.modeFile, 'complete');
    await new Promise(resolve => setTimeout(resolve, 5200));
    const recovered = await harness.request(restartPort, '/api/settings', { method: 'GET', admin: 'fixture-restoration-admin' });
    assert.deepEqual(recovered.body.enabledAgents, [], 'recovered observation still authorizes nothing without an exact grant match');
    assert.equal(harness.detailFor(recovered.body.enablementRestore, AGENT).state, 'changed_identity');
    replacement.child.kill('SIGKILL');
  } finally {
    await harness.stopServer(server);
    context.agent.child.kill('SIGKILL');
    fs.rmSync(context.root, { recursive: true, force: true });
  }
});
