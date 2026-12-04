'use strict';

// Plan 07 / R16-A2 proof: a remembered grant names one exact OS process, and
// grant, revocation and restart behaviour follows that exact process.
//
// Every identity assertion is checked against the real `/proc` record of the
// real disposable fixture process, not against what the server echoed back. A
// restart re-authorizes only the surviving exact process; the death of that
// process removes authorization without erasing the remembered selection; a
// replacement process in the same pane is refused; and after a durable
// revocation an explicit rebind mints a grant naming the new process.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const harness = require('./disposable-agent-harness');

const AGENT = 'tab:0/pane:7';
const SHELL = 'tab:0/pane:8';
const ADMIN = 'fixture-exact-process-admin';

// Independent /proc read: field 22 of /proc/<pid>/stat is the process start
// time in clock ticks, which is the second half of the lifetime identity.
function processLifetime(pid) {
  const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
  const close = stat.lastIndexOf(')');
  const fields = stat.slice(close + 2).split(' ');
  return { pid, start_time_ticks: Number(fields[19]) };
}

function setup(prefix) {
  const root = harness.tempRoot(prefix);
  const home = path.join(root, 'home');
  const project = path.join(root, 'project');
  const bin = path.join(root, 'bin');
  const panesFile = path.join(root, 'panes.json');
  const modeFile = path.join(root, 'transport-mode');
  for (const directory of [home, project, bin]) fs.mkdirSync(directory, { recursive: true });
  const session = `easy-mcp-exact-${process.pid}-${Date.now()}`;
  const agent = harness.spawnAgentProcess({ binDir: bin, name: 'codex', cwd: project, paneId: 7, session });
  harness.writeZellijShim({ binDir: bin, panesFile, modeFile });
  harness.setTransportMode(modeFile, 'complete');
  const grantedPane = () => harness.paneEntry({ id: 7, command: `node ${agent.file}`, cwd: project });
  harness.writePanes(panesFile, [grantedPane(), harness.paneEntry({ id: 8, command: '/bin/sh', cwd: project })]);

  const start = async () => {
    const port = await harness.freePort();
    const child = await harness.startServer(harness.serverEnvironment({
      home, port, project, session, zellijBin: path.join(bin, 'zellij'), admin: ADMIN
    }));
    return { port, child };
  };
  const settings = (port, body = null) => harness.request(port, '/api/settings', { method: body ? 'POST' : 'GET', admin: ADMIN, body });
  const durable = () => harness.readConfig(home).rememberedAgentWorkspaces[fs.realpathSync(project)];
  const setDurable = record => harness.writeJson(path.join(home, '.easy-mcp', 'config.json'), {
    ...harness.readConfig(home),
    rememberedAgentWorkspaces: { ...harness.readConfig(home).rememberedAgentWorkspaces, [fs.realpathSync(project)]: record }
  });
  const setPanes = panes => harness.writePanes(panesFile, panes);
  return { root, home, project, bin, panesFile, modeFile, session, agent, grantedPane, start, settings, durable, setDurable, setPanes };
}

function assertNamesExactProcess(grant, expected, label) {
  // The durable record must name this OS process and no other.
  assert.equal(grant.agent_id, AGENT, `${label}: the grant names the agent`);
  assert.equal(grant.process_pid, expected.pid, `${label}: the grant names the exact pid`);
  assert.equal(grant.process_start_time_ticks, expected.start_time_ticks, `${label}: the grant names the exact process start time`);
  assert.equal(grant.continuity?.process_lifetime?.pid, expected.pid, `${label}: continuity names the exact pid`);
  assert.equal(grant.continuity?.process_lifetime?.start_time_ticks, expected.start_time_ticks, `${label}: continuity names the exact lifetime`);
  assert.ok(typeof grant.session_id === 'string' && grant.session_id, `${label}: the grant is bound to one session`);
  assert.ok(typeof grant.pane_identity === 'string' && /^[0-9a-f]{16,}$/.test(grant.pane_identity), `${label}: the grant is bound to a stable pane identity`);
}

