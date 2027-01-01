'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { renderTuiView, TuiClient, startTui } = require('../lib/tui');
const { PassThrough } = require('node:stream');
const { EventEmitter } = require('node:events');

test('agent panel renders the operator status and toggle failure', () => {
  const data = { zellij: { available: true, inventory: { state: 'complete' }, panes: [
    { agentId: 'tab:6/pane:6', label: 'WslJohn', enabled: false }
  ] } };
  const view = renderTuiView(data, 120, 35, 'Agent update failed: HTTP 409 (AGENT_NOT_OBSERVED)', '', false, false, 0, true, 0);
  assert.match(view, /Agent update failed: HTTP 409 \(AGENT_NOT_OBSERVED\)/);
});

test('settings client preserves safe server rejection codes', async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(409, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ success: false, error: 'AGENT_NOT_OBSERVED' }));
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try {
    const client = new TuiClient({ port: server.address().port });
    await assert.rejects(client.setSettings({ enabledAgents: ['tab:6/pane:6'] }),
      error => error.code === 'AGENT_NOT_OBSERVED' && error.message.includes('AGENT_NOT_OBSERVED'));
  } finally {
    await new Promise(resolve => server.close(resolve));
  }
});

test('a toggle not confirmed by the server stays visible in the agent panel', async () => {
  const stdin = new PassThrough();
  stdin.isTTY = true;
  stdin.setRawMode = () => {};
  const stdout = new EventEmitter();
  stdout.columns = 120;
  stdout.rows = 35;
  let frames = '';
  stdout.write = chunk => { frames += chunk; return true; };
  const dashboard = {
    status: 'online', project: '/fixture', serverGeneration: 'generation',
    mcpUrl: 'http://localhost/mcp', dashboardUrl: 'http://localhost',
    readOnly: false, disableShell: true, skipJail: false, gitCommitEnabled: false,
    toolsCount: 0, totalCalls: 0, totalErrors: 0, tools: [], recentCalls: [],
    zellij: { available: true, inventory: { state: 'complete', ageMs: 0 },
      panes: [{ agentId: 'tab:6/pane:6', label: 'WslJohn', enabled: false }] }
  };
  const client = {
    request: async () => ({ data: dashboard }),
    getAgentStatuses: async () => ({ agents: [] }),
    setSettings: async () => ({ success: true, enabledAgents: [] })
  };
  const tui = startTui({ stdin, stdout, client, pollIntervalMs: 30, onExit: () => {} });
  const waitFor = async predicate => {
    const until = Date.now() + 2000;
    while (Date.now() < until) {
      if (predicate()) return;
      await new Promise(resolve => setTimeout(resolve, 10));
    }
    throw new Error('Timed out waiting for TUI');
  };
  try {
    await waitFor(() => tui.getData()?.status === 'online');
    stdin.write('a');
    await waitFor(() => tui.isAgentsMode());
    stdin.write(' ');
    await waitFor(() => tui.getStatusMsg().includes('server did not confirm'));
    await waitFor(() => frames.includes('server did not confirm'));
    assert.equal(tui.getData().zellij.panes[0].enabled, false);
  } finally { tui.stop(); stdin.destroy(); }
});
