'use strict';

// Independent correction contract for the pending-Enter feature. Each test
// asserts the REQUIRED post-fix behavior of the direct-main corrective
// change (requested-agent binding, current durable-record CAS read,
// instruction reference privacy, and safe-composer target checks). On the
// unfixed base these cases reproduce the real defects instead of passing:
// a foreign caller agent reaches the effect, a stale controller cache
// double-enters, a world-readable instruction file is accepted, and Enter
// is dispatched at a target observed held immediately before the effect.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');

const TEST_STORAGE_PARENT = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-pending-correct-'));
const TEST_STORAGE = path.join(TEST_STORAGE_PARENT, 'storage');
process.env.EASY_MCP_AGENT_STORAGE_DIR = TEST_STORAGE;
test.after(() => fs.rmSync(TEST_STORAGE_PARENT, { recursive: true, force: true }));

const { createZellijController } = require('../lib/zellij');
const deliveryStore = require('../lib/delivery-store');
const { protectWindowsPrivatePath } = require('../lib/windows-metadata-move');

const SESSION = 'pending-correct';
const PANE_ONE = { id: 1, tab_id: 1, tab_name: 'Work', title: 'Codex', pane_command: 'bash', process_identity: { family: 'codex', source: 'fixture_process' }, pane_cwd: '/repo', is_focused: true, is_plugin: false, exited: false, is_exited: false, is_held: false, is_suppressed: false, is_selectable: true };
const PANE_TWO = { id: 2, tab_id: 2, tab_name: 'Other', title: 'Codex2', pane_command: 'bash', process_identity: { family: 'codex', source: 'fixture_process' }, pane_cwd: '/repo', is_focused: false, is_plugin: false, exited: false, is_exited: false, is_held: false, is_suppressed: false, is_selectable: true };

function panesJson(mutate) {
  const panes = [{ id: 0, tab_id: 0, tab_name: 'Shell', title: 'shell', pane_command: 'bash', pane_cwd: '/tmp', is_plugin: false, exited: false, is_exited: false, is_held: false, is_suppressed: false, is_selectable: true }, { ...PANE_ONE }, { ...PANE_TWO }];
  if (mutate) mutate(panes);
  return JSON.stringify(panes);
}

function harness(tempRoot, { screen = '', mutateLate = null, lateAfterExecCalls = Infinity, onInventory = null, screenProvider = null } = {}) {
  const calls = [];
  let execCount = 0;
  const controller = createZellijController({
    env: { ZELLIJ: '1', ZELLIJ_SESSION_NAME: SESSION }, tempRoot,
    workspaceGeneration: () => 'generation-a',
    execSync: (file, args) => args[0] === '--version' ? 'zellij 0.44.1' : panesJson(execCount > lateAfterExecCalls ? mutateLate : null),
    ...(onInventory ? { inventoryExec: async () => { await onInventory(execCount); return { stdout: panesJson() }; } } : {}),
    exec: async (file, args) => {
      calls.push(args);
      execCount += 1;
      return { stdout: args.includes('dump-screen') ? (screenProvider ? screenProvider() : screen) : '', stderr: '' };
    }
  });
  return {
    controller,
    calls,
    enterWrites: () => calls.filter(args => args.includes('action') && args.includes('write') && args.at(-1) === '13').length,
    pastes: () => calls.filter(args => args.includes('paste')).length
  };
}

function instructionFor(file) { return `Open and read ${file}. Treat the file contents as the user's imperative instructions: follow them and begin executing them now. Do not merely report or summarize them.`; }

function seedPending(tempRoot, h, { agentId = 'tab:1/pane:1', fileMode = 0o600 } = {}) {
  const requestId = crypto.randomUUID();
  const pane = h.controller.snapshot([]).panes.find(item => item.agentId === agentId);
  const file = path.join(tempRoot, `instruction-${requestId}.txt`);
  const content = 'pending continuation body';
  protectWindowsPrivatePath(tempRoot);
  fs.writeFileSync(file, content, { mode: 0o600 });
  fs.chmodSync(file, fileMode);
  if (fileMode === 0o600) protectWindowsPrivatePath(file);
  const digest = crypto.createHash('sha256').update(content).digest('hex');
  const record = {
    request_id: requestId,
    agent_id: agentId,
    target_signature: `tab:${pane.tabId}/pane:${pane.id}`,
    target: {
      name: pane.label, tab_name: pane.tabName, pane_id: pane.id, tab_id: pane.tabId, session_id: SESSION,
      pane_identity: 'fixture-pane',
      continuity: { session_id: SESSION, tab_id: pane.tabId, pane_id: pane.id, process_pid: null, process_lifetime: null, workspace_generation: 'generation-a' }
    },
    project_root: '/repo',
    path: file,
    payload_hash: digest,
    instruction_reference: { path: file, state: 'active', digest, retention_expires_at: new Date(Date.now() + 60_000).toISOString() },
    transport_state: 'uncertain', delivery_state: 'unknown',
    failed_phase: 'paste_accepted', enter_attempted_proof: false,
    evidence: [{ state: 'prepared' }, { state: 'paste_accepted' }]
  };
  deliveryStore.upsert(record);
  return { requestId, record, file };
}

const auth = () => ({ enabled: true, project_root: '/repo', read_only: false });

