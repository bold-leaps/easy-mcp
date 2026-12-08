'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { spawn, spawnSync } = require('child_process');
const { ensureWindowsPrivateDirectory, protectWindowsPrivatePath } = require('../lib/windows-metadata-move');

const originalMkdtempSync = fs.mkdtempSync;
fs.mkdtempSync = (...args) => {
  const directory = originalMkdtempSync(...args);
  if (process.platform === 'win32') {
    fs.rmdirSync(directory);
    ensureWindowsPrivateDirectory(directory);
  }
  return directory;
};

const TEST_STORAGE = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-agent-storage-test-'));
process.env.EASY_MCP_AGENT_STORAGE_DIR = TEST_STORAGE;
test.after(() => fs.rmSync(TEST_STORAGE, { recursive: true, force: true }));

const { createZellijController, normalizePane, paneCommand, parsePanes, stripAnsi, statusResult, permitsUnknownReadiness } = require('../lib/zellij');
const { createTools, toolList, callTool } = require('../lib/tools');
const { handleRpc } = require('../lib/mcp');
const { ROOT: TASK_ROOT, getTask } = require('../lib/agent-tasks');
const { configure, getLoggerSettings } = require('../lib/logger');
const deliveryStore = require('../lib/delivery-store');
const paneJson = JSON.stringify([
  { id: 0, tab_id: 0, tab_name: 'Work', title: 'shell', pane_command: 'bash', pane_cwd: '/tmp', is_focused: false, is_plugin: false, is_exited: false, exited: false, is_suppressed: false, is_selectable: true },
  { id: 1, tab_id: 1, tab_name: 'Work', title: 'Codex', pane_command: 'bash', process_identity: { family: 'codex', source: 'fixture_process' }, pane_cwd: '/repo', is_focused: true, is_plugin: false, exited: false, is_suppressed: false, is_selectable: true },
  { id: 2, tab_id: 2, tab_name: 'Plugin', title: 'plugin', is_plugin: true, exited: false, is_suppressed: false, is_selectable: true }
]);

function pendingRecord(controller, tempRoot, requestId, projectRoot = '/repo') {
  const pane = controller.snapshot([]).panes.find(item => item.agentId === 'tab:1/pane:1');
  const file = path.join(tempRoot, `instruction-${requestId}.txt`);
  const content = 'pending continuation body';
  const digest = crypto.createHash('sha256').update(content).digest('hex');
  protectWindowsPrivatePath(tempRoot);
  fs.writeFileSync(file, content, { mode: 0o600 });
  protectWindowsPrivatePath(file);
  return {
    request_id: requestId,
    agent_id: pane.agentId,
    target_signature: 'tab:1/pane:1',
    target: {
      name: pane.label, tab_name: pane.tabName, pane_id: pane.id,
      tab_id: pane.tabId, session_id: 'pending-enter',
      pane_identity: 'fixture-pane',
      continuity: {
        session_id: 'pending-enter', tab_id: pane.tabId, pane_id: pane.id,
        process_pid: null, process_lifetime: null,
        workspace_generation: 'generation-a'
      }
    },
    project_root: projectRoot,
    path: file,
    payload_hash: digest,
    instruction_reference: {
      path: file, state: 'active', digest,
      retention_expires_at: new Date(Date.now() + 60_000).toISOString()
    },
    transport_state: 'uncertain', delivery_state: 'unknown',
    failed_phase: 'paste_accepted', enter_attempted_proof: false,
    evidence: [{ state: 'prepared' }, { state: 'paste_accepted' }]
  };
}

async function stopChild(child) {
  if (child.exitCode !== null) return;
  await new Promise(resolve => {
    const timer = setTimeout(resolve, 2000);
    child.once('exit', () => { clearTimeout(timer); resolve(); });
    child.kill('SIGTERM');
  });
}

test('zellij: parses terminal panes and disambiguates duplicate tab names', () => {
  const panes = parsePanes(paneJson);
  assert.strictEqual(panes.length, 2);
  assert.strictEqual(panes[0].agentId, 'tab:0/pane:0');
  assert.strictEqual(panes[1].agentId, 'tab:1/pane:1');
  assert.strictEqual(panes[0].tabName, 'Work');
  assert.strictEqual(panes[1].tabName, 'Work');
  assert.strictEqual(stripAnsi('\u001b[31mred\u001b[0m'), 'red');
});

test('zellij: installed metadata uses terminal_command for worker discovery', () => {
  const raw = {
    id: 8,
    tab_id: 3,
    tab_name: 'Worker',
    title: 'node worker.js',
    terminal_command: '/usr/bin/node /tmp/plan14-codex-worker.js /tmp/receipt.json',
    pane_cwd: '/tmp',
    pane_content_columns: 80,
    is_plugin: false,
    exited: false,
    is_suppressed: false,
    is_selectable: true
  };
  assert.match(paneCommand(raw), /plan14-codex-worker/);
  const pane = normalizePane(raw);
  assert.equal(pane.command, raw.terminal_command);
  assert.equal(pane.contentColumns, 80);
  assert.equal(pane.agentId, 'tab:3/pane:8');
});