test('a grant names the exact process and only that process survives a restart', async () => {
  const context = setup('easy-mcp-exact-grant-');
  let running;
  try {
    running = await context.start();
    const opted = await context.settings(running.port, { enabledAgents: [AGENT, SHELL], rememberEnabledAgents: true });
    assert.equal(opted.status, 200);

    // The minted grant must equal the kernel's own record of the fixture.
    const truth = processLifetime(context.agent.child.pid);
    const grant = context.durable().grants[0];
    assert.equal(context.durable().grants.length, 1, 'only the verifiable identity is a grant');
    assertNamesExactProcess(grant, truth, 'minted grant');

    // A real restart re-authorizes exactly the surviving exact process.
    const beforeRestart = context.durable();
    await harness.stopServer(running.child);
    running = await context.start();
    const restarted = await context.settings(running.port);
    assert.deepEqual(restarted.body.enabledAgents, [AGENT], 'exactly one agent is re-authorized');
    assert.deepEqual(context.durable(), beforeRestart, 'a restart rewrites no durable decision');
    assert.notEqual(beforeRestart.grants[0].pane_identity, beforeRestart.pending[0].pane_identity, 'two panes keep distinct stable identities');
    const report = restarted.body.enablementRestore;
    assert.deepEqual(report.authorized_agent_ids, [AGENT]);
    assert.deepEqual(report.remembered_authorized_agent_ids, [AGENT]);
    assert.deepEqual(report.session_authorized_agent_ids, [], 'a fresh process has no session selection');
    assert.ok(report.present_agent_ids.includes(AGENT) && report.present_agent_ids.includes(SHELL));
    assert.deepEqual(report.present_unsupported_agent_ids, [SHELL]);
    assert.equal(harness.detailFor(report, AGENT).reason, 'exact_identity_match');

    // Kill the granted process and close its pane: authorization must end.
    context.agent.child.kill('SIGKILL');
    await harness.waitForAsync(async () => !harness.processAlive(context.agent.child.pid), 10000, 'fixture process to die');
    context.setPanes([harness.paneEntry({ id: 8, command: '/bin/sh', cwd: context.project })]);
    const gone = await harness.waitForAsync(async () => {
      const snapshot = await context.settings(running.port);
      return snapshot.body.enabledAgents.length === 0 ? snapshot.body : null;
    }, 20000, 'authorization to end after the granted process died');
    assert.deepEqual(gone.enabledAgents, [], 'a dead process keeps no authority');
    assert.deepEqual(gone.enablementRestore.authorized_agent_ids, []);
    assert.equal(harness.detailFor(gone.enablementRestore, AGENT).state, 'missing');
    assert.equal(harness.detailFor(gone.enablementRestore, AGENT).reason, 'agent_not_present');
    assert.equal(context.durable().grants.length, 1, 'absence revokes nothing and erases nothing');

    // A different process reusing the same pane is not the granted process.
    const replacement = harness.spawnAgentProcess({ binDir: context.bin, name: 'codex', cwd: context.project, paneId: 7, session: context.session });
    try {
      context.setPanes([context.grantedPane(), harness.paneEntry({ id: 8, command: '/bin/sh', cwd: context.project })]);
      const replaced = await harness.waitForAsync(async () => {
        const snapshot = await context.settings(running.port);
        const row = harness.detailFor(snapshot.body.enablementRestore, AGENT);
        return row && row.state === 'changed_identity' ? snapshot.body : null;
      }, 20000, 'the replacement pane to be refused');
      assert.deepEqual(replaced.enabledAgents, [], 'a recycled pane identity is never re-authorized');
      assert.equal(harness.detailFor(replaced.enablementRestore, AGENT).reason, 'identity_changed');
      assert.equal(context.durable().grants[0].process_pid, truth.pid, 'the durable grant still names the original process');
    } finally {
      replacement.child.kill('SIGKILL');
    }
  } finally {
    if (running) await harness.stopServer(running.child);
    context.agent.child.kill('SIGKILL');
    fs.rmSync(context.root, { recursive: true, force: true });
  }
});

