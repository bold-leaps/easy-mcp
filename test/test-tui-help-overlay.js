'use strict';

// R16 help-overlay regression: Alice's measured defect (branch commit
// 26d5661) — at 24/30 terminal rows the fixed-height overlay pushed the
// 'Keyboard Shortcuts & Help' title out of the terminal buffer, and the
// old key table let non-help keys fall through to the mutating dashboard
// dispatcher. The pure lane verifies the bounded scrollable geometry
// without any server or xterm; the headless lane drives the real TUI
// through @xterm/headless against a counting fake server, so mutation
// silence during help mode is directly observable.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const http = require('node:http');
const net = require('node:net');
const path = require('path');
const { EventEmitter } = require('node:events');
const { PassThrough } = require('node:stream');

let Terminal = null;
try {
  ({ Terminal } = require('@xterm/headless'));
} catch {
  const root = path.join(__dirname, '..', 'node_modules');
  if (fs.existsSync(path.join(root, '@xterm', 'headless'))) ({ Terminal } = require(path.join(root, '@xterm', 'headless')));
}

const { renderTuiView, stripAnsi, startTui, helpViewport, HELP_ENTRY_COUNT } = require('../lib/tui');

function helpRender(rows, cols = 80, scroll = 0) {
  const out = renderTuiView({ status: 'online', version: '2.3.1' }, cols, rows, '', '', true, false, 0, false, 0, null, false, null, 0, 0, scroll);
  return stripAnsi(out).split('\n');
}