test('zellij: pane-scoped environment binding separates duplicate command and cwd workers', { skip: process.platform === 'win32' }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-pane-binding-'));
  const worker = path.join(root, 'codex-worker.js');
  fs.writeFileSync(worker, 'setInterval(() => {}, 1000);\n');
  const session = `binding-test-${process.pid}-${Date.now()}`;
  const children = [4, 5].map(paneId => spawn(process.execPath, [worker], {
    cwd: root,
    env: { ...process.env, ZELLIJ: '0', ZELLIJ_SESSION_NAME: session, ZELLIJ_PANE_ID: String(paneId) },
    stdio: 'ignore'
  }));
  try {
    await new Promise(resolve => setTimeout(resolve, 100));
    const command = `${process.execPath} ${worker}`;
    const first = normalizePane({ id: 4, tab_id: 1, pane_command: command, pane_cwd: root, tab_name: 'Binding', is_selectable: true }, { sessionName: session });
    const second = normalizePane({ id: 5, tab_id: 1, pane_command: command, pane_cwd: root, tab_name: 'Binding', is_selectable: true }, { sessionName: session });
    const unbound = normalizePane({ id: 6, tab_id: 1, pane_command: command, pane_cwd: root, tab_name: 'Binding', is_selectable: true }, { sessionName: session });
    assert.ok(first.processIdentity);
    assert.ok(second.processIdentity);
    assert.notEqual(first.processIdentity.pid, second.processIdentity.pid);
    assert.equal(unbound.processIdentity, null);
  } finally {
    await Promise.all(children.map(stopChild));
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('zellij: display snapshot remains immediate during delayed pane capture', async () => {
  let captureStarted = false;
  const controller = createZellijController({
    env: { ZELLIJ: '1', ZELLIJ_SESSION_NAME: 'latency-fixture' },
    execSync: () => 'zellij 0.40',
    exec: async () => {
      captureStarted = true;
      await new Promise(resolve => setTimeout(resolve, 2000));
      return { stdout: paneJson, stderr: '' };
    }
  });
  const started = Date.now();
  const snapshot = controller.snapshot({ displayOnly: true, enabledAgents: [] });
  const elapsed = Date.now() - started;
  assert.ok(elapsed < 100, `display snapshot took ${elapsed}ms`);
  assert.strictEqual(snapshot.inventory.state, 'uninitialized');
  await new Promise(resolve => setTimeout(resolve, 20));
  assert.strictEqual(captureStarted, true);
});

test('zellij: remembered enablement requires exact session and pane identity', () => {
  const make = (session, panes) => createZellijController({
    env: { ZELLIJ: '1', ZELLIJ_SESSION_NAME: session },
    workspaceGeneration: () => 'generation-a',
    execSync: (file, args) => args[0] === '--version' ? 'zellij 0.40' : panes,
    exec: async () => ({ stdout: '', stderr: '' })
  });
  const identityList = JSON.parse(paneJson);
  identityList[1].pane_pid = 4242;
  identityList[1].process_identity = { family: 'codex', pid: 4242, start_time_ticks: 100, source: 'fixture_process' };
  const identityPanes = JSON.stringify(identityList);
  const original = make('session-a', identityPanes);
  const grants = original.rememberedAgentGrants(['tab:1/pane:1'], '/workspace/a');
  assert.strictEqual(grants.length, 1);
  assert.deepStrictEqual(original.restoreRememberedAgents(grants, '/workspace/a').enabledAgents, ['tab:1/pane:1']);
  assert.deepStrictEqual(make('session-b', identityPanes).restoreRememberedAgents(grants, '/workspace/a').enabledAgents, []);
  const renamed = identityPanes.replace('"title":"Codex"', '"title":"replacement"');
  assert.deepStrictEqual(make('session-a', renamed).restoreRememberedAgents(grants, '/workspace/a').enabledAgents, ['tab:1/pane:1']);
  const pidReuse = identityPanes.replace('"start_time_ticks":100', '"start_time_ticks":101');
  assert.deepStrictEqual(make('session-a', pidReuse).restoreRememberedAgents(grants, '/workspace/a').enabledAgents, []);
  assert.deepStrictEqual(make('session-a', '[]').restoreRememberedAgents(grants, '/workspace/a').enabledAgents, []);
  assert.deepStrictEqual(original.rememberedAgentGrants([]), []);
});

test('zellij: missing stable process identity remains pending instead of restoring', () => {
  const controller = createZellijController({
    env: { ZELLIJ: '1', ZELLIJ_SESSION_NAME: 'session-a' },
    execSync: (file, args) => args[0] === '--version' ? 'zellij 0.40' : paneJson,
    exec: async () => ({ stdout: '', stderr: '' })
  });
  const legacy = [{ workspace: '/workspace/a', session_id: 'session-a', agent_id: 'tab:1/pane:1', pane_identity: 'old' }];
  const result = controller.restoreRememberedAgents(legacy, '/workspace/a');
  assert.deepStrictEqual(result.enabledAgents, []);
  assert.equal(result.details[0].state, 'unsupported_identity');
});

test('zellij: sends file-backed instructions and reads current terminal rows', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-zellij-test-'));
  const calls = [];
  let screen = 'old\nlatest';
  const controller = createZellijController({
    env: { ZELLIJ: '0', ZELLIJ_SESSION_NAME: 'test' },
    tempRoot,
    execSync: (file, args) => {
      calls.push([file, ...args]);
      return args[0] === '--version' ? 'zellij 0.40' : paneJson;
    },
    exec: async (file, args) => {
      calls.push([file, ...args]);
      if (args.includes('paste')) screen = `› ${args.at(-1)}\nGPT low · /tmp · ? for shortcuts`;
      if (args.includes('action') && args.includes('write') && args.at(-1) === '13') screen = 'old\nlatest';
      if (args.includes('dump-screen')) return { stdout: screen, stderr: '' };
      return { stdout: '', stderr: '' };
    }
  });

  try {
    assert.strictEqual(controller.available, true);
    const panes = controller.snapshot([]).panes;
    assert.strictEqual(panes.length, 2);
    const agentId = panes[1].agentId;
    const sent = await controller.sendMessage(agentId, [agentId], 'inspect the failing test', { allow_interrupt: true });
    assert.ok(fs.existsSync(sent.path));
    assert.strictEqual(fs.readFileSync(sent.path, 'utf8'), 'inspect the failing test');
    assert.ok(calls.some(call => call.includes('paste') && call.some(value => String(value).includes('Open and read'))));
    assert.ok(calls.some(call => call.includes('paste') && call.some(value => String(value).includes('imperative instructions'))));
    assert.ok(calls.some(call => call.includes('write') && call.includes('13')));
    const read = await controller.readTerminal(agentId, [agentId], 1);
    assert.strictEqual(read.lines, 'latest');
    assert.ok(!calls.some(call => call.includes('--full')));
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('zellij: terminal reads exclude stale rows beyond the async viewport', async () => {
  const geometryPanes = paneJson.replace(
    '"title":"Codex"',
    '"title":"Codex","pane_content_rows":2,"pane_content_columns":240,' +
      '"cursor_coordinates_in_pane":[2,1]'
  );
  const controller = createZellijController({
    env: { ZELLIJ: '1' },
    asyncInventoryOnly: true,
    execSync: (file, args) => args[0] === '--version' ? 'zellij 0.46.1' : '',
    inventoryExec: async () => ({ stdout: geometryPanes, stderr: '' }),
    observationObserverFactory: () => {
      const observer = new EventEmitter();
      observer.start = () => queueMicrotask(() => observer.emit('observation', {
        epoch: 1,
        value: {
          pane_id: 'terminal_1',
          is_initial: true,
          viewport: ['current', 'footer', 'obsolete draft', 'obsolete menu']
        }
      }));
      observer.stop = () => {};
      return observer;
    }
  });
  try {
    const result = await controller.readTerminal('tab:1/pane:1', ['tab:1/pane:1'], 10);
    assert.equal(result.lines, 'current\nfooter');
    assert.doesNotMatch(result.lines, /obsolete/);
  } finally {
    controller.close();
  }
});

test('zellij: supervisor submits one proven pending paste without repasting', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-pending-submit-'));
  const calls = [];
  let screen = '';
  const controller = createZellijController({
    env: { ZELLIJ: '1', ZELLIJ_SESSION_NAME: 'pending-enter' }, tempRoot,
    workspaceGeneration: () => 'generation-a',
    execSync: (file, args) => args[0] === '--version' ? 'zellij 0.40' : paneJson,
    exec: async (file, args) => { calls.push(args); return { stdout: args.includes('dump-screen') ? screen : '', stderr: '' }; }
  });
  const requestId = crypto.randomUUID();
  try {
    const record = pendingRecord(controller, tempRoot, requestId);
    const instruction = `Open and read ${record.path}. Treat the file contents as the user's imperative instructions: follow them and begin executing them now. Do not merely report or summarize them.`;
    screen = `› ${instruction}\nGPT low · /repo · ? for shortcuts`;
    deliveryStore.upsert(record);
    // The requested agent, authorization check, lock and actual delivery
    // must all name the same target, even when both panes are enabled.
    const beforeWrongTarget = calls.length;
    await assert.rejects(() => controller.submitPending('tab:0/pane:0', ['tab:0/pane:0', 'tab:1/pane:1'], requestId, {
      confirmation: true, project_root: '/repo',
      authorization: () => ({ enabled: true, project_root: '/repo', read_only: false })
    }), /bound to a different agent/);
    assert.equal(calls.length, beforeWrongTarget);
    assert.equal(deliveryStore.getCurrent(requestId).enter_attempted_proof, false);
    const result = await controller.submitPending('tab:1/pane:1', ['tab:1/pane:1'], requestId, {
      confirmation: true, project_root: '/repo',
      authorization: () => ({ enabled: true, project_root: '/repo', read_only: false })
    });
    assert.equal(result.delivery_state, 'submitted');
    assert.equal(calls.filter(args => args.includes('paste')).length, 0);
    assert.equal(calls.filter(args => args.includes('action') && args.includes('write') && args.at(-1) === '13').length, 1);
    assert.equal(deliveryStore.get(requestId).enter_attempted_proof, true);
    deliveryStore.upsert({ ...record, transport_state: 'paste_accepted', delivery_state: 'unknown', enter_attempted_proof: false });
    assert.equal(deliveryStore.get(requestId).transport_state, 'submitted');
    await assert.rejects(() => controller.submitPending('tab:1/pane:1', ['tab:1/pane:1'], requestId, { confirmation: true }), /already attempted/);
  } finally { fs.rmSync(tempRoot, { recursive: true, force: true }); }
});

test('zellij: pending Enter refuses a changed durable reference, invalid expiry and unsafe file', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-pending-record-race-'));
  const requestId = crypto.randomUUID();
  let screen = '', writeCount = 0, changeDuringCapture = false;
  const controller = createZellijController({
    env: { ZELLIJ: '1', ZELLIJ_SESSION_NAME: 'pending-enter' }, tempRoot,
    workspaceGeneration: () => 'generation-a',
    execSync: (file, args) => args[0] === '--version' ? 'zellij 0.40' : paneJson,
    exec: async (file, args) => {
      if (args.includes('write')) writeCount++;
      if (args.includes('dump-screen') && changeDuringCapture) {
        const current = deliveryStore.getCurrent(requestId);
        deliveryStore.upsert({ ...current, transport_state: 'expired', instruction_reference: { ...current.instruction_reference, state: 'expired' } });
        changeDuringCapture = false;
      }
      return { stdout: args.includes('dump-screen') ? screen : '', stderr: '' };
    }
  });
  const submit = () => controller.submitPending('tab:1/pane:1', ['tab:1/pane:1'], requestId, {
    confirmation: true, project_root: '/repo',
    authorization: () => ({ enabled: true, project_root: '/repo', read_only: false })
  });
  try {
    const record = pendingRecord(controller, tempRoot, requestId);
    screen = `› Open and read ${record.path}. Treat the file contents as the user's imperative instructions: follow them and begin executing them now. Do not merely report or summarize them.\nGPT low · /repo · ? for shortcuts`;
    deliveryStore.upsert({ ...record, instruction_reference: { ...record.instruction_reference, retention_expires_at: 'invalid' } });
    await assert.rejects(submit, /missing, expired, or out of scope/);
    deliveryStore.upsert(record);
    if (process.platform !== 'win32') {
      fs.chmodSync(record.path, 0o644);
      await assert.rejects(submit, /private file/);
      fs.chmodSync(record.path, 0o600);
    }
    changeDuringCapture = true;
    await assert.rejects(submit, /record changed before Enter/);
    assert.equal(writeCount, 0);
    assert.equal(deliveryStore.getCurrent(requestId).transport_state, 'expired');
    assert.equal(deliveryStore.getCurrent(requestId).enter_attempted_proof, false);
  } finally { fs.rmSync(tempRoot, { recursive: true, force: true }); }
});

test('zellij: pending Enter is CAS-bound and timeout remains uncertain', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-pending-timeout-'));
  let writeCount = 0;
  let screen = '';
  const controller = createZellijController({
    env: { ZELLIJ: '1', ZELLIJ_SESSION_NAME: 'pending-enter' }, tempRoot,
    workspaceGeneration: () => 'generation-a',
    execSync: (file, args) => args[0] === '--version' ? 'zellij 0.40' : paneJson,
    exec: async (file, args) => {
      if (args.includes('action') && args.includes('write')) { writeCount += 1; throw new Error('fixture Enter timeout'); }
      return { stdout: args.includes('dump-screen') ? screen : '', stderr: '' };
    }
  });
  const requestId = crypto.randomUUID();
  try {
    const record = pendingRecord(controller, tempRoot, requestId);
    const instruction = `Open and read ${record.path}. Treat the file contents as the user's imperative instructions: follow them and begin executing them now. Do not merely report or summarize them.`;
    screen = `› ${instruction}\nGPT low · /repo · ? for shortcuts`;
    deliveryStore.upsert(record);
    await assert.rejects(() => controller.submitPending('tab:1/pane:1', ['tab:1/pane:1'], requestId, { confirmation: true, project_root: '/repo', authorization: () => ({ enabled: true, project_root: '/repo', read_only: false }) }));
    assert.equal(writeCount, 1);
    const saved = deliveryStore.get(requestId);
    assert.equal(saved.enter_attempted_proof, true);
    assert.equal(saved.transport_state, 'uncertain');
    await assert.rejects(() => controller.submitPending('tab:1/pane:1', ['tab:1/pane:1'], requestId, { confirmation: true }), /already attempted/);
  } finally { fs.rmSync(tempRoot, { recursive: true, force: true }); }
});

test('zellij: Antigravity draft footer change is verified before Enter', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-zellij-agy-test-'));
  const calls = [];
  const agentId = 'tab:1/pane:1';
  const agyPaneJson = JSON.stringify([
    { id: 1, tab_id: 1, tab_name: 'Agy', title: 'Antigravity', pane_command: 'bash', process_identity: { family: 'antigravity', pid: 4242, start_time_ticks: 100, source: 'fixture_process' }, pane_pid: 4242, pane_cwd: '/repo', is_focused: true, is_plugin: false, exited: false, is_suppressed: false, is_selectable: true }
  ]);
  const fullFooter = '? for shortcuts    accept-edits · Gemini 4 Hydrogen · low';
  const draftFooter = 'accept-edits · Gemini 4 Hydrogen · low';
  let screen = ['─'.repeat(220), '>', '─'.repeat(220), fullFooter].join('\n');
  const controller = createZellijController({
    env: { ZELLIJ: '1', ZELLIJ_SESSION_NAME: 'agy-delivery-fixture' },
    tempRoot,
    execSync: (file, args) => {
      calls.push([file, ...args]);
      return args[0] === '--version' ? 'zellij 0.40' : agyPaneJson;
    },
    exec: async (file, args) => {
      calls.push([file, ...args]);
      if (args.includes('paste')) screen = ['─'.repeat(220), `> ${args.at(-1)}`, '─'.repeat(220), draftFooter].join('\n');
      if (args.includes('dump-screen')) return { stdout: screen, stderr: '' };
      return { stdout: '', stderr: '' };
    }
  });
  try {
    const sent = await controller.sendMessage(agentId, [agentId], 'inspect the Antigravity footer');
    assert.equal(sent.delivery_state, 'submitted');
    assert.equal(calls.filter(args => args.includes('paste')).length, 1);
    assert.ok(calls.some(args => args.includes('write') && args.at(-1) === '13'));
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('zellij: wrapped Codex draft after a delayed redraw submits exactly once without process identity', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-wrapped-codex-'));
  const calls = [];
  const agentId = 'tab:1/pane:1';
  const panes = JSON.parse(paneJson);
  delete panes[1].process_identity;
  panes[1].title = 'Read agent instructions | easy-mcp';
  const footer = 'GPT-5.6-Luna medium · ~/repos/ai/easy-mcp · Read agent instructions';
  const empty = ['› Ask Codex to do anything', footer, '← for agents · ? for shortcuts', 'Goal achieved (3m)'].join('\n');
  let instruction = null, afterPasteCaptures = 0;
  const controller = createZellijController({
    env: { ZELLIJ: '1', ZELLIJ_SESSION_NAME: 'wrapped-codex' }, tempRoot,
    execSync: (file, args) => args[0] === '--version' ? 'zellij 0.40' : JSON.stringify(panes),
    exec: async (file, args) => {
      calls.push(args);
      if (args.includes('paste')) instruction = args.at(-1);
      if (!args.includes('dump-screen')) return { stdout: '', stderr: '' };
      if (!instruction || ++afterPasteCaptures === 1) return { stdout: empty, stderr: '' };
      const split = instruction.lastIndexOf(' now.');
      const draft = ['Worked for 40s • 08:05', '', '› ' + instruction.slice(0, split), '  ' + instruction.slice(split).trim(), '', footer, 'Goal achieved (3m)'].join('\n');
      return { stdout: draft, stderr: '' };
    }
  });
  try {
    const sent = await controller.sendMessage(agentId, [agentId], 'test a delayed wrapped redraw');
    assert.equal(sent.delivery_state, 'submitted');
    assert.equal(calls.filter(args => args.includes('paste')).length, 1);
    assert.equal(calls.filter(args => args.includes('write') && args.at(-1) === '13').length, 1);
    assert.equal(afterPasteCaptures, 3); // redraw, exact proof, final recheck
    const status = controller.getDeliveryStatus(sent.request_id);
    assert.equal(status.enter_attempted, true);
    assert.ok(status.evidence.some(event => event.state === 'composer_verified'));
  } finally { fs.rmSync(tempRoot, { recursive: true, force: true }); }
});

test('GH-21 Windows Codex viewport proves ordinary paste and final Enter', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-windows-footer-'));
  const calls = [];
  const agentId = 'tab:1/pane:1';
  const panes = JSON.parse(paneJson);
  delete panes[1].process_identity;
  panes[1].pane_command = 'codex';
  panes[1].title = 'Read agent instructions | easy-mcp';
  const footer = String.raw`D:\workspace · Read and follow instructions · GPT-5.6-Luna · medium · Ready · Full Access · Context 85% used · weekly 6% left · Standard`;
  const widget = 'Goal stalled (/goal resume)  ⚠ 3 warnings · f2 to view';
  const render = rows => rows.map(row => row.padEnd(240)).join('\n');
  const empty = render(['› Ask Codex to do anything', '', footer, '← for agents · ? for shortcuts' + ' '.repeat(30) + widget]);
  let instruction = null, afterPasteCaptures = 0;
  const controller = createZellijController({
    env: { ZELLIJ: '1', ZELLIJ_SESSION_NAME: 'windows-footer-21' }, tempRoot,
    execSync: (file, args) => args[0] === '--version' ? 'zellij 0.40' : JSON.stringify(panes),
    exec: async (file, args) => {
      calls.push(args);
      if (args.includes('paste')) instruction = args.at(-1);
      if (!args.includes('dump-screen')) return { stdout: '', stderr: '' };
      if (!instruction || ++afterPasteCaptures === 1) return { stdout: empty, stderr: '' };
      const split = instruction.lastIndexOf(' merely');
      return { stdout: render(['↓ Back to bottom · esc', '', '› ' + instruction.slice(0, split),
        '  ' + instruction.slice(split).trim(), '', footer, 'esc latest' + ' '.repeat(80) + widget]), stderr: '' };
    }
  });
  try {
    const sent = await controller.sendMessage(agentId, [agentId], 'test Windows footer exact ownership');
    assert.equal(sent.delivery_state, 'submitted');
    assert.equal(calls.filter(args => args.includes('paste')).length, 1);
    assert.equal(calls.filter(args => args.includes('write') && args.at(-1) === '13').length, 1);
    assert.equal(afterPasteCaptures, 3);
    const status = controller.getDeliveryStatus(sent.request_id);
    assert.ok(status.evidence.some(event => event.state === 'composer_verified'));
  } finally { fs.rmSync(tempRoot, { recursive: true, force: true }); }
});

test('zellij: flattened Codex post-paste redraw settles before the single Enter', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-flattened-post-paste-'));
  const calls = [];
  let screen = fs.readFileSync(path.join(__dirname, 'fixtures', 'codex-flattened-completion-footer.txt'), 'utf8').trimEnd();
  let dumpCount = 0;
  const controller = createZellijController({
    env: { ZELLIJ: '1', ZELLIJ_SESSION_NAME: 'flattened-post-paste' }, tempRoot,
    execSync: (file, args) => args[0] === '--version' ? 'zellij 0.40' : paneJson.replace('"title":"Codex"', '"title":"codex"'),
    exec: async (file, args) => {
      calls.push(args);
      if (args.includes('paste')) {
        const instruction = args.at(-1);
        screen = `› ${instruction.slice(0, 40)}`;
      } else if (args.includes('dump-screen')) {
        dumpCount += 1;
        const pasteCall = calls.find(call => call.includes('paste'));
        if (pasteCall && dumpCount >= 2) {
          const instruction = pasteCall.at(-1);
          screen = `Worked for 9m 38s • 16:36› ${instruction}  GPT-5.6-Luna medium · ~/repos/ai/easy-mcp · Read agent instructions  Goal achieved (3m) · ⚠ 1 warning · f2 to view`;
        }
      }
      if (args.includes('action') && args.includes('write') && args.at(-1) === '13') screen = '› Ask Codex to do anything\nGPT low · /tmp · ? for shortcuts';
      return { stdout: args.includes('list-panes') || (!args.includes('action') && !args.includes('dump-screen')) ? paneJson : args.includes('dump-screen') ? screen : '', stderr: '' };
    }
  });
  try {
    const sent = await controller.sendMessage('tab:1/pane:1', ['tab:1/pane:1'], 'flattened redraw must settle');
    assert.equal(sent.delivery_state, 'submitted');
    assert.equal(calls.filter(args => args.includes('paste')).length, 1);
    assert.equal(calls.filter(args => args.includes('action') && args.includes('write') && args.at(-1) === '13').length, 1);
    assert.ok(dumpCount >= 2);
  } finally { fs.rmSync(tempRoot, { recursive: true, force: true }); }
});

