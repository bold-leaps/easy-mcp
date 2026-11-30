'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const { createZellijController, parsePanes, stripAnsi, statusResult } = require('../lib/zellij');
const { createTools, toolList } = require('../lib/tools');

const paneJson = JSON.stringify([
  { id: 0, tab_id: 0, tab_name: 'Work', title: 'shell', pane_command: 'bash', pane_cwd: '/tmp', is_focused: false, is_plugin: false, is_exited: false, exited: false, is_suppressed: false, is_selectable: true },
  { id: 1, tab_id: 1, tab_name: 'Work', title: 'Codex', pane_command: 'bash', pane_cwd: '/repo', is_focused: true, is_plugin: false, exited: false, is_suppressed: false, is_selectable: true },
  { id: 2, tab_id: 2, tab_name: 'Plugin', title: 'plugin', is_plugin: true, exited: false, is_suppressed: false, is_selectable: true }
]);

test('zellij: parses terminal panes and disambiguates duplicate tab names', () => {
  const panes = parsePanes(paneJson);
  assert.strictEqual(panes.length, 2);
  assert.strictEqual(panes[0].agentId, 'tab:0/pane:0');
  assert.strictEqual(panes[1].agentId, 'tab:1/pane:1');
  assert.strictEqual(panes[0].tabName, 'Work');
  assert.strictEqual(panes[1].tabName, 'Work');
  assert.strictEqual(stripAnsi('\u001b[31mred\u001b[0m'), 'red');
});

test('zellij: sends file-backed instructions and reads scrollback', async () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-zellij-test-'));
  const calls = [];
  const controller = createZellijController({
    env: { ZELLIJ: '0', ZELLIJ_SESSION_NAME: 'test' },
    tempRoot,
    execSync: (file, args) => {
      calls.push([file, ...args]);
      return args[0] === '--version' ? 'zellij 0.40' : paneJson;
    },
    exec: async (file, args) => {
      calls.push([file, ...args]);
      if (args.includes('dump-screen')) return { stdout: '\u001b[32mold\u001b[0m\nlatest\n', stderr: '' };
      return { stdout: '', stderr: '' };
    }
  });

  try {
    assert.strictEqual(controller.available, true);
    const panes = controller.snapshot([]).panes;
    assert.strictEqual(panes.length, 2);
    const agentId = panes[1].agentId;
    const sent = await controller.sendMessage(agentId, [agentId], 'inspect the failing test');
    assert.ok(fs.existsSync(sent.path));
    assert.strictEqual(fs.readFileSync(sent.path, 'utf8'), 'inspect the failing test');
    assert.ok(calls.some(call => call.includes('paste') && call.some(value => String(value).includes('read instructions from'))));
    assert.ok(calls.some(call => call.includes('write') && call.includes('13')));
    const read = await controller.readTerminal(agentId, [agentId], 1);
    assert.strictEqual(read.lines, 'latest');
  } finally {
    fs.rmSync(tempRoot, { recursive: true, force: true });
  }
});