test('a durable revocation survives restart and rebind names the new process', async () => {
  const context = setup('easy-mcp-exact-revoke-');
  let running;
  let replacement;
  try {
    running = await context.start();
    await context.settings(running.port, { enabledAgents: [AGENT], rememberEnabledAgents: true });
    const original = processLifetime(context.agent.child.pid);
    assertNamesExactProcess(context.durable().grants[0], original, 'initial grant');

    // An external durable revocation is honoured by the running process.
    const record = context.durable();
    context.setDurable({ ...record, policy: 'off', revoked: true, revision: record.revision + 1 });
    const revoked = await harness.waitForAsync(async () => {
      const snapshot = await context.settings(running.port);
      return snapshot.body.enabledAgents.length === 0 ? snapshot.body : null;
    }, 20000, 'the live server to honour a durable revocation');
    assert.equal(revoked.enablementRestore.skipped, 'remembered_enablement_revoked');
    await harness.stopServer(running.child);

    // A restart after revocation authorizes nothing and says why. The durable
    // record may still name the remembered item; naming it is not authority.
    running = await context.start();
    const afterRestart = await context.settings(running.port);
    assert.deepEqual(afterRestart.body.enabledAgents, [], 'a revocation is not undone by restart');
    assert.equal(afterRestart.body.enablementRestore.skipped, 'remembered_enablement_revoked');
    assert.deepEqual(afterRestart.body.enablementRestore.authorized_agent_ids, []);
    assert.deepEqual(afterRestart.body.enablementRestore.restored_agent_ids, []);
    assert.deepEqual(afterRestart.body.enablementRestore.remembered_grant_agent_ids, [AGENT], 'the remembered item is still visible');
    const revokedRow = harness.detailFor(afterRestart.body.enablementRestore, AGENT);
    assert.equal(revokedRow.state, 'revoked');
    assert.equal(revokedRow.reason, 'remembered_enablement_revoked');
    assert.equal(revokedRow.requires_rebind, true, 'only an explicit human rebind can restore authority');

    // The pane is replaced; an explicit human rebind must name the new process.
    context.agent.child.kill('SIGKILL');
    await harness.waitForAsync(async () => !harness.processAlive(context.agent.child.pid), 10000, 'original process to exit');
    replacement = harness.spawnAgentProcess({ binDir: context.bin, name: 'codex', cwd: context.project, paneId: 7, session: context.session });
    const rebound = await context.settings(running.port, {
      enabledAgents: [AGENT], rememberEnabledAgents: true,
      rememberedWorkspace: fs.realpathSync(context.project),
      rememberedInstallation: afterRestart.body.enablementRestore.installation_id,
      rememberedRevision: context.durable().revision
    });
    assert.equal(rebound.status, 200, 'the rebind control is scoped to this installation and revision');
    const newGrant = context.durable().grants[0];
    assertNamesExactProcess(newGrant, processLifetime(replacement.child.pid), 'rebound grant');

    // And that new exact process survives another restart.
    await harness.stopServer(running.child);
    running = await context.start();
    const final = await context.settings(running.port);
    assert.deepEqual(final.body.enabledAgents, [AGENT], 'the rebound exact process restores on restart');
    assert.equal(harness.detailFor(final.body.enablementRestore, AGENT).reason, 'exact_identity_match');
  } finally {
    if (running) await harness.stopServer(running.child);
    context.agent.child.kill('SIGKILL');
    if (replacement) replacement.child.kill('SIGKILL');
    fs.rmSync(context.root, { recursive: true, force: true });
  }
});