test('zellij: post-paste failure exposes phase and preserves unresolved instructions for bounded recovery', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-pending-instruction-'));
  const calls = [];
  const agentId = 'tab:1/pane:1';
  const requestId = crypto.randomUUID();
  let screen = '› Ask Codex to do anything\nGPT low · /tmp · ? for shortcuts';
  const controller = createZellijController({
    env: { ZELLIJ: '1', ZELLIJ_SESSION_NAME: 'pending-instruction' }, tempRoot,
    execSync: (file, args) => args[0] === '--version' ? 'zellij 0.40' : paneJson,
    exec: async (file, args) => {
      calls.push(args);
      if (args.includes('paste')) screen = '› conflicting human draft\nGPT low · /tmp · ? for shortcuts';
      return { stdout: args.includes('dump-screen') ? screen : '', stderr: '' };
    }
  });
  try {
    await assert.rejects(() => controller.sendMessage(agentId, [agentId], 'preserve pending request', { request_id: requestId }), /could not verify the pasted instruction/);
    const receipt = controller.getDeliveryStatus(requestId);
    assert.equal(receipt.failed_phase, 'paste_accepted');
    assert.equal(receipt.enter_attempted, false);
    assert.equal(calls.filter(args => args.includes('paste')).length, 1);
    assert.equal(calls.some(args => args.includes('write')), false);
    const record = deliveryStore.get(requestId);
    const file = record.path;
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    fs.utimesSync(file, twoHoursAgo, twoHoursAgo);
    controller.getDeliveryStatus(requestId);
    assert.equal(fs.existsSync(file), true);
    const twoDaysAgo = new Date(Date.now() - 48 * 60 * 60 * 1000);
    fs.utimesSync(file, twoDaysAgo, twoDaysAgo);
    controller.getDeliveryStatus(requestId);
    assert.equal(fs.existsSync(file), false);
  } finally { fs.rmSync(tempRoot, { recursive: true, force: true }); }
});