test('help overlay pure rendering: bounded geometry preserves title, page line and footer at every supported size', () => {
  const tall = helpRender(60);
  const bodyRows = tall.filter(line => !line.startsWith('╭') && !line.startsWith('╰') && !/Help lines \d+-\d+\//.test(line));
  assert.equal(bodyRows.length, helpViewport(60).contentRows, 'body window occupies exactly the non-chrome rows');
  const tallContent = tall.filter(line => line.trim() && !line.startsWith('╭') && !line.startsWith('╰') && !/Help lines \d+-\d+\//.test(line));
  for (const marker of ['Navigation & Workspace:', 'Security & Controls:', 'Network & Tasks:', 'Issue reporting:', 'General:', 'Set project folder path', 'Toggle Folder Jail', 'Toggle Unknown-readiness fallback', 'Open Zellij agent panel', 'Browser notifications and copied', 'Quit Easy MCP TUI']) {
    assert.ok(tallContent.some(line => line.includes(marker)), `generous height shows every section: ${marker}`);
  }
  assert.equal(tallContent.filter(line => /^ {2}\S/.test(line) || line.includes('·') || line.includes('Use submit') || line.includes('Otherwise') || line.includes('Browser notifications')).length > 0, true);
  for (const rows of [12, 14, 20, 24, 30, 40, 60, 80]) {
    const lines = helpRender(rows);
    assert.ok(lines.length <= rows, `total output ${lines.length} must fit ${rows} rows`);
    assert.match(lines[0], /^╭─.*Shortcuts & Help.*╮$/, `title row is the first line at ${rows} rows`);
    assert.match(lines.at(-1), /^╰─.*╯$/, `bottom border closes the box at ${rows} rows`);
    const page = lines.find(line => /Help lines \d+-\d+\//.test(line));
    assert.ok(page, `page-position line is permanent at ${rows} rows`);
    assert.match(page, new RegExp(`/${HELP_ENTRY_COUNT} ·`), 'page total matches the shipped entry count');
    assert.match(lines.at(-1), /\[\?\]|\[Esc\]/, 'return affordance stays in the footer');
  }
});

test('help overlay pure rendering: windowing reaches every entry and the scroll is clamped', () => {
  const view = helpViewport(24);
  assert.ok(view.maxScroll > 0, 'a 24-row terminal needs and gets scrolling');
  const top = helpRender(24, 80, 0);
  assert.ok(top.some(line => line.includes('Set project folder path')), 'first entry visible at scroll 0');
  assert.ok(!top.some(line => line.includes('Quit Easy MCP TUI')), 'last entry hidden at scroll 0 on a short terminal');
  const bottom = helpRender(24, 80, view.maxScroll);
  assert.ok(bottom.some(line => line.includes('Quit Easy MCP TUI')), 'last entry reachable at max scroll');
  assert.ok(bottom.some(line => line.includes('Browser notifications and copied')), 'penultimate group reachable');
  assert.equal(bottom[0].startsWith('╭─ Keyboard Shortcuts & Help'), true, 'title survives full scroll');
  const overscroll = helpRender(24, 80, 9999);
  assert.deepEqual(overscroll, bottom, 'overscroll clamps to the bottom window');
  const negative = helpRender(24, 80, -5);
  assert.deepEqual(negative, top, 'negative scroll clamps to the top');
  const everyEntrySeen = new Set();
  for (let scroll = 0; scroll <= view.maxScroll; scroll += 1) for (const line of helpRender(24, 80, scroll)) if (line.trim()) everyEntrySeen.add(line.trim());
  const tall = helpRender(80, 80, 0).filter(line => line.trim() && !line.startsWith('╭') && !line.startsWith('╰') && !/Help lines/.test(line));
  for (const entry of tall) assert.ok(everyEntrySeen.has(entry), `entry visible somewhere by scrolling: ${entry.slice(0, 40)}`);
});

test('help overlay pure rendering: minimum supported size and tiny fallback both stay bounded', () => {
  const min = helpRender(12, 45);
  assert.ok(min.length <= 12);
  assert.match(min[0], /^╭─/);
  assert.match(min.at(-1), /^╰─/);
  const tiny = helpRender(8, 80);
  assert.equal(tiny.length, 4, 'below the minimum supported size the dedicated too-small box renders');
  assert.ok(tiny.some(line => line.includes('Min: 45×12')));
});

function getFreePort() {
  return new Promise((resolve, reject) => {
    const listener = net.createServer();
    listener.listen(0, '127.0.0.1', () => { const port = listener.address().port; listener.close(err => (err ? reject(err) : resolve(port))); });
  });
}

function bufferText(term) {
  const lines = [];
  for (let row = 0; row < term.rows; row += 1) {
    const line = term.buffer.active.getLine(row);
    if (line) lines.push(line.translateToString(true));
  }
  return lines.join('\n');
}

test('help overlay headless navigation: title at 24 rows, scroll reachability, mutation silence, and dashboard restore', { skip: !Terminal ? '@xterm/headless not installed' : false, timeout: 30_000 }, async () => {
  const settingsPosts = [];
  const dashboard = {
    project: 'easy-mcp', projectPath: '/tmp/easy-mcp', status: 'online', serverGeneration: 'gen-help',
    mcpUrl: 'http://127.0.0.1:0/mcp', dashboardUrl: 'http://127.0.0.1:0/', readOnly: false, disableShell: true,
    skipJail: false, tunnelMode: 'none', gitCommitEnabled: false, uptime: 1, toolsCount: 1, totalCalls: 0,
    totalErrors: 0, stats: { totalCalls: 0, errors: 0, avgMs: 0 },
    tools: [{ name: 'read_file', enabled: true }], jobs: [], recentCalls: [],
    rememberEnabledAgents: false,
    zellij: { available: false, inventory: { state: 'unavailable' }, panes: [] }
  };
  const server = http.createServer((req, res) => {
    if (req.method === 'POST' && req.url === '/api/settings') {
      let body = '';
      req.on('data', chunk => { body += chunk; });
      req.on('end', () => { settingsPosts.push(body); res.writeHead(200, { 'Content-Type': 'application/json' }); res.end(JSON.stringify({ success: true, revision: 1 })); });
      return;
    }
    if (req.url.startsWith('/api/dashboard')) {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(dashboard));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  const term = new Terminal({ cols: 80, rows: 24, allowProposedApi: true, convertEol: true });
  const stdin = new PassThrough();
  stdin.isTTY = true;
  stdin.setRawMode = () => {};
  const stdout = new EventEmitter();
  stdout.isTTY = true;
  stdout.columns = 80;
  stdout.rows = 24;
  stdout.write = chunk => { term.write(chunk); return true; };
  let tui = null;
  const waitFor = async (label, pred, timeoutMs = 6000) => {
    const started = Date.now();
    for (;;) {
      if (pred()) return;
      if (Date.now() - started > timeoutMs) throw new Error(`timed out: ${label}`);
      await new Promise(resolve => setTimeout(resolve, 50));
    }
  };
  try {
    tui = startTui({ port, adminSecret: 'help-admin', stdin, stdout, pollIntervalMs: 60 });
    await waitFor('dashboard painted', () => bufferText(term).includes('Easy MCP v'));

    // Open help: the Alice-measured failure — title must be ON SCREEN at
    // 24 rows, not scrolled past the top of the buffer.
    stdin.write('?');
    await waitFor('help title visible at 24 rows', () => bufferText(term).includes('Keyboard Shortcuts & Help'));
    const withHelp = bufferText(term);
    assert.ok(withHelp.includes('Set project folder path'), 'first entries visible');
    assert.ok(!withHelp.includes('Quit Easy MCP TUI'), 'tail is windowed away, not the title');

    // Scroll to the end with the real key table; the title must survive.
    for (let i = 0; i < 15; i += 1) stdin.write('j');
    await waitFor('last entry reachable by scrolling', () => bufferText(term).includes('Quit Easy MCP TUI'));
    assert.ok(bufferText(term).includes('Keyboard Shortcuts & Help'), 'title stays while scrolled');
    assert.match(bufferText(term), new RegExp(`Help lines \\d+-${HELP_ENTRY_COUNT}/${HELP_ENTRY_COUNT}`), 'page indicator reaches the true end');

    // Mutation silence: every dashboard mutation key must be inert in help
    // mode (these all mutate through /api/settings on the dashboard).
    stdin.write('r');
    stdin.write('s');
    stdin.write('t');
    stdin.write('g');
    stdin.write('v');
    stdin.write('x');
    stdin.write('!');
    await new Promise(resolve => setTimeout(resolve, 400));
    assert.deepEqual(settingsPosts, [], 'no unrelated key may issue settings mutations while help is open');
    assert.ok(bufferText(term).includes('Keyboard Shortcuts & Help'), 'help stays open on unknown keys');

    // Arrows scroll; Esc closes and restores the dashboard.
    for (let i = 0; i < 30; i += 1) stdin.write('\u001b[A');
    await waitFor('scrolled back to top', () => /Help lines 1-/.test(bufferText(term)));
    stdin.write('\u001b');
    await waitFor('dashboard restored', () => bufferText(term).includes('Easy MCP v') && !bufferText(term).includes('Keyboard Shortcuts & Help'));
    assert.equal(tui.isHelpMode(), false);
    assert.equal(tui.getHelpScroll(), 0, 'scroll resets on close');
  } finally {
    if (tui) tui.stop();
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
    await new Promise(resolve => server.close(resolve));
    term.dispose();
  }
});
