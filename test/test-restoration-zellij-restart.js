'use strict';

// Plan 07 installed-transport acceptance. This is opt-in because it creates
// and destroys a private Zellij session with real agent processes; it never
// targets the caller's session. It exists because synthetic pane fixtures
// cannot prove that a surviving real process is restored, that a plain shell
// pane is honestly reported as session-only, or that a real workspace switch
// and durable revocation behave correctly across an actual server restart.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const harness = require('./disposable-agent-harness');

const ADMIN = 'fixture-zellij-admin';
const ZELLIJ_BIN = process.env.EASY_MCP_ZELLIJ_BIN || '/usr/local/bin/zellij';
const REAL = process.env.EASY_MCP_RUN_ZELLIJ_ACCEPTANCE === '1';
const SKIP = !REAL || !fs.existsSync(ZELLIJ_BIN) || process.platform !== 'linux'
  ? 'set EASY_MCP_RUN_ZELLIJ_ACCEPTANCE=1 with an installed Zellij to run'
  : false;
let sessionSequence = 0;

// Socket paths are length limited, so the root and the session name stay
// short while remaining unique to this process.
function sessionName() {
  sessionSequence += 1;
  return `z${process.pid}-${sessionSequence}`;
}

async function setup(prefix) {
  const root = harness.shortTempRoot(prefix);
  const home = path.join(root, 'home');
  const project = path.join(root, 'project');
  const other = path.join(root, 'other');
  const bin = path.join(root, 'bin');
  const sockets = path.join(root, 'sockets');
  for (const directory of [home, project, other, bin]) fs.mkdirSync(directory, { recursive: true });
  const session = sessionName();
  // The session's first pane is an ordinary shell: exactly the topology a
  // human has when they enable existing terminal panes as agents.
  harness.createDisposableSession({ zellijBin: ZELLIJ_BIN, socketDir: sockets, session, cwd: project });
  const executable = harness.writeAgentExecutable({ binDir: bin, name: 'codex' });
  harness.runDisposablePane({ zellijBin: ZELLIJ_BIN, socketDir: sockets, session, file: executable, cwd: project });
  const start = async () => {
    const port = await harness.freePort();
    const child = await harness.startServer(harness.serverEnvironment({
      home, port, project, session, socketDir: sockets, zellijBin: ZELLIJ_BIN, admin: ADMIN
    }));
    return { port, child };
  };
  const settings = (port, body = null) => harness.request(port, '/api/settings', { method: body ? 'POST' : 'GET', admin: ADMIN, body });
  const dashboard = port => harness.request(port, '/api/dashboard', { admin: ADMIN });
  const durable = () => harness.readConfig(home).rememberedAgentWorkspaces[fs.realpathSync(project)];
  return { root, home, project, other, bin, sockets, session, start, settings, dashboard, durable };
}

async function panesFor(context, running) {
  const snapshot = await context.dashboard(running.port);
  const panes = snapshot.body.zellij.panes;
  const agentPane = await harness.waitFor(
    () => panes.find(pane => String(pane.command || '').endsWith('/codex') && pane.processIdentity?.pid),
    20000,
    'a disposable agent pane with a verified process identity'
  );
  const shellPane = panes.find(pane => !String(pane.command || '').endsWith('/codex'));
  return { agentPane, shellPane };
}