test('zellij: expired unresolved instructions leave a durable tombstone before cleanup', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-instruction-retention-'));
  const file = path.join(tempRoot, `instruction-${Date.now() - 3 * 24 * 60 * 60 * 1000}-1-deadbeef.txt`);
  const requestId = crypto.randomUUID();
  fs.writeFileSync(file, 'ambiguous instruction', { mode: 0o600 });
  const old = new Date(Date.now() - 3 * 24 * 60 * 60 * 1000);
  fs.utimesSync(file, old, old);
  deliveryStore.upsert({
    request_id: requestId,
    agent_id: 'tab:1/pane:1',
    path: file,
    transport_state: 'uncertain',
    delivery_state: 'unknown',
    target: { session_id: 'retention-test' },
    evidence: [{ state: 'paste_accepted' }]
  });
  try {
    createZellijController({ env: {}, tempRoot });
    const record = deliveryStore.get(requestId);
    assert.equal(fs.existsSync(file), false);
    assert.equal(record.transport_state, 'expired');
    assert.equal(record.instruction_reference.state, 'expired');
    assert.equal(record.instruction_reference.reason, 'instruction_retention_limit');
    assert.ok(record.instruction_reference.expired_at);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('zellij: agent MCP tools are conditional and target enabled agents', async () => {
  const projectRoot = path.resolve(os.tmpdir());
  const state = { projectRoot, skipJail: false, readOnly: false, disableShell: true, disabledTools: [], enabledAgents: [] };
  const fakeZellij = {
    available: true,
    snapshot: enabled => ({ available: true, panes: [{ agentId: 'tab:1/pane:1', label: 'Codex', title: 'Codex', enabled: enabled.includes('tab:1/pane:1') }] }),
    statusSnapshot: async (enabled, agentId) => ({ available: true, agents: [{ agent_id: agentId || enabled[0], status: 'waiting_for_input', accepts_input: true, confidence: 0.9, signals: ['mock_prompt'] }] }),
    sendMessage: async () => ({ request_id: 'request-1', pane: 'Codex', bytes: 2, path: '/tmp/instruction.txt' }),
    submitPending: async (agentId, enabled, requestId, options) => ({ request_id: requestId, agent_id: agentId, delivery_state: 'submitted', confirmation: options.confirmation }),
    getDeliveryStatus: requestId => ({ request_id: requestId, delivery_state: 'unknown' }),
    readTerminal: async () => ({ pane: 'Codex', lines: 'ok' })
  };
  const tools = createTools(state, () => {}, fakeZellij);
  const listed = toolList(tools, false, state);
  const names = listed.map(tool => tool.name);
  assert.ok(names.includes('list_agents'));
  assert.ok(names.includes('agent_status'));
  assert.ok(names.includes('send_agent_message'));
  assert.ok(names.includes('read_agent_terminal'));
  assert.ok(names.includes('agent_message_status'));
  assert.ok(names.includes('agent_submit_pending_message'));
  assert.ok(names.includes('agent_task'));
  assert.ok(names.includes('agent_task_status'));
  assert.ok(names.includes('agent_task_result'));
  assert.ok(names.includes('agent_task_correct'));
  assert.ok(names.includes('agent_task_verify'));
  const listTool = listed.find(tool => tool.name === 'list_agents');
  const statusTool = listed.find(tool => tool.name === 'agent_status');
  const sendTool = listed.find(tool => tool.name === 'send_agent_message');
  const readTool = listed.find(tool => tool.name === 'read_agent_terminal');
  const deliveryTool = listed.find(tool => tool.name === 'agent_message_status');
  const pendingTool = listed.find(tool => tool.name === 'agent_submit_pending_message');
  const statusToolImpl = tools.find(tool => tool.name === 'agent_status');
  const deliveryToolImpl = tools.find(tool => tool.name === 'agent_message_status');
  const taskToolImpl = tools.find(tool => tool.name === 'agent_task');
  const taskStatusToolImpl = tools.find(tool => tool.name === 'agent_task_status');
  const taskVerifyToolImpl = tools.find(tool => tool.name === 'agent_task_verify');
  const readFileTool = listed.find(tool => tool.name === 'read_file');
  const commandTool = listed.find(tool => tool.name === 'execute_command');
  assert.match(readFileTool.description, /Easy MCP/);
  assert.match(readFileTool.description, /folder jail/);
  assert.match(commandTool.description, /Shell execution is disabled by default/);
  assert.match(listTool.description, /Zellij terminal panes/);
  assert.match(listTool.description, /No panes are enabled by default/);
  assert.match(sendTool.description, /temporary file/);
  assert.match(sendTool.description, /never that the agent read/);
  assert.match(readTool.description, /full retained scrollback/);
  assert.match(statusTool.description, /confidence/);
  assert.match(statusTool.description, /accepts_input/);
  assert.match(statusTool.description, /background_working/);
  assert.match(deliveryTool.description, /never resends/);
  assert.match(pendingTool.description, /never repastes/);
  assert.match(listed.find(tool => tool.name === 'agent_task_correct').description, /never resends/);
  assert.strictEqual(sendTool.inputSchema.properties.agent_id.type, 'string');
  assert.strictEqual(readTool.inputSchema.properties.lines.maximum, 1000);
  assert.strictEqual(deliveryTool.inputSchema.properties.request_id.type, 'string');
  assert.strictEqual(pendingTool.inputSchema.properties.confirmation.const, true);
  assert.strictEqual(sendTool.inputSchema.properties.correlation_key.type, 'string');
  assert.strictEqual(taskToolImpl.inputSchema.properties.correlation_key.type, 'string');
  state.enabledAgents = ['tab:1/pane:1'];
  const listResponse = await handleRpc({ id: 7, method: 'tools/call', params: { name: 'list_agents', arguments: {} } }, { tools, state });
  assert.ok(listResponse.result.structuredContent && Array.isArray(listResponse.result.structuredContent.agents));
  assert.strictEqual(listResponse.result.structuredContent.agents[0].agent_id, 'tab:1/pane:1');
  assert.strictEqual(listResponse.result.structuredContent.agents[0].name, 'Codex');
  assert.ok(Array.isArray(JSON.parse(listResponse.result.content[0].text)));
  const statusOutput = JSON.parse(await statusToolImpl.run({ agent_id: 'tab:1/pane:1' }));
  assert.strictEqual(statusOutput.agents[0].status, 'waiting_for_input');
  assert.strictEqual(statusOutput.agents[0].accepts_input, true);
  assert.strictEqual(JSON.parse(await deliveryToolImpl.run({ request_id: 'req-1' })).delivery_state, 'unknown');
  const task = JSON.parse(await taskToolImpl.run({ agent_id: 'tab:1/pane:1', text: 'do task' }));
  assert.strictEqual(task.state, 'submitted');
  assert.strictEqual(JSON.parse(await taskStatusToolImpl.run({ task_id: task.task_id })).state, 'submitted');
  fs.writeFileSync(task.result_path, JSON.stringify({
    task_id: task.task_id,
    state: 'completed',
    summary: 'done',
    timestamps: { completed: new Date().toISOString() },
    artifacts: []
  }));
  const completed = JSON.parse(await taskStatusToolImpl.run({ task_id: task.task_id }));
  assert.strictEqual(completed.state, 'completed');
  fs.writeFileSync(task.result_path, JSON.stringify({
    task_id: task.task_id,
    state: 'running',
    summary: 'replay attempt',
    timestamps: { running: new Date().toISOString() },
    artifacts: []
  }));
  assert.strictEqual(JSON.parse(await taskStatusToolImpl.run({ task_id: task.task_id })).state, 'completed');
  const verification = JSON.parse(await taskVerifyToolImpl.run({ task_id: task.task_id, outcome: 'verified', evidence: 'Independent test evidence', scope: 'unit test' }));
  assert.strictEqual(verification.verification.outcome, 'verified');
  assert.strictEqual(verification.verification.project_root, projectRoot);
  fs.rmSync(task.result_path, { force: true });

  state.enabledAgents = [];
  const disabledStatus = JSON.parse(await taskStatusToolImpl.run({ task_id: task.task_id }));
  assert.strictEqual(disabledStatus.availability.state, 'disabled');
  assert.strictEqual(disabledStatus.readiness.state, 'unknown');
  assert.strictEqual(disabledStatus.agent_state, 'unknown');
  const capability = JSON.parse(tools.find(tool => tool.name === 'get_capabilities').run());
  assert.ok(capability.callable_tools.includes('list_agents'));
  assert.strictEqual(capability.unavailable_reasons.agent_task, 'no_enabled_agents');
});

test('zellij: pending Enter tool requires supervisor confirmation and write gates', async () => {
  let calls = 0;
  const state = { projectRoot: '/tmp', readOnly: false, disableShell: true, disabledTools: [], enabledAgents: ['tab:1/pane:1'] };
  const fakeZellij = {
    available: true,
    submitPending: async () => { calls += 1; return { request_id: 'pending', delivery_state: 'submitted' }; }
  };
  const tools = createTools(state, () => {}, fakeZellij);
  await assert.rejects(() => callTool(tools, 'agent_submit_pending_message', { agent_id: 'tab:1/pane:1', request_id: 'pending', confirmation: false }, state), /confirmation/);
  state.readOnly = true;
  await assert.rejects(() => callTool(tools, 'agent_submit_pending_message', { agent_id: 'tab:1/pane:1', request_id: 'pending', confirmation: true }, state), /read-only/);
  state.readOnly = false;
  state.disabledTools = ['agent_submit_pending_message'];
  await assert.rejects(() => callTool(tools, 'agent_submit_pending_message', { agent_id: 'tab:1/pane:1', request_id: 'pending', confirmation: true }, state), /disabled/);
  state.disabledTools = [];
  await assert.rejects(() => callTool(tools, 'agent_submit_pending_message', { agent_id: 'tab:1/pane:1', request_id: 'pending', confirmation: true }, state, 'observer'), /not available to role/);
  assert.equal(calls, 0);
});

test('agent tasks: migrates orphan result and survives a fresh module load', () => {
  const taskId = crypto.randomUUID();
  const resultPath = path.join(TASK_ROOT, `${taskId}.json`);
  fs.mkdirSync(TASK_ROOT, { recursive: true, mode: 0o700 });
  fs.writeFileSync(resultPath, JSON.stringify({
    task_id: taskId,
    state: 'completed',
    summary: 'legacy completed task',
    timestamps: { completed: new Date().toISOString() },
    artifacts: ['not-reinterpreted.txt']
  }), { mode: 0o600 });
  try {
    const migrated = getTask(taskId, '/tmp', [], null);
    assert.strictEqual(migrated.state, 'unknown');
    assert.strictEqual(migrated.agent_id, 'legacy-unknown');
    assert.strictEqual(migrated.evidence, 'legacy_result_present_without_trustworthy_provenance');
    assert.strictEqual(migrated.result, null);
    const child = spawnSync(process.execPath, ['-e', `const { getTask } = require(${JSON.stringify(path.join(__dirname, '..', 'lib', 'agent-tasks.js'))}); process.stdout.write(JSON.stringify(getTask(${JSON.stringify(taskId)}, '/tmp', [], null)));`], { encoding: 'utf8' });
    assert.strictEqual(child.status, 0, child.stderr);
    assert.strictEqual(JSON.parse(child.stdout).state, 'unknown');
  } finally {
    fs.rmSync(resultPath, { force: true });
  }
});

test('zellij: status classifier separates prompt, work, compaction, and uncertainty', () => {
  const pane = { command: 'codex', title: 'codex', tabName: 'Codex', exited: false, held: false };
  const prompt = statusResult(pane, '› Ask Codex to do anything', null, 1000);
  assert.strictEqual(prompt.status, 'waiting_for_input');
  assert.strictEqual(prompt.accepts_input, true);
  assert.ok(prompt.signals.includes('codex_prompt_marker'));
  const promptAfterHistory = statusResult(pane, 'Working... old output\n› Ask Codex to do anything', null, 1000);
  assert.strictEqual(promptAfterHistory.status, 'waiting_for_input');
  const codexWorkingWithPrompt = statusResult(pane, '• Working (2m 25s • esc to interrupt)\n› Ask Codex to do anything', null, 1100);
  assert.strictEqual(codexWorkingWithPrompt.status, 'working');
  assert.strictEqual(codexWorkingWithPrompt.input_readiness, 'ready');
  assert.deepStrictEqual(codexWorkingWithPrompt.submission_modes, ['steer']);
  assert.ok(codexWorkingWithPrompt.signals.includes('active_work_footer'));

  const work = statusResult(pane, 'Working...\nEsc to interrupt', {
    fingerprint: 'old',
    changedAt: 1000,
    observedAt: 1000
  }, 1500);
  assert.strictEqual(work.status, 'working');
  assert.strictEqual(work.accepts_input, null);
  assert.strictEqual(work.input_mode, 'unknown');
  assert.strictEqual(work.input_readiness, 'unknown');

  const compacting = statusResult(pane, 'Compacting context…', work, 2000);
  assert.strictEqual(compacting.status, 'compacting_context');
  assert.strictEqual(compacting.accepts_input, false);

  const background = statusResult(pane, '› Ask Codex to do anything\nWaiting for background terminal\n1 background terminal running', null, 2500);
  assert.strictEqual(background.status, 'waiting_for_input');
  assert.strictEqual(background.foreground_input_ready, true);
  assert.strictEqual(background.background_working, true);
  assert.strictEqual(background.input_safety, 'defer_background_work');

  const unknown = statusResult({ ...pane, command: 'bash', title: 'shell' }, 'a quiet shell', null, 1000);
  assert.strictEqual(unknown.status, 'unknown');
  assert.strictEqual(unknown.accepts_input, null);

  const stable = statusResult(pane, 'stable output', null, 1000);
  const idle = statusResult(pane, 'stable output', stable, 5000);
  assert.strictEqual(idle.status, 'unknown');

  const exited = statusResult({ ...pane, exited: true }, '', null, 1000);
  assert.strictEqual(exited.status, 'exited');
  assert.strictEqual(exited.accepts_input, false);

  assert.strictEqual(statusResult({ ...pane, command: 'claude', title: 'claude', tabName: 'Claude' }, '❯', null, 1000).detector, 'claude');
  assert.strictEqual(statusResult({ ...pane, command: 'pi', title: 'pi', tabName: 'Pi' }, '>', null, 1000).detector, 'pi');
  const pigFinished = statusResult({ ...pane, command: 'pig', title: 'pig', tabName: 'Pig' }, 'old output: Working\n\n> ', null, 1000);
  assert.strictEqual(pigFinished.detector, 'pig');
  assert.notStrictEqual(pigFinished.status, 'working');
  assert.strictEqual(statusResult({ ...pane, command: 'pig', title: 'pig', tabName: 'Pig' }, 'old output\n\n⠙ Working', null, 1000).status, 'working');
});

test('zellij: generic recent screen change does not promote readiness', () => {
  const pane = { id: 8, tabId: 7, tabName: 'Mystery', label: 'Mystery', title: 'shell', command: 'bash', cwd: '/tmp', exited: false, held: false };
  const first = statusResult(pane, 'ordinary shell output', null, 1000);
  const second = statusResult(pane, 'ordinary shell output changed', first, 1100);
  assert.notStrictEqual(second.status, 'working');
  assert.strictEqual(second.input_readiness, 'unknown');
  assert.ok(!second.signals.includes('recent_screen_change'));
});

test('zellij: failed recapture preserves same-pane adapter identity but never readiness', async () => {
  let captures = 0;
  const controller = createZellijController({
    env: { ZELLIJ: '1', ZELLIJ_SESSION_NAME: 'adapter-fixture' },
    execSync: (file, args) => args[0] === '--version' ? 'zellij 0.40' : paneJson.replace('"title":"Codex"', '"title":"Codex"'),
    exec: async (file, args) => {
      if (args.includes('dump-screen')) {
        captures++;
        if (captures > 1) throw Object.assign(new Error('delayed capture'), { code: 'ETIMEDOUT' });
        return { stdout: '› Ask Codex to do anything', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    }
  });
  const agentId = 'tab:1/pane:1';
  const first = await controller.statusForAgent(agentId, [agentId], { fresh: true });
  assert.strictEqual(first.detector, 'codex');
  const failed = await controller.statusForAgent(agentId, [agentId], { fresh: true });
  assert.strictEqual(failed.status, 'unavailable');
  assert.strictEqual(failed.detector, 'codex');
  assert.strictEqual(failed.input_readiness, 'unknown');
  assert.deepStrictEqual(failed.submission_modes, []);
  assert.ok(failed.signals.some(signal => signal.startsWith('screen_capture_failed:')));
});

test('zellij: Codex composer classification is bottom-anchored and conservative', () => {
  const pane = { command: 'codex', title: 'codex', tabName: 'Bob', exited: false, held: false };
  const footer = 'GPT-6-Luna low · ~/repos/ai/bos · for agents · ? for shortcuts';
  const empty = statusResult(pane, `old output\n18:22› Ask Codex to do anything ${footer}`, null, 1000);
  assert.strictEqual(empty.input_readiness, 'ready');
  assert.strictEqual(empty.draft_present, false);
  const draft = statusResult(pane, `18:22› Ask Codex to do anything\n› review the failing CI lane\n${footer}`, null, 1000);
  assert.strictEqual(draft.input_readiness, 'draft_present');
  assert.strictEqual(draft.draft_present, true);
  assert.deepStrictEqual(draft.submission_modes, []);
  const historical = statusResult(pane, `› old submitted prompt\nworked for 22m\nreport complete`, null, 1000);
  assert.strictEqual(historical.input_readiness, 'unknown');
  assert.strictEqual(historical.draft_present, false);
  const quoted = statusResult(pane, `assistant said: › do not send this\n${footer}`, null, 1000);
  assert.strictEqual(quoted.input_readiness, 'unknown');
  const working = statusResult(pane, `• Working (2m • esc to interrupt)\n› Ask Codex to do anything`, null, 1000);
  assert.strictEqual(working.status, 'working');
  assert.strictEqual(working.input_readiness, 'ready');
  const wrapped = statusResult(pane, `› first line of draft\nsecond line of draft\n${footer}`, null, 1000);
  assert.strictEqual(wrapped.input_readiness, 'draft_present');
  assert.strictEqual(new Set(wrapped.signals).size, wrapped.signals.length);
});

test('zellij: flattened Codex completion footer recognizes only the exact trailing empty composer', () => {
  const pane = { command: 'codex', title: 'codex', tabName: 'Hugo', exited: false, held: false };
  const flattened = fs.readFileSync(path.join(__dirname, 'fixtures', 'codex-flattened-completion-footer.txt'), 'utf8').trimEnd();
  const ready = statusResult(pane, flattened, null, 1000);
  assert.strictEqual(ready.status, 'waiting_for_input');
  assert.strictEqual(ready.input_readiness, 'ready');
  assert.strictEqual(ready.accepts_input, true);
  assert.strictEqual(ready.draft_present, false);
  assert.deepStrictEqual(ready.submission_modes, ['auto']);

  const liveWhitespace = flattened.replace('... ⚠', '                 ⚠');
  const liveReady = statusResult(pane, liveWhitespace, null, 1000);
  assert.strictEqual(liveReady.input_readiness, 'ready');
  assert.strictEqual(liveReady.accepts_input, true);

  const quota = flattened.replace('06:48›', '06:48     ⚠ 5h limit: 35% left · resets at 09:50 · /status›');
  const quotaReady = statusResult(pane, quota, null, 1000);
  assert.strictEqual(quotaReady.input_readiness, 'ready');
  assert.strictEqual(quotaReady.accepts_input, true);
  assert.strictEqual(quotaReady.codex_composer_reason, null);
  const quotaWhitespace = quota.replace('09:50 · /status', '09:50        ·        /status');
  assert.strictEqual(statusResult(pane, quotaWhitespace, null, 1000).input_readiness, 'ready');
  const quotaWrapped = quota.replace(' GPT-5.6-Luna medium · ', '\nGPT-5.6-Luna medium · ');
  assert.strictEqual(statusResult(pane, quotaWrapped, null, 1000).input_readiness, 'ready');

  const staleHistory = statusResult(pane, `old output\n${flattened}`, null, 1000);
  assert.strictEqual(staleHistory.input_readiness, 'ready');
  const historicalProgress = statusResult(pane, `• Working (23m • esc to interrupt)\n${flattened}`, null, 1000);
  assert.strictEqual(historicalProgress.input_readiness, 'unknown');
  assert.deepStrictEqual(historicalProgress.submission_modes, []);
  const quoted = statusResult(pane, `assistant said: ${flattened}`, null, 1000);
  assert.strictEqual(quoted.input_readiness, 'unknown');
  const quotedQuota = statusResult(pane, `assistant said: ${quota}`, null, 1000);
  assert.strictEqual(quotedQuota.input_readiness, 'unknown');
  assert.match(String(quotedQuota.codex_composer_reason), /completion|no_candidate/);
  const draft = statusResult(pane, flattened.replace('› Ask Codex to do anything', '› review the failing CI lane'), null, 1000);
  // The now-verified exact shortcut/warning footer identifies this as a
  // user draft rather than unknown. It must remain ineligible for a paste.
  assert.strictEqual(draft.input_readiness, 'draft_present');
  assert.strictEqual(draft.draft_present, true);
  assert.deepStrictEqual(draft.submission_modes, []);
  assert.strictEqual(draft.accepts_input, false);
  const multipleMarkers = statusResult(pane, flattened.replace('Inventory Actions artifacts', 'Inventory › Actions artifacts'), null, 1000);
  assert.strictEqual(multipleMarkers.input_readiness, 'unknown');
  const staleCompletion = statusResult(pane, `${flattened}\nstale earlier output`, null, 1000);
  assert.strictEqual(staleCompletion.input_readiness, 'unknown');
  const multipleFlattened = statusResult(pane, `${flattened}\n${flattened}`, null, 1000);
  assert.strictEqual(multipleFlattened.input_readiness, 'unknown');
  const modelMasquerade = statusResult(pane, flattened.replace('GPT-5.6-Luna', 'draft text'), null, 1000);
  assert.strictEqual(modelMasquerade.input_readiness, 'unknown');

  for (const unsafe of [
    `${flattened}\n• Working (2m • esc to interrupt)`,
    `${flattened}\nSelect a model:\n1. Keep current`,
    `previous instruction marker\n${flattened}`,
    flattened.replace('← for agents · ? for shortcuts', '← for agents'),
    flattened.replace('... ⚠ 3 warnings', '... Working ... ⚠ 3 warnings'),
    quota.replace('/status› Ask Codex', '/unknown› Ask Codex'),
    quota.replace('⚠ 5h limit: 35% left · resets at 09:50', '⚠ 5h limit: 35% left · unknown notification'),
    flattened + ' unexpected trailing text'
  ]) {
    const result = statusResult(pane, unsafe, null, 1000);
    assert.notStrictEqual(result.input_readiness, 'ready');
    assert.deepStrictEqual(result.submission_modes, []);
  }
  const backgroundFooter = statusResult(pane, `${flattened}\nWaiting for background terminal\n1 background terminal running`, null, 1000);
  assert.equal(backgroundFooter.background_working, true);
  assert.equal(backgroundFooter.input_readiness, 'ready');
  assert.deepStrictEqual(backgroundFooter.submission_modes, []);
  const spinner = statusResult({ ...pane, title: 'codex ⠋' }, flattened, null, 1000);
  assert.notStrictEqual(spinner.input_readiness, 'ready');
  assert.deepStrictEqual(spinner.submission_modes, []);
});

test('zellij: readiness decisions log bounded evidence without terminal text', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-readiness-log-'));
  try {
    configure({ directory: dir, verbosity: 'debug' });
    statusResult({ command: 'codex', title: 'codex', tabName: 'Bob', exited: false, held: false }, '› secret draft text\nGPT-6-Luna low · ~/repo', null, 1000);
    const body = fs.readFileSync(getLoggerSettings().file, 'utf8');
    assert.match(body, /agent_readiness_decision/);
    assert.match(body, /"detector":"codex"/);
    assert.doesNotMatch(body, /secret draft text/);
    assert.doesNotMatch(body, /GPT-6-Luna/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('zellij: Pi/PiG structural editor fixtures separate idle readiness, drafts, and work', () => {
  const jinIdle = [
    '────────────────────────────────────────────────────────────────────────',
    '────────────────────────────────────────────────────────────────────────',
    '~/repos/ai/bos (main)',
    '↑1.1M ↓297k R158M CH99.9% 46.1%/1.0M (auto) (alibaba) qwen3.8-flash • medium'
  ].join('\n');
  const idle = statusResult({ command: 'bash', title: 'pig - bos', processIdentity: { family: 'pig' }, tabName: 'Jin', exited: false, held: false }, jinIdle, null, 1000);
  assert.strictEqual(idle.detector, 'pig');
  assert.strictEqual(idle.status, 'idle');
  assert.strictEqual(idle.accepts_input, true);
  assert.strictEqual(idle.input_readiness, 'ready');
  assert.deepStrictEqual(idle.submission_modes, ['auto']);
  assert.strictEqual(idle.draft_present, false);

  const draft = statusResult({ command: 'bash', title: 'pig - bos', processIdentity: { family: 'pig' }, tabName: 'Jin', exited: false, held: false }, [
    '────────────────────────────────────────────────────────────────────────',
    'review this draft before sending',
    '────────────────────────────────────────────────────────────────────────',
    '~/repos/ai/bos (main)',
    '↑1k ↓2k R3M CH99% (auto) qwen • medium'
  ].join('\n'), null, 1000);
  assert.strictEqual(draft.status, 'idle');
  assert.strictEqual(draft.input_readiness, 'draft_present');
  assert.strictEqual(draft.accepts_input, false);
  assert.deepStrictEqual(draft.submission_modes, []);

  const aliceWorking = statusResult({ command: 'bash', title: 'pig - bos', processIdentity: { family: 'pig' }, tabName: 'Alice', exited: false, held: false }, [
    '... (10 earlier lines, ctrl+o to expand)',
    '────────────────────────────────────────────────────────────────────────',
    '────────────────────────────────────────────────────────────────────────',
    '~/repos/ai/bos (main)',
    '↑504k ↓320k R68M CH99.8% 26.6%/262k (auto) (llm-strata) qwen3 • medium',
    '⠧ Working'
  ].join('\n'), null, 1000);
  assert.strictEqual(aliceWorking.status, 'working');
  assert.strictEqual(aliceWorking.input_readiness, 'unknown');
  assert.deepStrictEqual(aliceWorking.submission_modes, []);
  assert.ok(aliceWorking.signals.includes('progress_text'));

  const piIdle = statusResult({ command: 'pi', title: 'pi', processIdentity: { family: 'pi' }, tabName: 'Pi', exited: false, held: false }, jinIdle, null, 1000);
  assert.strictEqual(piIdle.detector, 'pi');
  assert.strictEqual(piIdle.input_readiness, 'ready');
  const stableFirst = statusResult({ command: 'pi', title: 'pi', processIdentity: { family: 'pi' }, tabName: 'Pi', exited: false, held: false }, 'stable output', null, 1000);
  const stale = statusResult({ command: 'pi', title: 'pi', processIdentity: { family: 'pi' }, tabName: 'Pi', exited: false, held: false }, 'stable output', stableFirst, 5000);
  assert.strictEqual(stale.status, 'unknown');
  assert.strictEqual(stale.input_readiness, 'unknown');
});

test('zellij: PiG fresh session zero-token footer is ready without arrow evidence', () => {
  const fresh = fs.readFileSync(path.join(__dirname, 'fixtures', 'pig-fresh-session.txt'), 'utf8').trimEnd();
  const result = statusResult({ command: 'bash', title: 'pig - bos', processIdentity: { family: 'pig' }, tabName: 'Alice', exited: false, held: false }, fresh, null, 1000);
  assert.strictEqual(result.detector, 'pig');
  assert.strictEqual(result.status, 'idle');
  assert.strictEqual(result.input_readiness, 'ready');
  assert.strictEqual(result.accepts_input, true);
  assert.deepStrictEqual(result.submission_modes, ['auto']);
  assert.strictEqual(result.draft_present, false);
});

test('zellij: PiG fresh editor safety negatives remain fail closed', () => {
  const pane = { command: 'bash', title: 'pig - bos', processIdentity: { family: 'pig' }, tabName: 'Alice', exited: false, held: false };
  const footer = '0.0%/262k (auto) (openrouter) moonshotai/kimi-k2.6 • medium';
  const separators = '────────────────────────────────────────────────────────────────────────';
  const screen = body => [separators, body, separators, '~/repos/ai/bos (main)', footer].join('\n');
  const draft = statusResult(pane, screen('review this draft'), null, 1000);
  assert.strictEqual(draft.input_readiness, 'draft_present');
  assert.strictEqual(draft.accepts_input, false);
  assert.deepStrictEqual(draft.submission_modes, []);

  const menu = statusResult(pane, `${screen('')}\n\nSelect a model:\n1. Keep current`, null, 1000);
  assert.strictEqual(menu.input_readiness, 'unknown');
  assert.strictEqual(menu.accepts_input, null);
  assert.deepStrictEqual(menu.submission_modes, []);

  const busy = statusResult(pane, `${screen('')}\n⠧ Working`, null, 1000);
  assert.strictEqual(busy.status, 'working');
  assert.strictEqual(busy.input_readiness, 'unknown');
  assert.deepStrictEqual(busy.submission_modes, []);

  const history = statusResult(pane, `old editor\n${screen('')}`, null, 1000);
  assert.strictEqual(history.input_readiness, 'ready');
  const historicalOnly = statusResult(pane, 'old editor output\n0.0%/262k (auto) (openrouter) moonshotai/kimi-k2.6 • medium', null, 1000);
  assert.strictEqual(historicalOnly.input_readiness, 'unknown');

  const partial = statusResult(pane, `${separators}\n${separators}\n~/repos/ai/bos (main)\n0.0%/262k (auto)`, null, 1000);
  assert.strictEqual(partial.input_readiness, 'unknown');
  const spoof = statusResult(pane, `${separators}\nassistant quoted ${footer}\n${separators}\n~/repos/ai/bos (main)\nnot a usage footer`, null, 1000);
  assert.strictEqual(spoof.input_readiness, 'unknown');
});

test('zellij: branchless Pi/Pig editor admits one verified delivery and refuses unsafe input (issue #5)', async () => {
  const agentId = 'tab:1/pane:1';
  const divider = '─'.repeat(80);
  const footer = '0.0%/262k (auto) (fixture-provider) fixture-model • medium';
  const editor = content => [divider, content, divider, '~/workspace', footer].join('\n');
  for (const [family, scenario] of [
    ['pi', 'idle'], ['pig', 'idle'], ['pig', 'draft'], ['pig', 'busy'],
    ['pig', 'menu'], ['pig', 'conflicting-paste'], ['pig', 'revoked']
  ]) {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-pi05-delivery-'));
    const calls = [];
    let enabled = true;
    const panes = JSON.stringify([{ id: 1, tab_id: 1, tab_name: family,
      title: family, pane_command: family, pane_cwd: '/tmp',
      exited: false, is_suppressed: false, is_selectable: true }]);
    let screen = scenario === 'draft' ? editor('human draft') :
      scenario === 'busy' ? '⠧ Working\n' + editor('') :
      scenario === 'menu' ? 'Select a model:\n' + editor('') : editor('');
    const controller = createZellijController({
      env: { ZELLIJ: '1', ZELLIJ_SESSION_NAME: 'pi05-' + family + '-' + scenario },
      tempRoot,
      execSync: (file, args) => args[0] === '--version' ? 'zellij 0.40' : panes,
      exec: async (file, args) => {
        calls.push(args);
        if (args.includes('paste')) {
          screen = editor(scenario === 'conflicting-paste' ? 'human replacement draft' : args.at(-1));
          if (scenario === 'revoked') enabled = false;
        }
        if (args.includes('write') && args.at(-1) === '13') screen = editor('');
        return { stdout: args.includes('dump-screen') ? screen : '', stderr: '' };
      }
    });
    const options = { project_root: '/tmp', correlation_key: 'pi05-' + family + '-' + scenario,
      authorization: () => ({ enabled, project_root: '/tmp', allow_unknown_readiness: false, read_only: false }) };
    const effectCount = () => ({
      paste: calls.filter(args => args.includes('paste')).length,
      enter: calls.filter(args => args.includes('write') && args.at(-1) === '13').length
    });
    try {
      if (scenario === 'idle') {
        const sent = await controller.sendMessage(agentId, [agentId], 'fixture instruction', options);
        assert.equal(sent.delivery_state, 'submitted');
        assert.deepEqual(effectCount(), { paste: 1, enter: 1 });
        const status = controller.getDeliveryStatus(sent.request_id);
        assert.ok(status.evidence.some(event => event.state === 'composer_verified'));
        const repeated = await controller.sendMessage(agentId, [agentId], 'fixture instruction', options);
        assert.equal(repeated.request_id, sent.request_id);
        assert.deepEqual(effectCount(), { paste: 1, enter: 1 });
      } else {
        await assert.rejects(() => controller.sendMessage(agentId, [agentId], 'fixture instruction', options));
        assert.deepEqual(effectCount(), { paste: ['conflicting-paste', 'revoked'].includes(scenario) ? 1 : 0, enter: 0 }, scenario);
      }
    } finally { fs.rmSync(tempRoot, { recursive: true, force: true }); }
  }
});

test('zellij: issue #5 repro is field-name invariant - terminal_command-only PiG panes classify identically', async () => {
  // The installed Zellij 0.44.1 that produced the original #5 report emits
  // terminal_command rather than pane_command. Every existing #5 control fed
  // pane_command only, so a field-name regression could pass them. This lane
  // reruns the PiG readiness decisions against terminal_command-only pane
  // records and pins parity with the pane_command shape, deterministically
  // through injected command surfaces (no installed Zellij).
  const agentId = 'tab:1/pane:1';
  const divider = '\u2500'.repeat(80);
  const footer = '0.0%/262k (auto) (fixture-provider) fixture-model \u2022 medium';
  const editor = content => [divider, content, divider, '~/workspace', footer].join('\n');
  for (const scenario of ['idle', 'draft', 'busy', 'menu']) {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-pi05-termcmd-'));
    const calls = [];
    const paneRow = { id: 1, tab_id: 1, tab_name: 'pig', title: 'pig', terminal_command: 'pig',
      pane_cwd: '/tmp', exited: false, is_suppressed: false, is_selectable: true };
    const panes = JSON.stringify([paneRow]);
    let screen = scenario === 'draft' ? editor('human draft') :
      scenario === 'busy' ? '\u2827 Working\n' + editor('') :
      scenario === 'menu' ? 'Select a model:\n' + editor('') : editor('');
    const controller = createZellijController({
      env: { ZELLIJ: '1', ZELLIJ_SESSION_NAME: 'pi05-term-' + scenario },
      tempRoot,
      execSync: (file, args) => args[0] === '--version' ? 'zellij 0.44.1' : panes,
      exec: async (file, args) => {
        calls.push(args);
        if (args.includes('paste')) screen = editor(args.at(-1));
        if (args.includes('write') && args.at(-1) === '13') screen = editor('');
        return { stdout: args.includes('dump-screen') ? screen : '', stderr: '' };
      }
    });
    const options = { project_root: '/tmp', correlation_key: 'pi05-term-' + scenario,
      authorization: () => ({ enabled: true, project_root: '/tmp', allow_unknown_readiness: false, read_only: false }) };
    const effects = () => calls.filter(args => args.includes('write') && args.at(-1) === '13').length;
    try {
      if (scenario === 'idle') {
        const sent = await controller.sendMessage(agentId, [agentId], 'fixture instruction', options);
        assert.equal(sent.delivery_state, 'submitted', 'terminal_command-only PiG idle pane must be admitted exactly like the pane_command shape');
        assert.equal(effects(), 1);
      } else {
        await assert.rejects(() => controller.sendMessage(agentId, [agentId], 'fixture instruction', options),
          `terminal_command-only PiG ${scenario} pane must refuse before effects`);
        assert.equal(effects(), 0);
        assert.equal(calls.filter(args => args.includes('paste')).length, 0, 'refusal must happen before any paste in the non-idle shapes');
      }
    } finally {
      controller?.close?.();
      fs.rmSync(tempRoot, { recursive: true, force: true });
    }
  }
});

test('zellij: statusSnapshot returns structured live status', async () => {
  let screen = '› Ask Codex to do anything';
  const controller = createZellijController({
    env: { ZELLIJ: '0' },
    execSync: (file, args) => args[0] === '--version' ? 'zellij 0.40' : paneJson.replace('"title":"Codex"', '"title":"codex"'),
    exec: async (file, args) => args.includes('dump-screen')
      ? { stdout: screen, stderr: '' }
      : { stdout: '', stderr: '' }
  });
  const agentId = 'tab:1/pane:1';
  const first = await controller.statusSnapshot([agentId]);
  assert.strictEqual(first.agents[0].status, 'waiting_for_input');
  assert.strictEqual(first.agents[0].agent_id, agentId);
  screen = 'Working...\nEsc to interrupt';
  await new Promise(resolve => setTimeout(resolve, 1050));
  const second = await controller.statusSnapshot([agentId]);
  assert.strictEqual(second.agents[0].status, 'working');
  await assert.rejects(() => controller.statusSnapshot([], agentId), /Agent is not enabled/);
});

test('zellij: status ignores rows beyond the fresh pane viewport', async () => {
  const geometryPanes = paneJson.replace(
    '"title":"Codex"',
    '"title":"Codex","pane_content_rows":2,"pane_content_columns":240,' +
      '"cursor_coordinates_in_pane":[2,1]'
  );
  const controller = createZellijController({
    env: { ZELLIJ: '0' },
    execSync: (file, args) => args[0] === '--version' ? 'zellij 0.40' : geometryPanes,
    exec: async (file, args) => args.includes('dump-screen') ? {
      stdout: '› Ask Codex to do anything\nGPT-5 medium · /repo · ? for shortcuts\n' +
        '› obsolete human draft\nselect a model', stderr: ''
    } : { stdout: '', stderr: '' }
  });
  const result = await controller.statusSnapshot(['tab:1/pane:1']);
  assert.equal(result.agents[0].input_readiness, 'ready');
  assert.equal(result.agents[0].draft_present, false);
  assert.equal(result.agents[0].interactive_menu_state, 'none');
});

test('zellij: async inventory uses structured viewport geometry for status', async () => {
  const geometryPanes = paneJson.replace(
    '"title":"Codex"',
    '"title":"Codex","pane_content_rows":2,"pane_content_columns":240,' +
      '"cursor_coordinates_in_pane":[2,1]'
  );
  const observers = [];
  const controller = createZellijController({
    env: { ZELLIJ: '1' },
    asyncInventoryOnly: true,
    execSync: (file, args) => args[0] === '--version' ? 'zellij 0.46.1' : '',
    inventoryExec: async () => ({ stdout: geometryPanes, stderr: '' }),
    observationObserverFactory: () => {
      const observer = new EventEmitter();
      observer.start = () => queueMicrotask(() => observer.emit('observation', {
        epoch: 1,
        value: {
          pane_id: 'terminal_1',
          is_initial: true,
          viewport: [
            '› Ask Codex to do anything',
            'GPT-5 medium · /repo · ? for shortcuts',
            '› obsolete human draft',
            'select a model'
          ]
        }
      }));
      observer.stop = () => {};
      observers.push(observer);
      return observer;
    }
  });
  try {
    const result = await controller.statusSnapshot(['tab:1/pane:1']);
    assert.equal(result.agents[0].input_readiness, 'ready');
    assert.equal(result.agents[0].draft_present, false);
    assert.equal(result.agents[0].interactive_menu_state, 'none');
    assert.equal(observers.length, 1);
  } finally {
    controller.close();
  }
});

test('zellij: safe delivery lifecycle refuses busy panes and detects replacement', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-delivery-test-'));
  let panes = paneJson.replace('"title":"Codex"', '"title":"codex"');
  const calls = [];
  let screen = '› Ask Codex to do anything\nGPT low · /tmp · ? for shortcuts';
  const controller = createZellijController({
    env: { ZELLIJ: '1' },
    tempRoot,
    execSync: (file, args) => args[0] === '--version' ? 'zellij 0.40' : panes,
    exec: async (file, args) => {
      calls.push(args);
      if (args.includes('paste')) screen = `› ${args.at(-1)}\nGPT low · /tmp · ? for shortcuts`;
      if (args.includes('action') && args.includes('write') && args.at(-1) === '13') screen = '› Ask Codex to do anything\nGPT low · /tmp · ? for shortcuts';
      return args.includes('dump-screen') ? { stdout: screen, stderr: '' } : { stdout: '', stderr: '' };
    }
  });
  const agentId = 'tab:1/pane:1';
  try {
    const sent = await controller.sendMessage(agentId, [agentId], 'do the task');
    assert.strictEqual(sent.delivery_state, 'submitted');
    assert.match(sent.request_id, /^[0-9a-f-]{36}$/);
    assert.ok(calls.some(args => args.some(value => String(value).includes('imperative instructions'))));
    const status = controller.getDeliveryStatus(sent.request_id);
    assert.strictEqual(status.delivery_state, 'submitted');
    const callsBeforeReplay = calls.length;
    const replay = await controller.sendMessage(agentId, [agentId], 'do the task', {
      correlation_key: 'delivery-replay-test',
      project_root: '/repo'
    });
    assert.strictEqual(replay.delivery_state, 'submitted');
    const callsAfterFirstCorrelatedSend = calls.length;
    const second = await controller.sendMessage(agentId, [agentId], 'do the task', {
      correlation_key: 'delivery-replay-test',
      project_root: '/repo'
    });
    assert.strictEqual(second.request_id, replay.request_id);
    assert.strictEqual(calls.length, callsAfterFirstCorrelatedSend);
    assert.ok(callsAfterFirstCorrelatedSend > callsBeforeReplay);
    await assert.rejects(() => controller.sendMessage(agentId, [agentId], 'different task', {
      correlation_key: 'delivery-replay-test',
      project_root: '/repo'
    }), /different payload/);
    panes = paneJson.replace('{"id":1,', '{"id":9,').replace('"title":"Codex"', '"title":"replacement"');
    const replaced = controller.getDeliveryStatus(sent.request_id);
    assert.strictEqual(replaced.delivery_state, 'target_replaced');
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('zellij: historical readiness prose is not active progress evidence', () => {
  const pane = { command: 'codex', title: 'codex', tabName: 'Hugo', exited: false, held: false };
  const historical = statusResult(pane, 'working, input_readiness: ready, accepts_input: true, modes auto/steer, with progress/spinner/interruptible signals and no draft', null, 1000);
  assert.notStrictEqual(historical.status, 'working');
  assert.ok(!historical.signals.includes('progress_text'));
  assert.equal(permitsUnknownReadiness({ ...historical, detector: 'codex' }, true, true, { freshCapture: true, targetVerified: true }), true);
  assert.equal(permitsUnknownReadiness({ ...historical, detector: 'generic' }, true, true, { freshCapture: true, targetVerified: true }), false);
  assert.equal(permitsUnknownReadiness({ ...historical, signals: ['progress_text'] }, true, true, { freshCapture: true, targetVerified: true }), false);
  assert.equal(permitsUnknownReadiness({ ...historical, status: 'working' }, true, true, { freshCapture: true, targetVerified: true }), false);
});

test('zellij: unknown-readiness fallback is explicit, auto-only, known-app, and verified before Enter', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-unknown-readiness-final-'));
  const panes = JSON.stringify([{ id: 1, tab_id: 1, tab_name: 'Hugo', title: 'codex', pane_command: 'codex', pane_cwd: '/tmp', exited: false, is_suppressed: false, is_selectable: true }]);
  const calls = [];
  let screen = 'quiet shell output';
  const controller = createZellijController({
    env: { ZELLIJ: '1', ZELLIJ_SESSION_NAME: 'unknown-final' }, tempRoot,
    execSync: (file, args) => args[0] === '--version' ? 'zellij 0.44.1' : panes,
    exec: async (file, args) => {
      calls.push(args);
      if (args.includes('paste')) screen = `› ${args.at(-1)}\nGPT low · /tmp · ? for shortcuts`;
      return { stdout: args.includes('dump-screen') ? screen : '', stderr: '' };
    }
  });
  const agentId = 'tab:1/pane:1';
  await assert.rejects(() => controller.sendMessage(agentId, [agentId], 'policy off', { allow_unknown_readiness: true, unknown_readiness_policy: false }), /human-owned policy/);
  await assert.rejects(() => controller.sendMessage(agentId, [agentId], 'steer is not allowed', { allow_unknown_readiness: true, unknown_readiness_policy: true, submission_mode: 'steer' }), /only supports submission_mode=auto/);
  const sent = await controller.sendMessage(agentId, [agentId], 'safe unknown fallback', { allow_unknown_readiness: true, unknown_readiness_policy: true });
  assert.equal(sent.readiness_override, 'unknown_readiness_human_policy');
  assert.equal(sent.submission_semantics, 'human_policy_unknown_readiness');
  assert.ok(calls.some(args => args.includes('paste')));
  assert.ok(calls.some(args => args.includes('write')));
  screen = 'Compacting context…';
  await new Promise(resolve => setTimeout(resolve, 1050));
  await assert.rejects(() => controller.sendMessage(agentId, [agentId], 'historical prose only', { allow_unknown_readiness: true, unknown_readiness_policy: true }), /not verified|unsafe/);
});

test('zellij: delivery status separates temporary pane loss from verified replacement', () => {
  const requestId = '00000000-0000-4000-8000-000000000077';
  const target = { name: 'Codex', tab_name: 'Work', pane_id: 1, tab_id: 1 };
  deliveryStore.upsert({ request_id: requestId, agent_id: 'tab:1/pane:1', target_signature: 'tab:1/pane:1', target, delivery_state: 'submitted', transport_state: 'submitted', evidence: [{ state: 'enter_accepted' }] });
  const make = snapshots => {
    let remaining = [...snapshots];
    return createZellijController({
      env: { ZELLIJ: '1' },
      execSync: (file, args) => args[0] === '--version' ? 'zellij 0.40' : (remaining.length ? remaining.shift() : snapshots[snapshots.length - 1]),
      exec: async () => ({ stdout: '', stderr: '' })
    });
  };
  const temporarilyMissing = make(['[]', '{partial']);
  const uncertain = temporarilyMissing.getDeliveryStatus(requestId);
  assert.strictEqual(uncertain.delivery_state, 'submitted');
  assert.strictEqual(uncertain.availability.state, 'temporarily_missing');
  assert.match(uncertain.availability.reason, /incomplete|empty/);

  const replacementJson = paneJson.replace('{"id":1,', '{"id":9,').replace('"title":"Codex"', '"title":"replacement"');
  const replaced = make([replacementJson]).getDeliveryStatus(requestId);
  assert.strictEqual(replaced.delivery_state, 'target_replaced');
  assert.strictEqual(replaced.availability.state, 'target_replaced');

  const renamedJson = paneJson.replace('"title":"Codex"', '"title":"new title"');
  const renamed = make([renamedJson]).getDeliveryStatus(requestId);
  assert.strictEqual(renamed.delivery_state, 'submitted');
  assert.strictEqual(renamed.availability.state, 'available');

  const unavailable = createZellijController({ env: {}, execSync: () => { throw new Error('zellij unavailable'); } });
  const unavailableStatus = unavailable.getDeliveryStatus(requestId);
  assert.strictEqual(unavailableStatus.delivery_state, 'target_unavailable');
  assert.strictEqual(unavailableStatus.availability.reason, 'zellij_unavailable');
});

test('zellij: delivery continuity ignores metadata but detects verified process replacement', () => {
  const requestId = '00000000-0000-4000-8000-000000000078';
  const original = JSON.parse(paneJson);
  original[1].pane_pid = 4242;
  original[1].process_identity = { family: 'codex', pid: 4242, start_time_ticks: 100, source: 'fixture_process' };
  const renamed = JSON.parse(JSON.stringify(original));
  renamed[1].title = 'new title'; renamed[1].pane_command = 'bash'; renamed[1].pane_cwd = '/other/workspace';
  const replaced = JSON.parse(JSON.stringify(renamed));
  replaced[1].pane_pid = 4243;
  replaced[1].process_identity = { family: 'codex', pid: 4243, start_time_ticks: 200, source: 'fixture_process' };
  const make = value => createZellijController({
    env: { ZELLIJ: '1', ZELLIJ_SESSION_NAME: 'continuity-test' },
    workspaceGeneration: () => 'generation-a',
    execSync: (file, args) => args[0] === '--version' ? 'zellij 0.40' : JSON.stringify(value),
    exec: async () => ({ stdout: '', stderr: '' })
  });
  const source = make(original);
  const target = source.authorizationTarget('tab:1/pane:1', ['tab:1/pane:1']);
  deliveryStore.upsert({ request_id: requestId, agent_id: 'tab:1/pane:1', target_signature: 'tab:1/pane:1', target: { ...target, pane_id: 1, tab_id: 1, continuity: target.continuity }, delivery_state: 'submitted', transport_state: 'submitted' });
  const renamedStatus = make(renamed).getDeliveryStatus(requestId);
  assert.equal(renamedStatus.availability.state, 'available');
  const replacedStatus = make(replaced).getDeliveryStatus(requestId);
  assert.equal(replacedStatus.availability.state, 'target_replaced');
});

test('zellij: incomplete inventory is uncertainty, not replacement, before paste', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-partial-inventory-'));
  let captures = 0; const calls = [];
  const controller = createZellijController({
    env: { ZELLIJ: '1', ZELLIJ_SESSION_NAME: 'partial-test' }, tempRoot,
    execSync: (file, args) => {
      if (args[0] === '--version') return 'zellij 0.40';
      captures += 1;
      return captures <= 2 ? paneJson : '{partial';
    },
    exec: async (file, args) => {
      calls.push(args);
      return { stdout: args.includes('dump-screen') ? '› Ask Codex to do anything' : '', stderr: '' };
    }
  });
  try {
    const requestId = '00000000-0000-4000-8000-000000000079';
    await assert.rejects(() => controller.sendMessage('tab:1/pane:1', ['tab:1/pane:1'], 'do not send', { request_id: requestId }), /continuity unavailable/);
    assert.equal(calls.some(args => args.includes('paste') || args.includes('write')), false);
    assert.equal(controller.getDeliveryStatus(requestId).transport_state, 'not_attempted');
  } finally { fs.rmSync(tempRoot, { recursive: true, force: true }); }
});

test('zellij: transient incomplete inventory retries read-only and writes terminal actions once', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-transient-inventory-'));
  const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-inventory-log-'));
  let captures = 0;
  let screen = '› Ask Codex to do anything\nGPT low · /tmp · ? for shortcuts';
  const calls = [];
  const controller = createZellijController({
    env: { ZELLIJ: '1', ZELLIJ_SESSION_NAME: 'transient-inventory' }, tempRoot,
    execSync: (file, args) => {
      if (args[0] === '--version') return 'zellij 0.40';
      captures += 1;
      return captures === 3 ? '{partial' : paneJson;
    },
    exec: async (file, args) => {
      calls.push(args);
      if (args.includes('paste')) screen = `› ${args.at(-1)}\nGPT low · /tmp · ? for shortcuts`;
      if (args.includes('action') && args.includes('write') && args.at(-1) === '13') screen = '› Ask Codex to do anything\nGPT low · /tmp · ? for shortcuts';
      return { stdout: args.includes('dump-screen') ? screen : '', stderr: '' };
    }
  });
  try {
    configure({ directory: logDir, verbosity: 'debug' });
    const sent = await controller.sendMessage('tab:1/pane:1', ['tab:1/pane:1'], 'retry the read-only inventory');
    assert.equal(sent.delivery_state, 'submitted');
    assert.equal(calls.filter(args => args.includes('paste')).length, 1);
    assert.equal(calls.filter(args => args.includes('action') && args.includes('write') && args.at(-1) === '13').length, 1);
    assert.ok(captures >= 4);
    const log = fs.readFileSync(getLoggerSettings().file, 'utf8');
    assert.match(log, /"event":"agent_inventory_observation"/);
    assert.match(log, /"category":"incomplete_inventory"/);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
    fs.rmSync(logDir, { recursive: true, force: true });
  }
});

test('zellij: complete replacement after incomplete retry blocks without terminal writes', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-replaced-inventory-'));
  let captures = 0;
  const calls = [];
  const replacement = paneJson.replace('{"id":1,', '{"id":9,').replace('"title":"Codex"', '"title":"replacement"');
  const controller = createZellijController({
    env: { ZELLIJ: '1', ZELLIJ_SESSION_NAME: 'replacement-inventory' }, tempRoot,
    execSync: (file, args) => {
      if (args[0] === '--version') return 'zellij 0.40';
      captures += 1;
      return captures === 3 ? '{partial' : captures === 4 ? replacement : paneJson;
    },
    exec: async (file, args) => { calls.push(args); return { stdout: '› Ask Codex to do anything', stderr: '' }; }
  });
  try {
    await assert.rejects(() => controller.sendMessage('tab:1/pane:1', ['tab:1/pane:1'], 'do not cross a replacement'), /target changed|continuity unavailable/);
    assert.equal(calls.some(args => args.includes('paste') || args.includes('write')), false);
  } finally { fs.rmSync(tempRoot, { recursive: true, force: true }); }
});

test('zellij: conflicting human draft after paste blocks Enter', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-human-draft-'));
  const calls = [];
  let screen = '› Ask Codex to do anything\nGPT low · /tmp · ? for shortcuts';
  const controller = createZellijController({
    env: { ZELLIJ: '1', ZELLIJ_SESSION_NAME: 'human-draft' }, tempRoot,
    execSync: (file, args) => args[0] === '--version' ? 'zellij 0.40' : paneJson,
    exec: async (file, args) => {
      calls.push(args);
      if (args.includes('paste')) screen = '› human text typed concurrently\nGPT low · /tmp · ? for shortcuts';
      return { stdout: args.includes('dump-screen') ? screen : '', stderr: '' };
    }
  });
  try {
    await assert.rejects(() => controller.sendMessage('tab:1/pane:1', ['tab:1/pane:1'], 'must not overwrite human text'), /could not verify the pasted instruction/);
    assert.equal(calls.filter(args => args.includes('paste')).length, 1);
    assert.equal(calls.some(args => args.includes('action') && args.includes('write') && args.at(-1) === '13'), false);
  } finally { fs.rmSync(tempRoot, { recursive: true, force: true }); }
});

test('zellij: server workspace grant is independent of mutable pane cwd', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-liv-cwd-'));
  const panes = paneJson.replace('"pane_cwd":"/repo"', '"pane_cwd":"/root"').replace('"process_identity":{"family":"codex","source":"fixture_process"}', '"process_identity":{"family":"codex","pid":4242,"start_time_ticks":100,"source":"fixture_process"}');
  const calls = [];
  let screen = '› Ask Codex to do anything\nGPT low · /root · ? for shortcuts';
  const controller = createZellijController({
    env: { ZELLIJ: '1', ZELLIJ_SESSION_NAME: 'liv-cwd' }, tempRoot,
    execSync: (file, args) => args[0] === '--version' ? 'zellij 0.40' : panes,
    exec: async (file, args) => {
      calls.push(args);
      if (args.includes('paste')) screen = `› ${args.at(-1)}\nGPT low · /root · ? for shortcuts`;
      return { stdout: args.includes('dump-screen') ? screen : '', stderr: '' };
    }
  });
  try {
    const sent = await controller.sendMessage('tab:1/pane:1', ['tab:1/pane:1'], 'use the authorized server workspace', {
      project_root: '/root/repos/ai',
      authorization: () => ({ enabled: true, project_root: '/root/repos/ai', allow_unknown_readiness: false, read_only: false })
    });
    assert.equal(sent.delivery_state, 'submitted');
    assert.ok(calls.some(args => args.includes('paste')) && calls.some(args => args.includes('write')));
  } finally { fs.rmSync(tempRoot, { recursive: true, force: true }); }
});

test('zellij: live authorization revocation stops before the second terminal effect', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-revocation-race-'));
  let enabled = true; const calls = [];
  const controller = createZellijController({
    env: { ZELLIJ: '1', ZELLIJ_SESSION_NAME: 'revocation-race' }, tempRoot,
    execSync: (file, args) => args[0] === '--version' ? 'zellij 0.40' : paneJson,
    exec: async (file, args) => { calls.push(args); if (args.includes('paste')) enabled = false; return { stdout: args.includes('dump-screen') ? '› Ask Codex to do anything' : '', stderr: '' }; }
  });
  try {
    await assert.rejects(() => controller.sendMessage('tab:1/pane:1', ['tab:1/pane:1'], 'stop after paste', {
      authorization: () => ({ enabled, project_root: '/repo', allow_unknown_readiness: false, read_only: false }), project_root: '/repo'
    }), /authorization was revoked/);
    assert.equal(calls.some(args => args.includes('paste')), true);
    assert.equal(calls.some(args => args.includes('write')), false);
  } finally { fs.rmSync(tempRoot, { recursive: true, force: true }); }
});

test('zellij: fresh delivery recapture rejects a flattened footer when work starts', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-flattened-recapture-'));
  const flattened = fs.readFileSync(path.join(__dirname, 'fixtures', 'codex-flattened-completion-footer.txt'), 'utf8').trimEnd();
  let captures = 0;
  const calls = [];
  const controller = createZellijController({
    env: { ZELLIJ: '1' },
    tempRoot,
    execSync: (file, args) => args[0] === '--version' ? 'zellij 0.40' : paneJson.replace('"title":"Codex"', '"title":"codex"'),
    exec: async (file, args) => {
      calls.push(args);
      if (args.includes('dump-screen')) {
        captures += 1;
        return { stdout: captures === 1 ? flattened : `${flattened}\n• Working (2m • esc to interrupt)`, stderr: '' };
      }
      return { stdout: '', stderr: '' };
    }
  });
  try {
    await assert.rejects(() => controller.sendMessage('tab:1/pane:1', ['tab:1/pane:1'], 'do not send during active work'), /target became unsafe before delivery/);
    assert.ok(captures >= 2);
    assert.equal(calls.some(args => args.includes('paste') || args.includes('write')), false);
  } finally { fs.rmSync(tempRoot, { recursive: true, force: true }); }
});

test('GH-17: incomplete pre-paste Codex redraw gets one fresh recheck, never an input retry', async () => {
  for (const [label, retryScreen, succeeds] of [
    ['recovered', '› Ask Codex to do anything', true],
    ['still-unknown', 'incomplete frame', false],
    ['human-draft', '› human draft\nGPT low · /repo · ? for shortcuts', false],
    ['working', '• Working (2m • esc to interrupt)\n› Ask Codex to do anything', false]
  ]) {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-prepaste-redraw-'));
    const calls = [];
    let captures = 0, pasted = null;
    const controller = createZellijController({
      env: { ZELLIJ: '1', ZELLIJ_SESSION_NAME: 'prepaste-redraw-' + label }, tempRoot,
      execSync: (file, args) => args[0] === '--version' ? 'zellij 0.40' : paneJson,
      exec: async (file, args) => {
        calls.push(args);
        if (args.includes('paste')) pasted = args.at(-1);
        if (!args.includes('dump-screen')) return { stdout: '', stderr: '' };
        captures++;
        const stdout = pasted ? '› ' + pasted + '\nGPT low · /repo · ? for shortcuts'
          : captures === 2 ? 'incomplete frame' : captures === 3 ? retryScreen : '› Ask Codex to do anything';
        return { stdout, stderr: '' };
      }
    });
    try {
      const delivery = controller.sendMessage('tab:1/pane:1', ['tab:1/pane:1'], 'isolated redraw regression');
      if (succeeds) assert.equal((await delivery).delivery_state, 'submitted');
      else await assert.rejects(delivery, /target became unsafe|user draft/);
      assert.equal(calls.filter(args => args.includes('paste')).length, succeeds ? 1 : 0, label);
      assert.equal(calls.filter(args => args.includes('write') && args.at(-1) === '13').length, succeeds ? 1 : 0, label);
      assert.ok(captures >= 3, label);
    } finally { fs.rmSync(tempRoot, { recursive: true, force: true }); }
  }
});

test('GH-17: redraw recheck cannot cross revocation, replacement or capture failure', async () => {
  for (const reason of ['revoked', 'replaced', 'capture_error']) {
    const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-prepaste-redraw-fence-'));
    const calls = [];
    let captures = 0, authorized = true, replaced = false;
    const metadata = JSON.parse(paneJson);
    metadata[1].process_identity = { family: 'codex', pid: 4242, start_time_ticks: 100, source: 'fixture' };
    const controller = createZellijController({
      env: { ZELLIJ: '1', ZELLIJ_SESSION_NAME: 'prepaste-redraw-fence-' + reason }, tempRoot,
      workspaceGeneration: () => 'fixture-generation',
      execSync: (file, args) => args[0] === '--version' ? 'zellij 0.40' : JSON.stringify(metadata.map(pane =>
        replaced && pane.id === 1 ? { ...pane, process_identity: { ...pane.process_identity, start_time_ticks: 200 } } : pane)),
      exec: async (file, args) => {
        calls.push(args);
        if (!args.includes('dump-screen')) return { stdout: '', stderr: '' };
        captures++;
        if (captures === 2) {
          if (reason === 'revoked') authorized = false;
          if (reason === 'replaced') replaced = true;
          if (reason === 'capture_error') throw new Error('fixture capture failed');
          return { stdout: 'incomplete frame', stderr: '' };
        }
        return { stdout: '› Ask Codex to do anything', stderr: '' };
      }
    });
    try {
      await assert.rejects(() => controller.sendMessage('tab:1/pane:1', ['tab:1/pane:1'], 'isolated authority regression', {
        project_root: '/repo', authorization: () => ({ enabled: authorized, project_root: '/repo', read_only: false })
      }), /authorization was revoked|target changed|target became unsafe/);
      assert.equal(captures, 2, reason);
      assert.equal(calls.some(args => args.includes('paste') || args.includes('write')), false, reason);
    } finally { fs.rmSync(tempRoot, { recursive: true, force: true }); }
  }
});

test('GH-17: authorization revocation during redraw recheck stays fail-closed', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-prepaste-revoke-'));
  let captures = 0;
  let authorizationReads = 0;
  const calls = [];
  const controller = createZellijController({
    env: { ZELLIJ: '1', ZELLIJ_SESSION_NAME: 'prepaste-revoke' }, tempRoot,
    execSync: (file, args) => args[0] === '--version' ? 'zellij 0.40' : paneJson,
    exec: async (file, args) => {
      calls.push(args);
      if (!args.includes('dump-screen')) return { stdout: '', stderr: '' };
      captures += 1;
      const stdout = captures === 2 ? 'incomplete frame' :
        '› Ask Codex to do anything\nGPT low · /repo · ? for shortcuts';
      return { stdout, stderr: '' };
    }
  });
  try {
    await assert.rejects(() => controller.sendMessage(
      'tab:1/pane:1', ['tab:1/pane:1'], 'revoke before paste', {
        authorization: () => {
          authorizationReads += 1;
          return {
            enabled: authorizationReads < 5,
            project_root: '/repo',
            allow_unknown_readiness: false,
            read_only: false
          };
        },
        project_root: '/repo'
      }
    ), /authorization was revoked/);
    assert.ok(authorizationReads >= 5);
    assert.equal(calls.some(args => args.includes('paste') || args.includes('write')), false);
  } finally { fs.rmSync(tempRoot, { recursive: true, force: true }); }
});

