'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');

// Respect NO_COLOR standard (https://no-color.org) and dumb terminals
const noColor = Boolean(process.env.NO_COLOR) || process.env.TERM === 'dumb';

// ANSI escape codes
const ESC = '\x1b[';
const RESET = noColor ? '' : `${ESC}0m`;
const BOLD = noColor ? '' : `${ESC}1m`;
const DIM = noColor ? '' : `${ESC}2m`;
const RED = noColor ? '' : `${ESC}31m`;
const GREEN = noColor ? '' : `${ESC}32m`;
const YELLOW = noColor ? '' : `${ESC}33m`;
const BLUE = noColor ? '' : `${ESC}34m`;
const MAGENTA = noColor ? '' : `${ESC}35m`;
const CYAN = noColor ? '' : `${ESC}36m`;
const WHITE = noColor ? '' : `${ESC}37m`;
const GRAY = noColor ? '' : `${ESC}90m`;

function stripAnsi(str) {
  return String(str || '').replace(/\x1b\[[0-9;]*m/g, '');
}

// Display-width measurement respecting Unicode CJK, emojis, combining marks
function charWidth(codePoint) {
  if (codePoint === 0) return 0;
  // Control characters
  if (codePoint < 32 || (codePoint >= 0x7f && codePoint < 0xa0)) return 0;
  // Zero-width combining marks & joiners
  if ((codePoint >= 0x0300 && codePoint <= 0x036f) ||
      (codePoint >= 0x200b && codePoint <= 0x200f) ||
      (codePoint >= 0x202a && codePoint <= 0x202e) ||
      (codePoint >= 0x2060 && codePoint <= 0x206f) ||
      (codePoint >= 0xfe00 && codePoint <= 0xfe0f)) return 0;
  // Wide characters (East Asian Wide / Fullwidth)
  if ((codePoint >= 0x1100 && codePoint <= 0x115f) ||
      (codePoint >= 0x2e80 && codePoint <= 0x9fff) ||
      (codePoint >= 0xac00 && codePoint <= 0xd7a3) ||
      (codePoint >= 0xf900 && codePoint <= 0xfaff) ||
      (codePoint >= 0xfe10 && codePoint <= 0xfe19) ||
      (codePoint >= 0xfe30 && codePoint <= 0xfe6f) ||
      (codePoint >= 0xff00 && codePoint <= 0xff60) ||
      (codePoint >= 0xffe0 && codePoint <= 0xffe6) ||
      (codePoint >= 0x1f300 && codePoint <= 0x1f64f) ||
      (codePoint >= 0x1f900 && codePoint <= 0x1f9ff)) {
    return 2;
  }
  return 1;
}

function stringWidth(str) {
  const clean = stripAnsi(str);
  let w = 0;
  for (const ch of clean) {
    w += charWidth(ch.codePointAt(0));
  }
  return w;
}

// Copy text to terminal/system clipboard using OSC 52 + OS tools
function copyToClipboard(text, stdout = process.stdout) {
  if (!text) return false;
  try {
    const b64 = Buffer.from(text).toString('base64');
    stdout.write(`\x1b]52;c;${b64}\x07`);
  } catch {}

  try {
    const { spawnSync } = require('child_process');
    if (process.platform === 'linux') {
      if (process.env.WAYLAND_DISPLAY) {
        spawnSync('wl-copy', [], { input: text, timeout: 500 });
      } else {
        spawnSync('xclip', ['-selection', 'clipboard'], { input: text, timeout: 500 });
      }
    } else if (process.platform === 'darwin') {
      const { spawnSync } = require('child_process');
      spawnSync('pbcopy', [], { input: text, timeout: 500 });
    }
  } catch {}
  return true;
}

function formatUptime(sec) {
  const s = Math.floor(sec || 0);
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const secs = s % 60;
  return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

// Pure rendering function ensuring EVERY line has the EXACT same character count boxW and fills terminal height
function renderTuiView(data, width = 80, height = 24, statusMsg = '', inputPrompt = '', showHelp = false) {
  // Handle minimum terminal size gracefully
  if (width < 45 || height < 12) {
    const minW = Math.max(30, Math.min(width - 2, 50));
    const pad = Math.max(0, minW - 4 - 26);
    return [
      `╭${'─'.repeat(minW - 2)}╮`,
      `│ Terminal window too small ${' '.repeat(pad)}│`,
      `│ Min: 45×12  Current: ${width}×${height}${' '.repeat(Math.max(0, minW - 4 - `Min: 45×12  Current: ${width}×${height}`.length))}│`,
      `╰${'─'.repeat(minW - 2)}╯`
    ].join('\n');
  }

  // Use (width - 2) so box expands to full terminal width while keeping a 1-cell margin to prevent autowrapping
  const boxW = Math.max(45, (width || 80) - 2);
  const targetH = Math.max(20, (height || 24) - 1);
  const innerW = boxW - 4; // inside "│ " and " │"

  function row(content) {
    const stripped = stripAnsi(content);
    let out = content;
    const curW = stringWidth(content);
    if (curW > innerW) {
      let accum = 0;
      let cutIdx = 0;
      for (const ch of stripped) {
        const cw = charWidth(ch.codePointAt(0));
        if (accum + cw > innerW - 1) break;
        accum += cw;
        cutIdx += ch.length;
      }
      out = stripped.slice(0, cutIdx) + '…';
    }
    const pad = Math.max(0, innerW - stringWidth(out));
    return `│ ${out}${' '.repeat(pad)} │`;
  }

  function sep(secTitle = '') {
    if (!secTitle) {
      return `├${'─'.repeat(boxW - 2)}┤`;
    }
    const strippedTitle = stripAnsi(secTitle);
    let title = secTitle;
    if (stringWidth(strippedTitle) > boxW - 6) {
      title = strippedTitle.slice(0, Math.max(0, boxW - 7)) + '…';
    }
    const titlePart = `─ ${title} `;
    const dashes = Math.max(0, boxW - 2 - stringWidth(titlePart));
    return `├${titlePart}${'─'.repeat(dashes)}┤`;
  }

  function wrapField(label, value) {
    const strippedLabel = stripAnsi(label);
    const labelW = stringWidth(strippedLabel);
    const val = String(value || '');
    const firstAvail = innerW - labelW;

    if (stringWidth(val) <= firstAvail) {
      return [row(`${label}${val}`)];
    }

    const fieldLines = [];
    const indent = ' '.repeat(labelW);

    let curW = 0;
    let cutIdx = 0;
    for (const ch of val) {
      const cw = charWidth(ch.codePointAt(0));
      if (curW + cw > firstAvail) break;
      curW += cw;
      cutIdx += ch.length;
    }
    fieldLines.push(row(`${label}${val.slice(0, cutIdx)}`));

    let rest = val.slice(cutIdx);
    const contAvail = innerW - labelW;
    while (rest.length > 0) {
      let partW = 0;
      let partCut = 0;
      for (const ch of rest) {
        const cw = charWidth(ch.codePointAt(0));
        if (partW + cw > contAvail) break;
        partW += cw;
        partCut += ch.length;
      }
      fieldLines.push(row(`${indent}${rest.slice(0, partCut)}`));
      rest = rest.slice(partCut);
    }
    return fieldLines;
  }

  const lines = [];

  // 1. HELP OVERLAY VIEW
  if (showHelp) {
    const helpTargetH = Math.max(20, (height || 24) - 1);
    let helpTitle = ' Keyboard Shortcuts & Help ';
    if (stringWidth(helpTitle) > boxW - 6) {
      helpTitle = ' Help ';
    }
    const topDashes = Math.max(0, boxW - 3 - stringWidth(helpTitle));
    lines.push(`╭─${BOLD}${CYAN}${helpTitle}${RESET}${'─'.repeat(topDashes)}╮`);

    lines.push(row(''));
    lines.push(row(`${BOLD}Navigation & Workspace:${RESET}`));
    lines.push(row(`  ${CYAN}p${RESET}        Set project folder path (or type 1-N for recents)`));
    lines.push(row(`  ${CYAN}c${RESET}        Copy public MCP Link to clipboard (OSC 52 + system)`));
    lines.push(row(`  ${CYAN}b${RESET}        Open native OS folder picker dialog`));
    lines.push(row(''));
    lines.push(row(`${BOLD}Security & Controls:${RESET}`));
    lines.push(row(`  ${CYAN}r${RESET}        Toggle Read-Only mode (blocks file modifications)`));
    lines.push(row(`  ${CYAN}s${RESET}        Toggle Shell execution (allow or block scripts)`));
    lines.push(row(`  ${CYAN}j${RESET}        Toggle Folder Jail boundary restriction`));
    lines.push(row(''));
    lines.push(row(`${BOLD}Network & Tasks:${RESET}`));
    lines.push(row(`  ${CYAN}t${RESET}        Cycle tunnel mode: cloudflare → funnel → none`));
    lines.push(row(`  ${CYAN}k${RESET}        Stop an active background job by ID`));
    lines.push(row(''));
    lines.push(row(`${BOLD}General:${RESET}`));
    lines.push(row(`  ${CYAN}?${RESET}        Toggle this help screen`));
    lines.push(row(`  ${CYAN}q${RESET}        Quit Easy MCP TUI (Ctrl+C also exits)`));
    lines.push(row(''));

    // Pad empty rows to fill height
    while (lines.length < helpTargetH - 1) {
      lines.push(row(''));
    }

    let returnHint = ' Press [?] or [Esc] to return to dashboard ';
    if (stringWidth(returnHint) > boxW - 6) {
      returnHint = ' [?] or [Esc] to return ';
    }
    const bottomDashes = Math.max(0, boxW - 3 - stringWidth(returnHint));
    lines.push(`╰─${BOLD}${returnHint}${RESET}${'─'.repeat(bottomDashes)}╯`);
    return lines.join('\n');
  }

  // 2. MAIN DASHBOARD VIEW
  // Top header: ╭ Easy MCP v... ────...──── [● Online] ╮
  let title = ` Easy MCP v${data?.version || '2.3.1'} `;
  const isOnline = data?.status === 'online';
  const statusBadge = isOnline ? ` [${GREEN}● Online${RESET}] ` : ` [${RED}○ Offline${RESET}] `;
  if (stringWidth(title) + stringWidth(statusBadge) > boxW - 4) {
    title = ' Easy MCP ';
  }
  const topDashes = Math.max(2, boxW - 2 - stringWidth(title) - stringWidth(statusBadge));
  lines.push(`╭${BOLD}${CYAN}${title}${RESET}${'─'.repeat(topDashes)}${statusBadge}╮`);

  // Workspace & Endpoints section (with HTML-like padding: 1 empty row above & below)
  lines.push(row(''));
  for (const l of wrapField(`${BOLD}Project:${RESET}   `, data?.project || '(none)')) {
    lines.push(l);
  }
  const mcpLink = data?.mcpUrl || (isOnline ? '(generating tunnel...)' : '(offline)');
  for (const l of wrapField(`${BOLD}MCP Link:${RESET}  `, mcpLink)) {
    lines.push(l);
  }
  const dashUrl = data?.dashboardUrl || '(offline)';
  for (const l of wrapField(`${BOLD}Dashboard:${RESET} `, dashUrl)) {
    lines.push(l);
  }
  lines.push(row(''));

  // Configuration & Toggles (with padding above and below)
  lines.push(sep(`${BOLD}Configuration & Toggles${RESET}`));
  lines.push(row(''));
  const readOnlyBadge = data?.readOnly ? `${YELLOW}[x] Read-Only (r)${RESET}` : `${GRAY}[ ] Read-Only (r)${RESET}`;
  const shellBadge = !data?.disableShell ? `${GREEN}[x] Shell Allowed (s)${RESET}` : `${GRAY}[ ] Shell Blocked (s)${RESET}`;
  const jailBadge = data?.skipJail ? `${RED}[!] Jail Disabled (j)${RESET}` : `${GREEN}[x] Folder Jailed (j)${RESET}`;
  lines.push(row(`  ${readOnlyBadge}    ${shellBadge}    ${jailBadge}`));

  const tunnelMode = data?.tunnelMode || 'none';
  const tunnelModes = ['cloudflare', 'funnel', 'none'].map(m => {
    return m === tunnelMode ? `${BOLD}${CYAN}[${m}]${RESET}` : `${GRAY}${m}${RESET}`;
  }).join('  ');
  lines.push(row(`  ${BOLD}Tunnel Mode (t):${RESET} ${tunnelModes}${data?.tunnelError ? `  ${RED}(Error: ${data.tunnelError})${RESET}` : ''}`));
  lines.push(row(''));

  // Metrics Bar / Stat Cards (with padding above and below)
  lines.push(sep(`${BOLD}Status & Metrics${RESET}`));
  lines.push(row(''));
  const errText = data?.totalErrors ? `${RED}${data.totalErrors}${RESET}` : '0';
  lines.push(row(`  Total Calls: ${BOLD}${data?.totalCalls || 0}${RESET}   Errors: ${errText}   Uptime: ${formatUptime(data?.uptimeSec)}   SSE: ${data?.sseSessions || 0}   Tools: ${data?.toolsCount || 0}`));
  lines.push(row(''));

  // Calculate dynamic rows for jobs & recent calls based on terminal height
  const fixedHeaderRows = lines.length;
  const footerRows = 1 + (inputPrompt || statusMsg ? 3 : 0); // prompt/notice (sep + row + padding) + bottom border
  const availableRows = Math.max(3, targetH - fixedHeaderRows - footerRows);

  // Active Background Jobs (if any) (with padding above and below)
  const jobs = Array.isArray(data?.jobs) ? data.jobs : [];
  let jobsToShow = 0;
  if (jobs.length > 0) {
    jobsToShow = Math.min(jobs.length, Math.max(1, Math.floor(availableRows * 0.35)));
    lines.push(sep(`${BOLD}Active Background Jobs (${jobs.length})${RESET}`));
    lines.push(row(''));
    for (const job of jobs.slice(0, jobsToShow)) {
      const statusColor = job.status === 'running' ? GREEN : GRAY;
      lines.push(row(`  ${BOLD}${job.id}${RESET}: ${statusColor}${job.status}${RESET} — ${job.command}`));
    }
    lines.push(row(''));
  }

  // Recent Activity Feed (with padding above and below)
  const recentCalls = Array.isArray(data?.recentCalls) ? data.recentCalls : [];
  const activityBudget = Math.max(1, availableRows - (jobsToShow > 0 ? jobsToShow + 2 : 0) - 2);
  const callsToShow = recentCalls.slice(0, Math.min(recentCalls.length, activityBudget));
  
  lines.push(sep(`${BOLD}Recent Activity${RESET}`));
  lines.push(row(''));
  if (recentCalls.length === 0) {
    lines.push(row(`  ${GRAY}(no tool calls yet — AI has not invoked any tools)${RESET}`));
  } else {
    for (const c of callsToShow) {
      const time = c.ts ? new Date(c.ts).toLocaleTimeString() : '';
      const okBadge = c.ok ? `${GREEN}✓ OK${RESET}` : `${RED}✗ ERR${RESET}`;
      lines.push(row(`  ${GRAY}${time}${RESET}  ${BOLD}${c.tool}${RESET} ${okBadge}  ${GRAY}(${c.ms}ms)${RESET}`));
    }
  }
  lines.push(row(''));

  // Input prompt or status message notice (with padding above and below)
  if (inputPrompt) {
    lines.push(sep(`${BOLD}${YELLOW}Input Prompt${RESET}`));
    lines.push(row(''));
    lines.push(row(`  ${YELLOW}${inputPrompt}${RESET}`));
    lines.push(row(''));
  } else if (statusMsg) {
    lines.push(sep(`${BOLD}${CYAN}Notice${RESET}`));
    lines.push(row(''));
    lines.push(row(`  ${statusMsg}`));
    lines.push(row(''));
  }

  // Vertically stretch to fill terminal panel height
  while (lines.length < targetH - 1) {
    lines.push(row(''));
  }

  // Bottom border with quick actions
  let hotkeys = ' [r]eadOnly [s]hell [j]ail [t]unnel [p]roject [c]opy [b]rowse [?]help [q]uit ';
  if (stringWidth(hotkeys) > boxW - 4) {
    hotkeys = ' [r] [s] [j] [t] [p] [c] [b] [?] [q]uit ';
  }
  const bottomDashes = Math.max(0, boxW - 2 - stringWidth(hotkeys));
  lines.push(`╰${BOLD}${hotkeys}${RESET}${'─'.repeat(bottomDashes)}╯`);

  return lines.join('\n');
}

class TuiClient {
  constructor({ port = 9494, adminSecret = '', token = '' } = {}) {
    this.port = port;
    this.adminSecret = adminSecret;
    this.token = token;
  }

  request(pathname, method = 'GET', body = null) {
    return new Promise((resolve, reject) => {
      const payload = body ? JSON.stringify(body) : null;
      const headers = {
        'Host': `127.0.0.1:${this.port}`,
        'X-Easy-Mcp-Admin': this.adminSecret
      };
      if (this.token) {
        headers['Authorization'] = `Bearer ${this.token}`;
      }
      if (payload) {
        headers['Content-Type'] = 'application/json';
        headers['Content-Length'] = Buffer.byteLength(payload);
      }

      const req = http.request({
        hostname: '127.0.0.1',
        port: this.port,
        path: pathname,
        method,
        headers,
        timeout: 4000
      }, (res) => {
        let raw = '';
        res.on('data', chunk => { raw += chunk; });
        res.on('end', () => {
          try {
            const data = JSON.parse(raw);
            resolve({ status: res.statusCode, data });
          } catch {
            resolve({ status: res.statusCode, data: raw });
          }
        });
      });

      req.on('timeout', () => {
        req.destroy();
        reject(new Error('Request timed out'));
      });

      req.on('error', (err) => {
        reject(err);
      });

      if (payload) {
        req.write(payload);
      }
      req.end();
    });
  }

  getDashboard() {
    return this.request('/api/dashboard').then(r => r.data);
  }

  setSettings(settings) {
    return this.request('/api/settings', 'POST', settings).then(r => r.data);
  }

  setTunnel(mode) {
    return this.request('/api/set-tunnel', 'POST', { mode }).then(r => r.data);
  }

  setProject(projectPath) {
    return this.request('/api/set-project', 'POST', { path: projectPath }).then(r => r.data);
  }

  pickFolder() {
    return this.request('/api/pick-folder', 'POST', {}).then(r => r.data);
  }

  stopJob(id) {
    return this.request('/api/stop-job', 'POST', { id }).then(r => r.data);
  }
}

function startTui({
  port = 9494,
  adminSecret = '',
  token = '',
  stdin = process.stdin,
  stdout = process.stdout,
  pollIntervalMs = 1500,
  onExit = null
} = {}) {
  const easyMcpHome = path.join(os.homedir(), '.easy-mcp');
  
  // Try reading from ~/.easy-mcp/server.json first for actual running port and credentials
  const serverMetaFile = path.join(easyMcpHome, 'server.json');
  try {
    const meta = JSON.parse(fs.readFileSync(serverMetaFile, 'utf8'));
    if (meta.port && (!port || port === 9494)) port = meta.port;
    if (meta.adminSecret && !adminSecret) adminSecret = meta.adminSecret;
    if (meta.token && !token) token = meta.token;
  } catch {}

  if (!adminSecret) {
    try {
      adminSecret = fs.readFileSync(path.join(easyMcpHome, 'admin-secret'), 'utf8').trim();
    } catch {}
  }
  if (!token) {
    try {
      token = fs.readFileSync(path.join(easyMcpHome, 'token'), 'utf8').trim();
    } catch {}
  }

  const client = new TuiClient({ port, adminSecret, token });
  let currentData = null;
  let statusMsg = '';
  let statusTimer = null;
  let isInputMode = false;
  let showHelp = false;
  let inputPromptText = '';
  let inputBuffer = '';
  let inputCallback = null;

  function setStatus(msg, timeout = 3000) {
    statusMsg = msg;
    clearTimeout(statusTimer);
    if (timeout > 0) {
      statusTimer = setTimeout(() => {
        statusMsg = '';
        render();
      }, timeout);
    }
  }

  function render() {
    const width = stdout.columns || process.stdout.columns || 80;
    const height = stdout.rows || process.stdout.rows || 24;
    const promptDisplay = isInputMode ? `${inputPromptText}: ${inputBuffer}_` : '';
    const view = renderTuiView(currentData, width, height, statusMsg, promptDisplay, showHelp);
    stdout.write(`${ESC}H${ESC}2J${view.replace(/\n/g, '\r\n')}`);
  }

  async function poll() {
    try {
      currentData = await client.getDashboard();
    } catch (e) {
      const isRefused = e.code === 'ECONNREFUSED' || (e.message && e.message.includes('ECONNREFUSED'));
      currentData = {
        status: 'offline',
        error: isRefused ? `Server not running on port ${port}` : e.message
      };
      if (isRefused && !statusMsg) {
        statusMsg = `${YELLOW}Server offline at 127.0.0.1:${port}. Starting server...${RESET}`;
      }
    }
    render();
  }

  // Terminal setup
  if (stdin.isTTY && typeof stdin.setRawMode === 'function') {
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
  }

  stdout.write(`${ESC}?1049h${ESC}?25l`);

  let resizeTimer = null;
  function handleResize() {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      render();
    }, 50);
  }

  function cleanupAndExit() {
    clearInterval(pollInterval);
    clearTimeout(resizeTimer);
    process.removeListener('SIGWINCH', handleResize);
    if (typeof stdout.removeListener === 'function') {
      stdout.removeListener('resize', handleResize);
    }
    stdout.write(`${ESC}?25h${ESC}?1049l`);
    if (stdin.isTTY && typeof stdin.setRawMode === 'function') {
      stdin.setRawMode(false);
    }
    if (typeof onExit === 'function') {
      onExit();
    } else {
      process.exit(0);
    }
  }

  process.on('SIGINT', cleanupAndExit);
  process.on('SIGTERM', cleanupAndExit);

  const pollInterval = setInterval(poll, pollIntervalMs);
  poll();

  if (typeof stdout.on === 'function') {
    stdout.on('resize', handleResize);
  }
  process.on('SIGWINCH', handleResize);

  stdin.on('data', async (chunk) => {
    const str = chunk.toString('utf8');
    for (const char of str) {
      if (isInputMode) {
        if (char === '\r' || char === '\n') {
          const val = inputBuffer;
          isInputMode = false;
          inputBuffer = '';
          if (inputCallback) inputCallback(val);
          render();
          continue;
        }
        if (char === '\u0003' || char === '\u001b') { // Ctrl+C or Esc
          isInputMode = false;
          inputBuffer = '';
          inputCallback = null;
          setStatus('Cancelled');
          render();
          continue;
        }
        if (char === '\u007f' || char === '\b') { // Backspace
          inputBuffer = inputBuffer.slice(0, -1);
          render();
          continue;
        }
        if (char >= ' ') {
          inputBuffer += char;
          render();
          continue;
        }
        continue;
      }

      // If Help screen is visible, any of ?, Esc, or q returns to dashboard
      if (showHelp) {
        if (char === '?' || char === '\u001b' || char === 'q' || char === 'Q' || char === '\r') {
          showHelp = false;
          render();
          continue;
        }
      }

      // Normal hotkey mode
      switch (char) {
        case '?':
          showHelp = !showHelp;
          render();
          break;

        case 'q':
        case 'Q':
        case '\u0003': // Ctrl+C
          clearInterval(pollInterval);
          cleanupAndExit();
          return;

        case 'r':
        case 'R':
          if (currentData && currentData.status === 'online') {
            const next = !currentData.readOnly;
            await client.setSettings({ readOnly: next });
            setStatus(`Read-only mode ${next ? 'enabled' : 'disabled'}`);
            await poll();
          } else {
            setStatus('Server is offline');
            render();
          }
          break;

        case 's':
        case 'S':
          if (currentData && currentData.status === 'online') {
            const next = !currentData.disableShell;
            await client.setSettings({ disableShell: next });
            setStatus(`Shell ${!next ? 'enabled' : 'blocked'}`);
            await poll();
          } else {
            setStatus('Server is offline');
            render();
          }
          break;

        case 'j':
        case 'J':
          if (currentData && currentData.status === 'online') {
            const next = !currentData.skipJail;
            await client.setSettings({ skipJail: next });
            setStatus(`Folder jail ${!next ? 'active' : 'disabled (DANGEROUS)'}`);
            await poll();
          } else {
            setStatus('Server is offline');
            render();
          }
          break;

        case 't':
        case 'T':
          if (currentData && currentData.status === 'online') {
            const modes = ['cloudflare', 'funnel', 'none'];
            const idx = modes.indexOf(currentData.tunnelMode || 'cloudflare');
            const nextMode = modes[(idx + 1) % modes.length];
            setStatus(`Switching tunnel to ${nextMode}...`, 0);
            render();
            await client.setTunnel(nextMode);
            setStatus(`Tunnel mode set to ${nextMode}`);
            await poll();
          } else {
            setStatus('Server is offline');
            render();
          }
          break;

        case 'p':
        case 'P': {
          const recents = currentData?.recentProjects || [];
          let promptText = 'Enter project path';
          if (recents.length > 1) {
            promptText += ` (or 1-${recents.length} for recent)`;
          }
          isInputMode = true;
          inputPromptText = promptText;
          inputBuffer = '';
          inputCallback = async (val) => {
            const trimmed = val.trim();
            if (!trimmed) return;
            let target = trimmed;
            const num = parseInt(trimmed, 10);
            if (!isNaN(num) && num >= 1 && num <= recents.length) {
              target = recents[num - 1];
            }
            try {
              const res = await client.setProject(target);
              if (res.success) {
                setStatus(`Project set to: ${res.project}`);
              } else {
                setStatus(`Error: ${res.error || 'Failed to set project'}`);
              }
            } catch (e) {
              const msg = e.code === 'ECONNREFUSED' ? `Server offline at 127.0.0.1:${port}` : e.message;
              setStatus(`Error: ${msg}`);
            }
            await poll();
          };
          render();
          break;
        }

        case 'c':
        case 'C': {
          const urlToCopy = currentData?.mcpUrl;
          if (urlToCopy && (urlToCopy.startsWith('http://') || urlToCopy.startsWith('https://'))) {
            copyToClipboard(urlToCopy, stdout);
            setStatus('✓ Copied MCP Link to clipboard!');
          } else if (urlToCopy && urlToCopy !== '(offline)' && !urlToCopy.includes('generating')) {
            copyToClipboard(urlToCopy, stdout);
            setStatus(`Copied: ${urlToCopy}`);
          } else {
            setStatus('No active MCP link available to copy');
          }
          render();
          break;
        }

        case 'b':
        case 'B':
          setStatus('Opening native folder picker...');
          render();
          client.pickFolder().then(res => {
            if (res?.success) {
              setStatus(`Selected: ${res.project}`);
            } else if (res?.status === 'cancelled') {
              setStatus('Folder selection cancelled');
            } else {
              setStatus(`Picker error: ${res?.error || 'failed'}`);
            }
            poll();
          }).catch(err => {
            setStatus(`Picker error: ${err.message}`);
            poll();
          });
          break;

        case 'k':
        case 'K':
          if (currentData && currentData.jobs && currentData.jobs.length > 0) {
            const defaultJob = currentData.jobs[0].id;
            isInputMode = true;
            inputPromptText = `Enter Job ID to stop (default: ${defaultJob})`;
            inputBuffer = '';
            inputCallback = async (jobId) => {
              const target = jobId.trim() || defaultJob;
              try {
                const res = await client.stopJob(target);
                if (res.success) {
                  setStatus(`Stopped job: ${target}`);
                } else {
                  setStatus(`Error: ${res.error || 'Failed to stop job'}`);
                }
              } catch (e) {
                setStatus(`Error stopping job: ${e.message}`);
              }
              await poll();
            };
            render();
          } else {
            setStatus('No active jobs to stop');
            render();
          }
          break;
      }
    }
  });

  return {
    client,
    poll,
    render,
    stop: cleanupAndExit,
    getData: () => currentData,
    getStatusMsg: () => statusMsg,
    isInputMode: () => isInputMode,
    isHelpMode: () => showHelp
  };
}

module.exports = {
  renderTuiView,
  TuiClient,
  startTui,
  stripAnsi,
  stringWidth,
  charWidth,
  copyToClipboard
};
