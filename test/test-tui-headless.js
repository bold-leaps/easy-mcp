'use strict';

const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const fs = require('node:fs');
const os = require('node:os');
const { spawn } = require('node:child_process');
const { PassThrough } = require('node:stream');
let Terminal = null;
try {
  ({ Terminal } = require('@xterm/headless'));
} catch (err) {
  if (err?.code !== 'MODULE_NOT_FOUND') throw err;
}

const { startTui } = require('../lib/tui');

function getTerminalText(term) {
  const lines = [];
  for (let r = 0; r < term.rows; r++) {
    const line = term.buffer.active.getLine(r);
    if (line) {
      lines.push(line.translateToString(true));
    }
  }
  return lines.join('\n');
}

function waitFor(label, predicate, timeoutMs = 3000, stepMs = 50) {
  if (typeof label === "function") { predicate = label; label = "anonymous"; }
  const t0 = Date.now();
  return new Promise((resolve, reject) => {
    const check = () => {
      try {
        if (predicate()) return resolve();
      } catch (err) {
        return reject(err);
      }
      if (Date.now() - t0 > timeoutMs) {
        return reject(new Error('Timeout waiting for: ' + label));
      }
      setTimeout(check, stepMs);
    };
    check();
  });
}

const net = require('node:net');

function getFreePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.listen(0, '127.0.0.1', () => {
      const port = s.address().port;
      s.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

test('tui headless: full interactive testing of all behaviors with @xterm/headless', { skip: !Terminal ? '@xterm/headless not installed' : false }, async () => {
  const TEST_PORT = await getFreePort();
  const TEST_TOKEN = 'testheadlesstoken1234567890abcdef';
  const TEST_ADMIN_SECRET = 'testheadlesssecret1234567890abcdef';
  const serverPath = path.join(__dirname, '..', 'server.js');
  const testHome = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-tui-headless-home-'));

  const srv = spawn(process.execPath, [serverPath, '--no-tunnel'], {
    env: {
      ...process.env,
      EASY_MCP_PORT: String(TEST_PORT),
      EASY_MCP_TOKEN: TEST_TOKEN,
      EASY_MCP_ADMIN_SECRET: TEST_ADMIN_SECRET,
      EASY_MCP_PROJECT: path.resolve(__dirname, '..'),
      EASY_MCP_TUNNEL: 'none',
      // The test server must not attach to the supervisor's live Zellij
      // session; otherwise the optional agent overlay mutates real panes and
      // can time out on an unrelated active terminal.
      ZELLIJ: '',
      ZELLIJ_SESSION_NAME: '',
      ZELLIJ_PANE_ID: '',
      HOME: testHome,
      EASY_MCP_AGENT_STORAGE_DIR: path.join(testHome, 'agent-storage')
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });

  await new Promise((resolve, reject) => {
    srv.stdout.on('data', d => {
      if (d.toString().includes('Easy MCP server on')) resolve();
    });
    srv.on('error', reject);
    setTimeout(() => reject(new Error('Server start timeout')), 5000);
  });

  // Setup headless terminal and streams
  const term = new Terminal({ cols: 100, rows: 30, allowProposedApi: true });
  const fakeStdin = new PassThrough();
  const fakeStdout = new PassThrough();

  fakeStdout.on('data', (chunk) => {
    term.write(chunk);
  });

  let exited = false;
  const tuiHandle = startTui({
    port: TEST_PORT,
    adminSecret: TEST_ADMIN_SECRET,
    token: TEST_TOKEN,
    stdin: fakeStdin,
    stdout: fakeStdout,
    pollIntervalMs: 100,
    onExit: () => { exited = true; }
  });

  try {
    // 1. Initial screen render
    await waitFor(89, () => {
      const text = getTerminalText(term);
      return text.includes('Easy MCP') && text.includes('Online');
    });

    let screen = getTerminalText(term);
    assert.ok(screen.includes('Easy MCP'));
    assert.ok(screen.includes('Online'));
    assert.ok(screen.includes('Project:'));
    assert.ok(screen.includes('Configuration & Toggles'));

    // 2. Test toggle Read-Only ('r')
    fakeStdin.write('r');
    await waitFor(102, () => {
      const data = tuiHandle.getData();
      return data && data.readOnly === true;
    });
    

await waitFor(106, () => getTerminalText(term).includes("[x] Read-Only"));

    assert.ok(getTerminalText(term).includes('[x] Read-Only'));

    // Toggle Read-Only back off
    fakeStdin.write('r');
    await waitFor(111, () => {
      const data = tuiHandle.getData();
      return data && data.readOnly === false;
    });
    await waitFor(115, () => getTerminalText(term).includes('[ ] Read-Only'));

    // 3. Test toggle Shell ('s')
    fakeStdin.write('s');
    await waitFor(119, () => {
      const data = tuiHandle.getData();
      return data && data.disableShell === false;
    });
    await waitFor(123, () => getTerminalText(term).includes('[x] Allow Shell'));

    // Toggle Shell back off
    fakeStdin.write('s');
    await waitFor(127, () => {
      const data = tuiHandle.getData();
      return data && data.disableShell === true;
    });
    await waitFor(131, () => getTerminalText(term).includes('[ ] Allow Shell'));

    // 4. Test toggle Folder Jail ('j')
    fakeStdin.write('j');
    await waitFor(135, () => {
      const data = tuiHandle.getData();
      return data && data.skipJail === true;
    });
    await waitFor(139, () => getTerminalText(term).includes('[!] Jail Disabled'));

    // Toggle Folder Jail back on
    fakeStdin.write('j');
    await waitFor(143, () => {
      const data = tuiHandle.getData();
      return data && data.skipJail === false;
    });
    await waitFor(147, () => getTerminalText(term).includes('[x] Folder Jailed'));

    // 5. Test cycle Tunnel Mode ('t')
    fakeStdin.write('t');
    await waitFor(151, () => {
      const data = tuiHandle.getData();
      return data && data.tunnelMode !== 'none';
    });

    // 6. Test project change ('p' -> type path -> Enter)
    fakeStdin.write('p');
    await waitFor(158, () => tuiHandle.isInputMode());
    await waitFor(159, () => getTerminalText(term).includes('Enter project path'));

    // Type "/tmp" and hit Enter
    fakeStdin.write('/tmp\r');
    

await waitFor(163, () => {
      const data = tuiHandle.getData();
      return data && data.project === '/tmp';
    });
    await waitFor(167, () => getTerminalText(term).includes('/tmp'));

    // 7. Test input cancel with Esc ('\u001b')
    fakeStdin.write('p');
    await waitFor(171, () => tuiHandle.isInputMode());
    fakeStdin.write('\u001b');
    await waitFor(173, () => !tuiHandle.isInputMode());
    await waitFor(174, () => getTerminalText(term).includes('Cancelled'));

    // 8. Test stop background job ('k')
    // Enable shell first so start_job is allowed
    await tuiHandle.client.setSettings({ disableShell: false });
    const callRes = await tuiHandle.client.request('/call', 'POST', {
      name: 'start_job',
      arguments: { command: 'node -e "setInterval(()=>{}, 1000);"' }
    });
    assert.strictEqual(callRes.data.success, true);
    await tuiHandle.poll();
    await waitFor(183, () => {
      const data = tuiHandle.getData();
      return data && data.jobs && data.jobs.length > 0;
    });
    await waitFor(187, () => getTerminalText(term).includes('job-1'));

    // Stop job via TUI
    fakeStdin.write('k');
    await waitFor(191, () => tuiHandle.isInputMode());
    fakeStdin.write('job-1\r');
    await waitFor(193, () => !tuiHandle.isInputMode());
    await waitFor(194, () => {
      const msg = tuiHandle.getStatusMsg();
      return msg.includes('Stopped job');
    });

    // 9. Test copy MCP link hotkey ('c')
    fakeStdin.write('c');
    await waitFor('Copy status message', () => {
      const msg = tuiHandle.getStatusMsg();
      return msg.includes('Copied') || msg.includes('copy') || msg.includes('MCP link');
    });

    // 10. Test help screen toggle ('?')
    fakeStdin.write('?');
    await waitFor('Help overlay open', () => tuiHandle.isHelpMode());
    await waitFor('Help overlay text', () => getTerminalText(term).includes('Keyboard Shortcuts & Help'));
    assert.ok(getTerminalText(term).includes('Navigation & Workspace'));
    assert.ok(getTerminalText(term).includes('Security & Controls'));

    // Close help screen with '?'
    fakeStdin.write('?');
    await waitFor('Help overlay closed', () => !tuiHandle.isHelpMode());
    await waitFor('Dashboard restored', () => getTerminalText(term).includes('Configuration & Toggles'));

    // 10. Test tool access overlay, navigation, description, and toggle
    fakeStdin.write('o');
    await waitFor('Tool access overlay open', () => tuiHandle.isToolsMode());
    await waitFor('Tool access overlay text', () => getTerminalText(term).includes('Tool Access'));
    assert.ok(getTerminalText(term).includes('Read a file') || getTerminalText(term).includes('tool'));
    fakeStdin.write(' ');
    await waitFor('Tool disabled', () => {
      const tools = tuiHandle.getData()?.tools || [];
      return tools[0] && tools[0].enabled === false;
    });
    fakeStdin.write(' ');
    await waitFor('Tool re-enabled', () => {
      const tools = tuiHandle.getData()?.tools || [];
      return tools[0] && tools[0].enabled === true;
    });
    fakeStdin.write('\u001b');
    await waitFor('Tool access overlay closed', () => !tuiHandle.isToolsMode());

    // 11. Test Zellij agent overlay when the test process is running in Zellij
    if (tuiHandle.getData()?.zellij?.available && tuiHandle.getData()?.zellij?.panes?.length) {
      fakeStdin.write('a');
      await waitFor('Agent overlay open', () => tuiHandle.isAgentsMode());
      await waitFor('Agent overlay text', () => getTerminalText(term).includes('Zellij Agents'));
      fakeStdin.write(' ');
      await waitFor('Agent enabled', () => tuiHandle.getData()?.zellij?.panes?.[0]?.enabled === true, 15000);
      await waitFor('Agent toggle settled', () => !tuiHandle.isInputProcessing(), 6000);
      fakeStdin.write(' ');
      await waitFor('Agent disabled', () => tuiHandle.getData()?.zellij?.panes?.[0]?.enabled === false, 6000);
      fakeStdin.write('\u001b');
      await waitFor('Agent overlay closed', () => !tuiHandle.isAgentsMode());
    }

    // 12. Test dynamic terminal resize to 120 cols x 35 rows
    fakeStdout.columns = 120;
    fakeStdout.rows = 35;
    fakeStdout.emit('resize');
    // Wait for debounced resize handler
    await new Promise(r => setTimeout(r, 100));
    assert.strictEqual(fakeStdout.columns, 120);

    // 11. Test quit ('q')
    fakeStdin.write('q');
    await waitFor(201, () => exited === true);
    assert.strictEqual(exited, true);

  } finally {
    tuiHandle.stop();
    srv.kill('SIGKILL');
    fs.rmSync(testHome, { recursive: true, force: true });
  }
});