test('GH-17: process replacement during redraw recheck blocks terminal effects', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-prepaste-replace-'));
  const stable = paneJson.replace(
    '"process_identity":{"family":"codex","source":"fixture_process"}',
    '"process_identity":{"family":"codex","pid":4242,"start_time_ticks":100,"source":"fixture_process"}'
  );
  const replacement = stable.replace('"start_time_ticks":100', '"start_time_ticks":101');
  let captures = 0;
  let screens = 0;
  const calls = [];
  const controller = createZellijController({
    env: { ZELLIJ: '1', ZELLIJ_SESSION_NAME: 'prepaste-replace' }, tempRoot,
    execSync: (file, args) => {
      if (args[0] === '--version') return 'zellij 0.40';
      captures += 1;
      return captures === 3 ? replacement : stable;
    },
    exec: async (file, args) => {
      calls.push(args);
      if (args.includes('dump-screen')) screens += 1;
      const stdout = args.includes('dump-screen')
        ? (screens === 2 ? 'incomplete frame' :
          '› Ask Codex to do anything\nGPT low · /repo · ? for shortcuts')
        : '';
      return { stdout, stderr: '' };
    }
  });
  try {
    await assert.rejects(() => controller.sendMessage(
      'tab:1/pane:1', ['tab:1/pane:1'], 'do not cross replacement'
    ), /target changed or was replaced|continuity unavailable/);
    assert.equal(calls.some(args => args.includes('paste') || args.includes('write')), false);
  } finally { fs.rmSync(tempRoot, { recursive: true, force: true }); }
});

