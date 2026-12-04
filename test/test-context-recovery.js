'use strict';

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { describe, it } = require('node:test');
const { detect413Fault, createStore, createFixtureHandover } = require('../lib/context-recovery');
const { createRecoveryActionController } = require('../lib/context-recovery-actions');
const { statusResult } = require('../lib/zellij');
const { createZellijController } = require('../lib/zellij');

const separator = '────────────────────────────────────────────────────────────────────────';
const footer = '0.0%/262k (auto) (openrouter) moonshotai/kimi-k2.6 • medium';
function nginx() { return '<head><title>413 Request Entity Too Large</title></head>\n<body>\n<center><h1>413 Request Entity Too Large</h1></center>\n<hr><center>nginx/1.24.0 (Ubuntu)</center>\n</body>\n</html>'; }
function activePi(error, body = '') { return [`Error: 413 <html>`, body || error, separator, separator, '~/repos/ai/bos (main)', footer].filter(Boolean).join('\n'); }
function editor() { return { draftPresent: false }; }

describe('context recovery', () => {
  it('detects an active sanitized nginx error only with an empty PiG editor footer', () => {
    assert.equal((activePi(nginx()).match(/<html>/gi) || []).length, 1);
    const fault = detect413Fault({ screen: activePi(nginx()), adapter: 'pig', editorEvidence: editor(), agentId: 'tab:1/pane:2', sessionId: 'sess-1', paneIdentity: 'pane-proof', workspace: '/workspace/project' });
    assert.equal(fault.category, 'request_too_large');
    assert.equal(fault.diagnosis, 'proxy_or_request_body_limit');
    assert.equal(fault.scope, 'ephemeral_observation');
    assert.equal(fault.session_identity_state, 'unknown');
    assert.equal(fault.context_exhausted, null);
    assert.equal(fault.http_status, 413);
    assert(!JSON.stringify(fault).includes('nginx/1.24.0'));
    assert.equal(detect413Fault({ screen: activePi(nginx()), adapter: 'codex', editorEvidence: editor() }), null);
  });

  it('does not claim native-provider provenance from terminal text and marks ambiguity unknown', () => {
    const provider = detect413Fault({ screen: activePi('provider context limit'), adapter: 'pi', editorEvidence: editor() });
    assert.equal(provider.observation_state, 'unknown');
    assert.equal(provider.source, 'terminal_evidence');
    const ambiguous = detect413Fault({ screen: activePi('unclassified output'), adapter: 'pi', editorEvidence: editor() });
    assert.equal(ambiguous.observation_state, 'unknown');
    assert.equal(ambiguous.confidence, 0.2);
  });

  it('rejects or marks historical, quoted, stale, draft, menu, partial, and later-prompt evidence unknown', () => {
    const cases = [
      activePi('assistant said: "Error: 413 Request Entity Too Large"'),
      `old scrollback\n${activePi(nginx())}`,
      activePi(nginx(), 'review this draft'),
      `${activePi(nginx())}\nSelect a model:\n1. Keep current`,
      'Error: 413 Request Entity Too Large\npartial html\n' + separator
    ];
    for (const screen of cases) {
      const fault = detect413Fault({ screen, adapter: 'pi', editorEvidence: editor() });
      assert(!fault || fault.observation_state === 'unknown');
    }
    const draft = detect413Fault({ screen: activePi(nginx(), 'review this draft'), adapter: 'pi', editorEvidence: { draftPresent: true } });
    assert.equal(draft.observation_state, 'unknown');
    const menuWithout413 = detect413Fault({ screen: `${separator}\n${separator}\nSelect a model:\n1. Keep current`, adapter: 'pi', editorEvidence: null });
    assert.equal(menuWithout413, null);
  });

  it('suppresses off policy and uses stable identity without fabricated task/session IDs', () => {
    const args = { screen: activePi(nginx()), adapter: 'pi', editorEvidence: editor(), agentId: 'tab:1/pane:2', paneIdentity: 'pane-proof', workspace: '/workspace/project' };
    assert.equal(detect413Fault({ ...args, contextRecoveryMode: 'off' }), null);
    const first = detect413Fault(args); const second = detect413Fault(args);
    assert.equal(first.fault_id, second.fault_id);
    assert.equal(first.session_id, null);
    assert.equal(first.active_task_id, null);
    assert.equal(first.scope, 'ephemeral_observation');
  });

  it('surfaces the same fault through the live PiG status classifier', () => {
    const pane = { id: 2, tabId: 1, agentId: 'tab:1/pane:2', command: 'pig', title: 'pig', tabName: 'PiG', exited: false, held: false };
    const result = statusResult(pane, activePi(nginx()), null, 1700000000000, { sessionId: 'sess-1', paneIdentity: 'pane-proof', workspace: '/workspace/project' });
    assert.equal(result.context_fault.observation_state, 'detected');
    assert.equal(result.context_fault.diagnosis, 'proxy_or_request_body_limit');
    const active = statusResult(pane, `${activePi(nginx())}\n⠧ Working`, null, 1700000000000, { sessionId: 'sess-1', paneIdentity: 'pane-proof', workspace: '/workspace/project' });
    assert.equal(active.context_fault.observation_state, 'unknown');
  });

  it('creates one scoped live journal observation across repeated polls and suppresses off policy', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-live-recovery-'));
    const workspace = '/workspace/live';
    const paneJson = JSON.stringify([{ id: 2, tab_id: 1, tab_name: 'PiG', title: 'pig', pane_command: 'pig', pane_cwd: workspace }]);
    let mode = 'suggest';
    const store = createStore({ dir, clock: () => 1700000000000 });
    const controller = createZellijController({ env: { ZELLIJ: '1', ZELLIJ_SESSION_NAME: 'session-live' }, contextRecoveryMode: () => mode, projectRoot: () => workspace, contextRecoveryStore: store,
      execSync: (file, args) => args[0] === '--version' ? 'zellij 0.40' : paneJson,
      exec: async (file, args) => args.includes('dump-screen') ? { stdout: activePi(nginx()), stderr: '' } : { stdout: '', stderr: '' } });
    const agent = 'tab:1/pane:2';
    const first = await controller.statusSnapshot([agent]);
    const second = await controller.statusSnapshot([agent]);
    assert.equal(first.agents[0].context_fault.journal_state, 'ephemeral');
    assert.equal(first.agents[0].context_fault.continuity, 'unproven_mutable_pane');
    assert.equal(second.agents[0].context_fault.recovery_id, undefined);
    assert.equal(store.list().length, 0);
    await assert.rejects(() => controller.statusSnapshot([agent], 'tab:9/pane:9'), /not enabled/);
    mode = 'off';
    const off = await controller.statusSnapshot([agent], agent);
    assert.equal(off.agents[0].context_fault, null);
  });

  it('journals only verified scope, deduplicates within scope, enforces attempts, and reports corruption', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-recovery-'));
    const store = createStore({ dir, clock: () => 1700000000000 });
    const fault = detect413Fault({ screen: activePi(nginx()), adapter: 'pig', editorEvidence: editor(), agentId: 'tab:1/pane:2', sessionId: 'sess-1', paneIdentity: 'pane-proof', workspace: '/workspace/project' });
    const scope = { fault, idempotencyKey: fault.fault_id, workspace: '/workspace/project', sessionId: 'sess-1', agentId: 'tab:1/pane:2', paneIdentity: 'pane-proof' };
    const one = store.begin(scope);
    assert.equal(store.begin(scope).recovery_id, one.recovery_id);
    assert.equal(store.transition(one.recovery_id, 'diagnosed').stage, 'diagnosed');
    assert.equal(store.observeRestart(one.recovery_id).action_taken, false);
    assert.throws(() => store.transition(one.recovery_id, 'compacting'), /invalid_recovery_transition/);
    const second = store.begin({ ...scope, idempotencyKey: 'second' });
    assert.notEqual(second.recovery_id, one.recovery_id);
    assert.throws(() => store.begin({ ...scope, idempotencyKey: 'third' }), /recovery_attempt_cap/);
    const otherFault = detect413Fault({ screen: activePi(nginx()), adapter: 'pi', editorEvidence: editor(), agentId: 'tab:2/pane:3', sessionId: 'sess-2', paneIdentity: 'pane-other', workspace: '/workspace/other' });
    store.begin({ fault: otherFault, idempotencyKey: otherFault.fault_id, workspace: '/workspace/other', sessionId: 'sess-2', agentId: 'tab:2/pane:3', paneIdentity: 'pane-other' });
    assert.equal(store.list().filter(item => item.scope.workspace === '/workspace/project').length, 2);
    assert.equal(store.cancel(one.recovery_id).stage, 'cancelled');
    fs.writeFileSync(path.join(dir, 'journal.json'), '{corrupt');
    assert.equal(store.health().state, 'corrupt');
    assert.throws(() => store.begin({ ...scope, idempotencyKey: 'fourth' }), /journal_corrupt/);
    fs.rmSync(path.join(dir, 'journal.json'));
    fs.symlinkSync(path.join(dir, 'missing-journal'), path.join(dir, 'journal.json'));
    assert.equal(store.health().error_code, 'journal_symlink_rejected');
  });

  it('keeps handover fixture bounded and deterministic', () => {
    const a = createFixtureHandover({ recoveryId: 'recovery-1', taskId: 'task-1', sessionId: 'sess-1', summary: 'bounded', nextAction: 'manual review' });
    const b = createFixtureHandover({ recoveryId: 'recovery-1', taskId: 'task-1', sessionId: 'sess-1', summary: 'bounded', nextAction: 'manual review' });
    assert.equal(a.sha256, b.sha256);
    assert(a.summary.length <= 4000);
  });
});