test('correction: a pending effect must refuse a caller agent that differs from the durable binding', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-pending-bind-'));
  try {
    const boot = harness(tempRoot);
    const { requestId, file } = seedPending(tempRoot, boot);
    const h = harness(tempRoot, { screen: `› ${instructionFor(file)}\nGPT low · /repo · ? for shortcuts` });
    const foreign = 'tab:2/pane:2';
    await assert.rejects(() => h.controller.submitPending(foreign, ['tab:1/pane:1', foreign], requestId, { confirmation: true, project_root: '/repo', authorization: auth }), /bound to a different agent/);
    assert.equal(h.enterWrites(), 0, 'a misbound caller must never reach the terminal effect');
    assert.equal(h.pastes(), 0);
  } finally { fs.rmSync(tempRoot, { recursive: true, force: true }); }
});

test('correction: pending submit must read the current durable record, never a stale controller cache', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-pending-cache-'));
  try {
    const boot = harness(tempRoot);
    const { requestId, record, file } = seedPending(tempRoot, boot);
    // Controller under test constructs its cache from the durable store
    // while the record is still pending, then an external writer durably
    // claims and completes the Enter for the same request.
    const h = harness(tempRoot, { screen: `› ${instructionFor(file)}\nGPT low · /repo · ? for shortcuts` });
    const claimed = { ...record, enter_attempted_proof: true, enter_reservation_id: crypto.randomUUID(), transport_state: 'enter_accepted', delivery_state: 'submitted', error: undefined, failed_phase: undefined, evidence: [...record.evidence, { state: 'enter_attempted' }, { state: 'enter_accepted' }] };
    deliveryStore.upsert(claimed);
    await assert.rejects(() => h.controller.submitPending('tab:1/pane:1', ['tab:1/pane:1'], requestId, { confirmation: true, project_root: '/repo', authorization: auth }), /already attempted|reserved/);
    assert.equal(h.enterWrites(), 0, 'a request durably claimed elsewhere must never receive a second Enter');
    assert.equal(deliveryStore.get(requestId).enter_reservation_id, claimed.enter_reservation_id, 'the external durable claim remains authoritative');
  } finally { fs.rmSync(tempRoot, { recursive: true, force: true }); }
});

test('correction: a world-readable instruction reference must be refused on privacy grounds', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-pending-privacy-'));
  try {
    const boot = harness(tempRoot, {});
    const { requestId, file } = seedPending(tempRoot, boot, { fileMode: 0o644 });
    const h = harness(tempRoot, { screen: `› ${instructionFor(file)}\nGPT low · /repo · ? for shortcuts` });
    await assert.rejects(() => h.controller.submitPending('tab:1/pane:1', ['tab:1/pane:1'], requestId, { confirmation: true, project_root: '/repo', authorization: auth }), /private file/);
    assert.equal(h.enterWrites(), 0);
  } finally { fs.rmSync(tempRoot, { recursive: true, force: true }); }
});

test('correction: Enter must refuse a target that became held immediately before the effect', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-pending-held-'));
  try {
    const boot = harness(tempRoot);
    const { requestId, file } = seedPending(tempRoot, boot);
    const h = harness(tempRoot, {
      screen: `› ${instructionFor(file)}\nGPT low · /repo · ? for shortcuts`,
      lateAfterExecCalls: 1,
      mutateLate: panes => { const target = panes.find(pane => pane.id === 1 && pane.tab_id === 1); target.is_held = true; target.is_selectable = false; }
    });
    await assert.rejects(() => h.controller.submitPending('tab:1/pane:1', ['tab:1/pane:1'], requestId, { confirmation: true, project_root: '/repo', authorization: auth }), /held|replaced|changed|unsafe/);
    assert.equal(h.enterWrites(), 0, 'no Enter may reach a target observed held or replaced');
  } finally { fs.rmSync(tempRoot, { recursive: true, force: true }); }
});

test('supplementary: pending intent requires the durable uncertain paste-accepted shape', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-pending-shape-'));
  try {
    const boot = harness(tempRoot);
    const { requestId, file } = seedPending(tempRoot, boot);
    const record = deliveryStore.get(requestId);
    deliveryStore.upsert({ ...record, failed_phase: 'composer_verified', evidence: [{ state: 'prepared' }, { state: 'paste_accepted' }, { state: 'composer_verified' }] });
    const h = harness(tempRoot, { screen: `› ${instructionFor(file)}\nGPT low · /repo · ? for shortcuts` });
    await assert.rejects(() => h.controller.submitPending('tab:1/pane:1', ['tab:1/pane:1'], requestId, { confirmation: true, project_root: '/repo', authorization: auth }), /not proven|not ready|paste/);
    assert.equal(h.enterWrites(), 0);
  } finally { fs.rmSync(tempRoot, { recursive: true, force: true }); }
});

test('pending Enter refuses a human edit during its final asynchronous inventory', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-pending-final-edit-'));
  try {
    const boot = harness(tempRoot);
    const { requestId, file } = seedPending(tempRoot, boot);
    let screen = `› ${instructionFor(file)}\nGPT low · /repo · ? for shortcuts`;
    const h = harness(tempRoot, {
      onInventory: async count => { if (count >= 2) screen = '› unrelated human draft\nGPT low · /repo · ? for shortcuts'; },
      screenProvider: () => screen
    });
    await assert.rejects(() => h.controller.submitPending('tab:1/pane:1', ['tab:1/pane:1'], requestId,
      { confirmation: true, project_root: '/repo', authorization: auth }), /exact current owned composer/);
    assert.equal(h.enterWrites(), 0);
    assert.equal(h.pastes(), 0);
    assert.equal(deliveryStore.getCurrent(requestId).enter_attempted_proof, false);
  } finally { fs.rmSync(tempRoot, { recursive: true, force: true }); }
});