test('GH-17: redraw inventory errors refuse delivery without terminal effects', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-prepaste-error-'));
  let captures = 0;
  let screens = 0;
  const calls = [];
  const controller = createZellijController({
    env: { ZELLIJ: '1', ZELLIJ_SESSION_NAME: 'prepaste-error' }, tempRoot,
    execSync: (file, args) => {
      if (args[0] === '--version') return 'zellij 0.40';
      captures += 1;
      if (captures >= 3) throw new Error('inventory unavailable');
      return paneJson;
    },
    exec: async (file, args) => {
      calls.push(args);
      if (args.includes('dump-screen')) screens += 1;
      const stdout = args.includes('dump-screen')
        ? (screens === 2 ? 'incomplete frame' :
          '› Ask Codex to do anything\nGPT low · /repo · ? for shortcuts')
        : '';
      return { stdout, stderr: '' };
    }
  });
  try {
    const requestId = '00000000-0000-4000-8000-000000000097';
    await assert.rejects(() => controller.sendMessage(
      'tab:1/pane:1', ['tab:1/pane:1'], 'do not send on capture error', {
        request_id: requestId
      }
    ), /target changed or was replaced|continuity unavailable/);
    assert.equal(calls.some(args => args.includes('paste') || args.includes('write')), false);
    assert.equal(controller.getDeliveryStatus(requestId).transport_state, 'not_attempted');
  } finally { fs.rmSync(tempRoot, { recursive: true, force: true }); }
});