test('a real server restart restores only the exact surviving grant', { skip: SKIP }, async () => {
  const context = await setup('emrst');
  let running;
  try {
    running = await context.start();
    const initial = await context.settings(running.port);
    assert.deepEqual(initial.body.enabledAgents, [], 'restoration is opt-in, never inherited');
    assert.equal(initial.body.enablementRestore.skipped, 'workspace_policy_disabled');

    const { agentPane, shellPane } = await panesFor(context, running);
    const enabled = await context.settings(running.port, { enabledAgents: [agentPane.agentId, shellPane.agentId], rememberEnabledAgents: false });
    assert.deepEqual(enabled.body.enabledAgents.sort(), [agentPane.agentId, shellPane.agentId].sort(), 'a memory-only selection enables both real panes');
    assert.deepEqual(enabled.body.sessionOnlyAgents, [shellPane.agentId], 'the shell pane is reported as not restorable, not silently trusted');

    // Memory-only selections must survive the periodic reconciler.
    await new Promise(resolve => setTimeout(resolve, 10400));
    const ticked = await context.settings(running.port);
    assert.deepEqual(ticked.body.enabledAgents.sort(), [agentPane.agentId, shellPane.agentId].sort(), 'reconciliation must not erase a current-session selection');

    const opted = await context.settings(running.port, { enabledAgents: [agentPane.agentId, shellPane.agentId], rememberEnabledAgents: true });
    assert.equal(context.durable().grants.length, 1, 'only the exact verifiable process lifetime becomes a durable grant');
    assert.equal(context.durable().grants[0].agent_id, agentPane.agentId);
    assert.equal(context.durable().pending[0].agent_id, shellPane.agentId);
    assert.deepEqual(opted.body.enabledAgents.sort(), [agentPane.agentId, shellPane.agentId].sort(), 'opting in must not drop a live selection');
    await harness.stopServer(running.child);

    // Real restart while both Zellij panes keep running.
    running = await context.start();
    const restarted = await context.settings(running.port);
    assert.deepEqual(restarted.body.enabledAgents, [agentPane.agentId], 'only the verified surviving identity is re-authorized');
    assert.equal(harness.detailFor(restarted.body.enablementRestore, agentPane.agentId).state, 'restored');
    const shellDetail = harness.detailFor(restarted.body.enablementRestore, shellPane.agentId);
    assert.equal(shellDetail.state, 'unsupported_identity');
    assert.equal(shellDetail.reason, 'identity_not_restorable');
    assert.deepEqual(restarted.body.enablementRestore.desired_agent_ids.sort(), [agentPane.agentId, shellPane.agentId].sort(), 'the remembered preference survives the restart');

    // A -> B -> A: an unrelated workspace inherits nothing.
    await harness.request(running.port, '/api/set-project', { method: 'POST', admin: ADMIN, body: { path: context.other } });
    const elsewhere = await context.settings(running.port);
    assert.deepEqual(elsewhere.body.enabledAgents, [], 'no cross-workspace grant');
    assert.deepEqual(elsewhere.body.enablementRestore.desired_agent_ids, [], 'the other workspace has no remembered state');
    await harness.request(running.port, '/api/set-project', { method: 'POST', admin: ADMIN, body: { path: context.project } });
    const back = await context.settings(running.port);
    assert.deepEqual(back.body.enabledAgents, [agentPane.agentId], 'the original workspace grant survives a round trip');
    await harness.stopServer(running.child);

    // A durable revocation written elsewhere dominates in-flight restoration.
    running = await context.start();
    assert.deepEqual((await context.settings(running.port)).body.enabledAgents, [agentPane.agentId]);
    const configFile = path.join(context.home, '.easy-mcp', 'config.json');
    const config = harness.readConfig(context.home);
    const key = fs.realpathSync(context.project);
    config.rememberedAgentWorkspaces[key] = { ...config.rememberedAgentWorkspaces[key], policy: 'off', revoked: true, revision: config.rememberedAgentWorkspaces[key].revision + 1 };
    harness.writeJson(configFile, config);
    await new Promise(resolve => setTimeout(resolve, 5200));
    const revoked = await context.settings(running.port);
    assert.deepEqual(revoked.body.enabledAgents, [], 'a durable revocation removes live authorization within a tick');
    assert.equal(revoked.body.enablementRestore.skipped, 'remembered_enablement_revoked');

    // Explicit rebind is the only way back, and it survives the next restart.
    const rebound = await context.settings(running.port, { enabledAgents: [agentPane.agentId], rememberEnabledAgents: true });
    assert.deepEqual(rebound.body.enabledAgents, [agentPane.agentId]);
    await harness.stopServer(running.child);
    running = await context.start();
    assert.deepEqual((await context.settings(running.port)).body.enabledAgents, [agentPane.agentId], 'an explicitly rebound grant restores on restart');

    // Disable-all revokes authorization but keeps the preference rebindable.
    const disabled = await context.settings(running.port, { enabledAgents: [] });
    assert.deepEqual(disabled.body.enabledAgents, []);
    assert.deepEqual(disabled.body.enablementRestore.remembered_grant_agent_ids, [], 'disable-all revokes the durable grant');
    assert.ok(disabled.body.enablementRestore.pending_agent_ids.includes(agentPane.agentId), 'the deselected preference stays rebindable');
    await harness.stopServer(running.child);
    running = await context.start();
    const afterDisable = await context.settings(running.port);
    assert.deepEqual(afterDisable.body.enabledAgents, [], 'a deselected grant never returns by itself');
    assert.equal(harness.detailFor(afterDisable.body.enablementRestore, agentPane.agentId).state, 'revoked');
  } finally {
    if (running) await harness.stopServer(running.child);
    harness.killDisposableSession({ socketDir: context.sockets, session: context.session });
    fs.rmSync(context.root, { recursive: true, force: true });
  }
});

test('a replaced or unreachable real session restores nothing and forgets nothing', { skip: SKIP }, async () => {
  const context = await setup('emrpl');
  let running;
  try {
    running = await context.start();
    const { agentPane } = await panesFor(context, running);
    await context.settings(running.port, { enabledAgents: [agentPane.agentId], rememberEnabledAgents: true });
    assert.equal(context.durable().grants.length, 1);
    await harness.stopServer(running.child);

    // The granted process dies while the server is down.
    process.kill(agentPane.processIdentity.pid, 'SIGKILL');
    await harness.waitFor(() => !harness.processAlive(agentPane.processIdentity.pid), 5000, 'granted agent process to exit');
    running = await context.start();
    const afterReplacement = await context.settings(running.port);
    assert.deepEqual(afterReplacement.body.enabledAgents, [], 'a dead grant is never re-authorized');
    const detail = harness.detailFor(afterReplacement.body.enablementRestore, agentPane.agentId);
    assert.ok(['missing', 'changed_identity'].includes(detail.state), `unexpected state ${detail.state}`);
    assert.equal(detail.requires_rebind, true);
    assert.deepEqual(afterReplacement.body.enablementRestore.desired_agent_ids, [agentPane.agentId], 'the remembered preference survives');

    // Transport loss is uncertainty: nothing is authorized and nothing erased.
    harness.killDisposableSession({ socketDir: context.sockets, session: context.session });
    await new Promise(resolve => setTimeout(resolve, 12000));
    const unreachable = await context.settings(running.port);
    assert.deepEqual(unreachable.body.enabledAgents, []);
    assert.deepEqual(unreachable.body.enablementRestore.desired_agent_ids, [agentPane.agentId], 'an unreachable transport never erases preferences');
  } finally {
    if (running) await harness.stopServer(running.child);
    harness.killDisposableSession({ socketDir: context.sockets, session: context.session });
    fs.rmSync(context.root, { recursive: true, force: true });
  }
});