it('recovery actions require consent, persist receipts, and never retry uncertainty', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-recovery-actions-'));
  let calls = 0;
  const store = createStore({ dir, clock: () => 1000 });
  const record = store.begin({ fault: { observation_state: 'detected', adapter: 'pig', diagnosis: 'proxy_or_request_body_limit', confidence: 0.9, evidence: 'fixture' }, idempotencyKey: 'action-1', workspace: '/tmp/project', sessionId: 'session', agentId: 'agent', paneIdentity: 'pane' });
  const controller = createRecoveryActionController({ store, consent: () => true, adapter: { capabilities: () => ({ compaction: true, new_session: true, bootstrap: true, session_binding: { session_id: 'session', agent_id: 'agent', pane_identity: 'pane', workspace: '/tmp/project' } }), compact() { calls += 1; return { state: 'uncertain', evidence: 'response_lost' }; }, newSession() { return { state: 'confirmed', receipt: 'session-2' }; }, bootstrap() { return { state: 'acknowledged', receipt: 'bootstrap-1' }; } } });
  const handover = controller.prepareHandover(record.recovery_id, { taskId: 'task', sessionId: 'session', summary: 'bounded', nextAction: 'manual review', idempotencyKey: 'h1' });
  assert.equal(handover.recovery_id, record.recovery_id);
  const uncertain = controller.requestCompaction(record.recovery_id, { idempotencyKey: 'c1' });
  assert.equal(uncertain.state, 'uncertain');
  assert.equal(controller.requestCompaction(record.recovery_id, { idempotencyKey: 'c1' }).state, 'uncertain');
  assert.equal(calls, 1);
  const latest = store.get(record.recovery_id);
  assert.equal(latest.handover.recovery_id, record.recovery_id);
  assert.ok(latest.action_receipts.length >= 2);
  fs.rmSync(dir, { recursive: true, force: true });
});