test('zellij: Codex working editor requires explicit steering mode', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-codex-steer-test-'));
  let screen = '• Working (2m 25s • esc to interrupt)\n› Ask Codex to do anything\nGPT low · /tmp · ? for shortcuts';
  const controller = createZellijController({
    env: { ZELLIJ: '1' },
    tempRoot,
    execSync: (file, args) => args[0] === '--version' ? 'zellij 0.40' : paneJson.replace('"title":"Codex"', '"title":"codex"'),
    exec: async (file, args) => {
      if (args.includes('paste')) { screen = `• Working (2m 25s • esc to interrupt)\n› ${args.at(-1)}\nGPT low · /tmp · ? for shortcuts`; return { stdout: '', stderr: '' }; }
      if (args.includes('dump-screen')) return { stdout: screen, stderr: '' };
      return { stdout: '', stderr: '' };
    }
  });
  try {
    await assert.rejects(
      () => controller.sendMessage('tab:1/pane:1', ['tab:1/pane:1'], 'guide the current work'),
      /submission_mode=auto/
    );
    const sent = await controller.sendMessage(
      'tab:1/pane:1',
      ['tab:1/pane:1'],
      'guide the current work',
      { submission_mode: 'steer' }
    );
    assert.strictEqual(sent.submission_mode, 'steer');
    assert.strictEqual(sent.submission_semantics, 'steer');
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('zellij: explicit model prompt action verifies navigation and removes menu', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-model-menu-'));
  const attemptRoot = path.join(tempRoot, 'attempts');
  const calls = [];
  let selected = 1;
  let menuVisible = true;
  const modelMenu = () => menuVisible
    ? `Approaching rate limits\nSwitch to gpt-6-luna for lower credit usage?\n${selected === 1 ? '› ' : '  '}1. Switch to gpt-6-luna Fast and affordable model for easier tasks.\n${selected === 2 ? '› ' : '  '}2. Keep current model\n${selected === 3 ? '› ' : '  '}3. Keep current model (never show again) Hide future rate limit reminders about switching models\n\nenter select · esc back`
    : '› Ask Codex to do anything';
  const controller = createZellijController({
    env: { ZELLIJ: '1', ZELLIJ_SESSION_NAME: 'prompt-test' },
    promptAttemptRoot: attemptRoot,
    execSync: (file, args) => args[0] === '--version' ? 'zellij 0.40' : paneJson.replace('"title":"Codex"', '"title":"Codex","pane_command":"codex"'),
    exec: async (file, args) => {
      calls.push(args);
      if (args.includes('dump-screen')) return { stdout: modelMenu(), stderr: '' };
      if (args.includes('action') && args.includes('write')) {
        if (args.at(-1) === '66') selected += 1;
        else if (args.at(-1) === '65') selected -= 1;
        else if (args.at(-1) === '13') menuVisible = false;
      }
      return { stdout: '', stderr: '' };
    }
  });

  try {
    const result = await controller.resolveCodexModelPrompt(
      'tab:1/pane:1', ['tab:1/pane:1'], '3',
      { confirmVisiblePrompt: true, projectRoot: '/repo' }
    );
    assert.equal(result.state, 'accepted');
    assert.equal(result.selected_option, '3');
    assert.equal(result.menu_removed, true);
    assert.equal(result.task_readiness, 'ready');
    assert.equal(result.model_change_verified, false);
    const writes = calls.filter(args => args.includes('action') && args.includes('write'));
    assert.deepEqual(writes.map(args => args.slice(-3)), [
      ['27', '91', '66'], ['27', '91', '66'], ['--pane-id', 'terminal_1', '13']
    ]);
    await assert.rejects(() => controller.resolveCodexModelPrompt(
      'tab:1/pane:1', ['tab:1/pane:1'], '3',
      { confirmVisiblePrompt: true, projectRoot: '/repo' }
    ));
    assert.equal(writes.length, 3);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('zellij: status polling reports a candidate without sending terminal input', async () => {
  const prompt = `Approaching rate limits\nSwitch to gpt-6-luna for lower credit usage?\n› 1. Switch to gpt-6-luna Fast and affordable model for easier tasks.\n  2. Keep current model\n  3. Keep current model (never show again) Hide future rate limit reminders about switching models\n\nenter select · esc back`;
  const writes = [];
  const controller = createZellijController({
    env: { ZELLIJ: '1', ZELLIJ_SESSION_NAME: 'prompt-status' },
    execSync: (file, args) => args[0] === '--version' ? 'zellij 0.40' : paneJson.replace('"title":"Codex"', '"title":"Codex","pane_command":"codex"'),
    exec: async (file, args) => {
      writes.push(args);
      return { stdout: prompt, stderr: '' };
    }
  });
  const status = await controller.statusForAgent('tab:1/pane:1', ['tab:1/pane:1'], { fresh: true });
  assert.equal(status.status, 'interactive_prompt');
  assert.equal(status.codex_model_prompt.state, 'recognized_candidate');
  assert.equal(writes.length, 1);
  assert.ok(writes[0].includes('dump-screen'));
  assert.ok(!writes[0].includes('--full'));
  assert.ok(!writes.some(args => args.includes('write') || args.includes('paste')));
});

test('zellij: model prompt action refuses absent confirmation, wrong project, and read-only input', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-model-refusal-'));
  let writeCount = 0;
  const controller = createZellijController({
    env: { ZELLIJ: '1', ZELLIJ_SESSION_NAME: 'prompt-refusal' },
    promptAttemptRoot: path.join(tempRoot, 'attempts'),
    execSync: (file, args) => args[0] === '--version' ? 'zellij 0.40' : paneJson.replace('"title":"Codex"', '"title":"Codex","pane_command":"codex"'),
    exec: async (file, args) => {
      if (args.includes('dump-screen')) return { stdout: 'Ordinary command output', stderr: '' };
      if (args.includes('write')) writeCount += 1;
      return { stdout: '', stderr: '' };
    }
  });
  try {
    const options = { projectRoot: '/repo' };
    await assert.rejects(() => controller.resolveCodexModelPrompt(
      'tab:1/pane:1', ['tab:1/pane:1'], '2', options
    ), /explicit human confirmation/);
    await assert.rejects(() => controller.resolveCodexModelPrompt(
      'tab:1/pane:1', ['tab:1/pane:1'], '2',
      { ...options, confirmVisiblePrompt: true }
    ), /no complete active/);
    await assert.rejects(() => controller.resolveCodexModelPrompt(
      'tab:1/pane:1', ['tab:1/pane:1'], '2',
      { ...options, confirmVisiblePrompt: true, isAuthorized: () => false }
    ), /revoked/);
    await assert.rejects(() => controller.resolveCodexModelPrompt(
      'tab:1/pane:1', ['tab:1/pane:1'], '2',
      { ...options, confirmVisiblePrompt: true, expectedOption: '1' }
    ), /selection option changed/);
    assert.equal(writeCount, 0);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('zellij: concurrent model prompt actions serialize to one menu selection', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-model-concurrent-'));
  let selected = 1;
  let visible = true;
  let enterCount = 0;
  const screen = () => visible
    ? `Approaching rate limits\nSwitch to gpt-6-luna for lower credit usage?\n${selected === 1 ? '› ' : '  '}1. Switch to gpt-6-luna Fast and affordable model for easier tasks.\n${selected === 2 ? '› ' : '  '}2. Keep current model\n${selected === 3 ? '› ' : '  '}3. Keep current model (never show again) Hide future rate limit reminders about switching models\n\nenter select · esc back`
    : '› Ask Codex to do anything';
  const controller = createZellijController({
    env: { ZELLIJ: '1', ZELLIJ_SESSION_NAME: 'prompt-concurrent' },
    promptAttemptRoot: path.join(tempRoot, 'attempts'),
    execSync: (file, args) => args[0] === '--version' ? 'zellij 0.40' : paneJson.replace('"title":"Codex"', '"title":"Codex","pane_command":"codex"'),
    exec: async (file, args) => {
      if (args.includes('dump-screen')) return { stdout: screen(), stderr: '' };
      if (args.includes('write')) {
        if (args.at(-1) === '66') selected += 1;
        if (args.at(-1) === '13') { enterCount += 1; visible = false; }
      }
      return { stdout: '', stderr: '' };
    }
  });
  try {
    const request = {
      confirmVisiblePrompt: true,
      projectRoot: '/repo'
    };
    const results = await Promise.allSettled([
      controller.resolveCodexModelPrompt('tab:1/pane:1', ['tab:1/pane:1'], '2', request),
      controller.resolveCodexModelPrompt('tab:1/pane:1', ['tab:1/pane:1'], '2', request)
    ]);
    assert.equal(results.filter(result => result.status === 'fulfilled').length, 1);
    assert.equal(enterCount, 1);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('zellij: uncertain model action is recorded and never replayed after restart', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-model-restart-'));
  const attemptRoot = path.join(tempRoot, 'attempts');
  let writeCalls = 0;
  const screen = `Approaching rate limits\nSwitch to gpt-6-luna for lower credit usage?\n› 1. Switch to gpt-6-luna Fast and affordable model for easier tasks.\n  2. Keep current model\n  3. Keep current model (never show again) Hide future rate limit reminders about switching models\n\nenter select · esc back`;
  const makeController = () => createZellijController({
    env: { ZELLIJ: '1', ZELLIJ_SESSION_NAME: 'prompt-restart' },
    promptAttemptRoot: attemptRoot,
    execSync: (file, args) => args[0] === '--version' ? 'zellij 0.40' : paneJson.replace('"title":"Codex"', '"title":"Codex","pane_command":"codex"'),
    exec: async (file, args) => {
      if (args.includes('dump-screen')) return { stdout: screen, stderr: '' };
      if (args.includes('write')) {
        writeCalls += 1;
        if (args.at(-1) === '66') throw new Error('injected navigation timeout');
      }
      return { stdout: '', stderr: '' };
    }
  });

  try {
    const request = {
      confirmVisiblePrompt: true,
      projectRoot: '/repo'
    };
    const first = makeController();
    await assert.rejects(() => first.resolveCodexModelPrompt(
      'tab:1/pane:1', ['tab:1/pane:1'], '3', request
    ), /will not be retried/);
    assert.equal(writeCalls, 1);

    const restarted = makeController();
    await assert.rejects(() => restarted.resolveCodexModelPrompt(
      'tab:1/pane:1', ['tab:1/pane:1'], '3', request
    ));
    assert.equal(writeCalls, 1);
    const status = await restarted.statusForAgent('tab:1/pane:1', ['tab:1/pane:1'], { fresh: true });
    assert.equal(status.codex_model_prompt_action.state, 'uncertain');
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('zellij: a replaced pane stops model navigation before Enter', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-model-replaced-'));
  let panes = paneJson.replace('"title":"Codex"', '"title":"Codex","pane_command":"codex"');
  let writes = 0;
  const screen = `Approaching rate limits\nSwitch to gpt-6-luna for lower credit usage?\n› 1. Switch to gpt-6-luna Fast and affordable model for easier tasks.\n  2. Keep current model\n  3. Keep current model (never show again) Hide future rate limit reminders about switching models\n\nenter select · esc back`;
  const controller = createZellijController({
    env: { ZELLIJ: '1', ZELLIJ_SESSION_NAME: 'prompt-replaced' },
    promptAttemptRoot: path.join(tempRoot, 'attempts'),
    execSync: (file, args) => args[0] === '--version' ? 'zellij 0.40' : panes,
    exec: async (file, args) => {
      if (args.includes('dump-screen')) return { stdout: screen, stderr: '' };
      if (args.includes('write')) {
        writes += 1;
        panes = panes.replace('"title":"Codex"', '"title":"replacement"');
      }
      return { stdout: '', stderr: '' };
    }
  });
  try {
    await assert.rejects(() => controller.resolveCodexModelPrompt(
      'tab:1/pane:1', ['tab:1/pane:1'], '2',
      { confirmVisiblePrompt: true, projectRoot: '/repo' }
    ), /will not be retried/);
    assert.equal(writes, 1);
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('zellij: per-agent send lock recovers after concurrent success and failure', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-lock-test-'));
  let pasteCount = 0;
  let screen = '› Ask Codex to do anything\nGPT low · /tmp · ? for shortcuts';
  let active = 0;
  let maximum = 0;
  const controller = createZellijController({
    env: { ZELLIJ: '1' },
    tempRoot,
    execSync: (file, args) => args[0] === '--version' ? 'zellij 0.40' : paneJson.replace('"title":"Codex"', '"title":"codex"'),
    exec: async (file, args) => {
      if (args.includes('dump-screen')) return { stdout: screen, stderr: '' };
      if (args.includes('paste')) {
        pasteCount += 1;
        active += 1;
        maximum = Math.max(maximum, active);
        await new Promise(resolve => setTimeout(resolve, 10));
        active -= 1;
        if (pasteCount === 1) throw new Error('simulated paste failure');
        screen = `› ${args.at(-1)}\nGPT low · /tmp · ? for shortcuts`;
      }
      if (args.includes('action') && args.includes('write') && args.at(-1) === '13') screen = '› Ask Codex to do anything\nGPT low · /tmp · ? for shortcuts';
      return { stdout: '', stderr: '' };
    }
  });
  try {
    const agentId = 'tab:1/pane:1';
    const results = await Promise.allSettled([
      controller.sendMessage(agentId, [agentId], 'first'),
      controller.sendMessage(agentId, [agentId], 'second')
    ]);
    assert.strictEqual(results[0].status, 'rejected');
    assert.strictEqual(results[1].status, 'fulfilled');
    assert.strictEqual(maximum, 1);
    const third = await controller.sendMessage(agentId, [agentId], 'third');
    assert.strictEqual(third.delivery_state, 'submitted');
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});