test('zellij: agent MCP tools are conditional and target enabled agents', async () => {
  const state = { projectRoot: '/tmp', skipJail: false, readOnly: false, disableShell: true, disabledTools: [], enabledAgents: [] };
  const fakeZellij = {
    available: true,
    snapshot: enabled => ({ available: true, panes: [{ agentId: 'tab:1/pane:1', label: 'Codex', title: 'Codex', enabled: enabled.includes('tab:1/pane:1') }] }),
    statusSnapshot: async (enabled, agentId) => ({ available: true, agents: [{ agent_id: agentId || enabled[0], status: 'waiting_for_input', accepts_input: true, confidence: 0.9, signals: ['mock_prompt'] }] }),
    sendMessage: async () => ({ pane: 'Codex', bytes: 2, path: '/tmp/instruction.txt' }),
    readTerminal: async () => ({ pane: 'Codex', lines: 'ok' })
  };
  const tools = createTools(state, () => {}, fakeZellij);
  const listed = toolList(tools, false, state);
  const names = listed.map(tool => tool.name);
  assert.ok(names.includes('list_agents'));
  assert.ok(names.includes('agent_status'));
  assert.ok(names.includes('send_agent_message'));
  assert.ok(names.includes('read_agent_terminal'));
  const listTool = listed.find(tool => tool.name === 'list_agents');
  const statusTool = listed.find(tool => tool.name === 'agent_status');
  const sendTool = listed.find(tool => tool.name === 'send_agent_message');
  const readTool = listed.find(tool => tool.name === 'read_agent_terminal');
  const statusToolImpl = tools.find(tool => tool.name === 'agent_status');
  const readFileTool = listed.find(tool => tool.name === 'read_file');
  const commandTool = listed.find(tool => tool.name === 'execute_command');
  assert.match(readFileTool.description, /Easy MCP/);
  assert.match(readFileTool.description, /folder jail/);
  assert.match(commandTool.description, /Shell execution is disabled by default/);
  assert.match(listTool.description, /Zellij terminal panes/);
  assert.match(listTool.description, /No panes are enabled by default/);
  assert.match(sendTool.description, /temporary file/);
  assert.match(sendTool.description, /does not wait/);
  assert.match(readTool.description, /full retained scrollback/);
  assert.match(statusTool.description, /confidence/);
  assert.match(statusTool.description, /accepts_input/);
  assert.strictEqual(sendTool.inputSchema.properties.agent_id.type, 'string');
  assert.strictEqual(readTool.inputSchema.properties.lines.maximum, 1000);
  state.enabledAgents = ['tab:1/pane:1'];
  const statusOutput = JSON.parse(await statusToolImpl.run({ agent_id: 'tab:1/pane:1' }));
  assert.strictEqual(statusOutput.agents[0].status, 'waiting_for_input');
  assert.strictEqual(statusOutput.agents[0].accepts_input, true);
});

test('zellij: status classifier separates prompt, work, compaction, and uncertainty', () => {
  const pane = { command: 'codex', title: 'codex', tabName: 'Codex', exited: false, held: false };
  const prompt = statusResult(pane, '› Ask Codex to do anything', null, 1000);
  assert.strictEqual(prompt.status, 'waiting_for_input');
  assert.strictEqual(prompt.accepts_input, true);
  assert.ok(prompt.signals.includes('codex_prompt_marker'));
  const promptAfterHistory = statusResult(pane, 'Working... old output\n› Ask Codex to do anything', null, 1000);
  assert.strictEqual(promptAfterHistory.status, 'waiting_for_input');

  const work = statusResult(pane, 'Working...\nEsc to interrupt', {
    fingerprint: 'old',
    changedAt: 1000,
    observedAt: 1000
  }, 1500);
  assert.strictEqual(work.status, 'working');
  assert.strictEqual(work.accepts_input, true);
  assert.strictEqual(work.input_mode, 'interruptible');

  const compacting = statusResult(pane, 'Compacting context…', work, 2000);
  assert.strictEqual(compacting.status, 'compacting_context');
  assert.strictEqual(compacting.accepts_input, false);

  const unknown = statusResult({ ...pane, command: 'bash', title: 'shell' }, 'a quiet shell', null, 1000);
  assert.strictEqual(unknown.status, 'unknown');
  assert.strictEqual(unknown.accepts_input, null);

  const stable = statusResult(pane, 'stable output', null, 1000);
  const idle = statusResult(pane, 'stable output', stable, 5000);
  assert.strictEqual(idle.status, 'idle');

  const exited = statusResult({ ...pane, exited: true }, '', null, 1000);
  assert.strictEqual(exited.status, 'exited');
  assert.strictEqual(exited.accepts_input, false);

  assert.strictEqual(statusResult({ ...pane, command: 'claude', title: 'claude', tabName: 'Claude' }, '❯', null, 1000).detector, 'claude');
  assert.strictEqual(statusResult({ ...pane, command: 'pi', title: 'pi', tabName: 'Pi' }, '>', null, 1000).detector, 'pi');
  assert.strictEqual(statusResult({ ...pane, command: 'pig', title: 'pig', tabName: 'Pig' }, 'Working', null, 1000).detector, 'pig');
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