it('new-session and bootstrap require explicit consent and capability', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-recovery-consent-'));
  const store = createStore({ dir });
  const record = store.begin({ fault: { observation_state: 'detected', adapter: 'pig', diagnosis: 'x', confidence: 0.2, evidence: 'fixture' }, idempotencyKey: 'consent-1', workspace: '/tmp/project', sessionId: 'session', agentId: 'agent', paneIdentity: 'pane' });
  const controller = createRecoveryActionController({ store, adapter: { capabilities: () => ({ new_session: true }), newSession() { return { state: 'confirmed' }; } }, consent: () => false });
  assert.throws(() => controller.requestNewSession(record.recovery_id), /consent/);
  fs.rmSync(dir, { recursive: true, force: true });
});

it('recovery reserves actions durably, marks thrown transport uncertain, and binds bootstrap to the new session', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-recovery-binding-'));
  const store = createStore({ dir, clock: () => 1000 });
  const scope = { workspace: '/tmp/project', sessionId: 'old-session', agentId: 'agent', paneIdentity: 'pane' };
  const fault = { observation_state: 'detected', adapter: 'pig', diagnosis: 'x', confidence: 0.9, evidence: 'fixture' };
  const failed = store.begin({ fault, idempotencyKey: 'thrown', ...scope });
  let thrownCalls = 0;
  const thrown = createRecoveryActionController({ store, consent: () => true, adapter: { capabilities: () => ({ compaction: true, session_binding: { session_id: 'old-session', agent_id: 'agent', pane_identity: 'pane', workspace: '/tmp/project' } }), compact() { thrownCalls += 1; throw new Error('lost'); } } });
  assert.equal(thrown.requestCompaction(failed.recovery_id, { idempotencyKey: 'compact-throw' }).state, 'uncertain');
  assert.equal(thrown.requestCompaction(failed.recovery_id, { idempotencyKey: 'compact-throw' }).state, 'uncertain');
  assert.equal(thrownCalls, 1);
  assert.equal(store.get(failed.recovery_id).action_receipts.find(item => item.kind === 'compact').state, 'uncertain');

  const record = store.begin({ fault, idempotencyKey: 'successful', ...scope });
  let currentBinding = { session_id: 'old-session', agent_id: 'agent', pane_identity: 'pane', workspace: '/tmp/project' };
  let bootstrapInput;
  const adapter = {
    capabilities: () => ({ compaction: true, new_session: true, bootstrap: true, session_binding: currentBinding }),
    compact() { return { state: 'succeeded', receipt: 'compact-1' }; },
    newSession() { currentBinding = { session_id: 'new-session', agent_id: 'agent', pane_identity: 'pane', workspace: '/tmp/project' }; return { state: 'confirmed', receipt: 'session-2', session_binding: currentBinding }; },
    bootstrap(input) { bootstrapInput = input; return { state: 'acknowledged', receipt: 'bootstrap-1' }; }
  };
  const controller = createRecoveryActionController({ store, consent: () => true, adapter });
  store.transition(record.recovery_id, 'diagnosed');
  controller.requestCompaction(record.recovery_id, { idempotencyKey: 'compact-ok' });
  controller.prepareHandover(record.recovery_id, { sessionId: 'old-session', summary: 'bounded', nextAction: 'continue' });
  store.transition(record.recovery_id, 'handover_required');
  store.transition(record.recovery_id, 'handover_requested');
  store.transition(record.recovery_id, 'handover_ready');
  const session = controller.requestNewSession(record.recovery_id, { idempotencyKey: 'new-session' });
  assert.equal(session.state, 'confirmed');
  const handover = store.get(record.recovery_id).handover;
  assert.equal(controller.bootstrap(record.recovery_id, { handover, idempotencyKey: 'bootstrap' }).state, 'acknowledged');
  assert.deepEqual(bootstrapInput.handover, handover);
  assert.deepEqual(store.get(record.recovery_id).handover, handover);
  assert.equal(Object.prototype.hasOwnProperty.call(handover, 'reporting_guidance'), false);
  assert.match(bootstrapInput.reporting_guidance, /submit_issue_report only if your authenticated connection discovers and permits it/);
  assert.match(bootstrapInput.reporting_guidance, /do not recursively report/);
  assert.ok(!bootstrapInput.reporting_guidance.includes(scope.workspace));
  assert.equal(store.get(record.recovery_id).stage, 'recovered');
  fs.rmSync(dir, { recursive: true, force: true });
});

it('new-session binding is validated before an acknowledged receipt is persisted', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-recovery-binding-reject-'));
  try {
    const store = createStore({ dir });
    const scope = { workspace: '/tmp/project', sessionId: 'old-session', agentId: 'agent', paneIdentity: 'pane' };
    const record = store.begin({ fault: { observation_state: 'detected', adapter: 'pig', diagnosis: 'x', confidence: 0.9, evidence: 'fixture' }, idempotencyKey: 'binding-reject', ...scope });
    let binding = { session_id: 'old-session', agent_id: 'agent', pane_identity: 'pane', workspace: '/tmp/project' };
    const controller = createRecoveryActionController({ store, consent: () => true, adapter: {
      capabilities: () => ({ compaction: true, new_session: true, session_binding: binding }),
      compact: () => ({ state: 'succeeded', receipt: 'compact-1' }),
      newSession: () => ({ state: 'confirmed', receipt: 'session-1', session_binding: binding })
    } });
    store.transition(record.recovery_id, 'diagnosed');
    controller.requestCompaction(record.recovery_id, { idempotencyKey: 'compact' });
    controller.prepareHandover(record.recovery_id, { sessionId: 'old-session', summary: 'bounded', nextAction: 'continue' });
    store.transition(record.recovery_id, 'handover_required');
    store.transition(record.recovery_id, 'handover_requested');
    store.transition(record.recovery_id, 'handover_ready');
    assert.throws(() => controller.requestNewSession(record.recovery_id, { idempotencyKey: 'new-session-invalid' }), /new_session_binding_mismatch/);
    const action = store.get(record.recovery_id).action_receipts.find(item => item.kind === 'new_session');
    assert.equal(action.state, 'failed');
    assert.equal(action.receipt, '');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});
