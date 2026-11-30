'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const readline = require('readline');

// ANSI escape codes
const ESC = '\x1b[';
const RESET = `${ESC}0m`;
const BOLD = `${ESC}1m`;
const DIM = `${ESC}2m`;
const RED = `${ESC}31m`;
const GREEN = `${ESC}32m`;
const YELLOW = `${ESC}33m`;
const BLUE = `${ESC}34m`;
const MAGENTA = `${ESC}35m`;
const CYAN = `${ESC}36m`;
const WHITE = `${ESC}37m`;
const GRAY = `${ESC}90m`;

const BG_BLUE = `${ESC}44m`;
const BG_DARK = `${ESC}48;5;236m`;

function stripAnsi(str) {
  return String(str || '').replace(/\x1b\[[0-9;]*m/g, '');
}

function padLine(str, width) {
  const visible = stripAnsi(str).length;
  if (visible >= width) return str;
  return str + ' '.repeat(width - visible);
}

function truncateVisible(str, width) {
  if (width <= 0) return '';
  const visible = stripAnsi(str);
  if (visible.length <= width) return str;
  // Truncate plain string for simplicity when exceeding
  return visible.slice(0, Math.max(0, width - 1)) + '…';
}

function formatUptime(sec) {
  const s = Math.floor(sec || 0);
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const secs = s % 60;
  return `${String(hrs).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`;
}

// Pure rendering function for unit testing and display
function renderTuiView(data, width = 80, height = 24, statusMsg = '', inputPrompt = '') {
  const w = Math.max(60, width);
  const lines = [];

  const topBorder = `┌─ ${BOLD}${CYAN}Easy MCP${RESET} v${data?.version || '2.3.1'} ${'─'.repeat(Math.max(2, w - 32 - (data?.status ? 10 : 11)))} [${data?.status === 'online' ? `${GREEN}● Online${RESET}` : `${RED}○ Offline${RESET}`}] ─┐`;
  lines.push(topBorder);

  // Project and endpoints box
  lines.push(`│ ${BOLD}Project:${RESET}   ${padLine(truncateVisible(data?.project || '(none)', w - 15), w - 15)} │`);
  lines.push(`│ ${BOLD}MCP Link:${RESET}  ${padLine(truncateVisible(data?.mcpUrl || '(generating tunnel...)', w - 15), w - 15)} │`);
  lines.push(`│ ${BOLD}Dashboard:${RESET} ${padLine(truncateVisible(data?.dashboardUrl || `http://127.0.0.1:9494/`, w - 15), w - 15)} │`);

  lines.push(`├─ ${BOLD}Configuration & Toggles${RESET} ${'─'.repeat(Math.max(2, w - 28))}┤`);

  const readOnlyBadge = data?.readOnly ? `${YELLOW}[x] Read-Only (r)${RESET}` : `${GRAY}[ ] Read-Only (r)${RESET}`;
  const shellBadge = !data?.disableShell ? `${GREEN}[x] Shell Allowed (s)${RESET}` : `${GRAY}[ ] Shell Blocked (s)${RESET}`;
  const jailBadge = data?.skipJail ? `${RED}[!] Jail Disabled (j)${RESET}` : `${GREEN}[x] Folder Jailed (j)${RESET}`;
  const configRow1 = `  ${readOnlyBadge}    ${shellBadge}    ${jailBadge}`;
  lines.push(`│ ${padLine(configRow1, w - 4)} │`);

  const tunnelMode = data?.tunnelMode || 'cloudflare';
  const tunnelModes = ['cloudflare', 'funnel', 'none'].map(m => {
    return m === tunnelMode ? `${BOLD}${CYAN}[${m}]${RESET}` : `${GRAY}${m}${RESET}`;
  }).join('  ');
  const tunnelRow = `  ${BOLD}Tunnel Mode (t):${RESET} ${tunnelModes}${data?.tunnelError ? `  ${RED}(Error: ${data.tunnelError})${RESET}` : ''}`;
  lines.push(`│ ${padLine(tunnelRow, w - 4)} │`);

  lines.push(`├─ ${BOLD}Status & Metrics${RESET} ${'─'.repeat(Math.max(2, w - 21))}┤`);
  const metricsRow = `  Total Calls: ${BOLD}${data?.totalCalls || 0}${RESET}   Errors: ${data?.totalErrors ? `${RED}${data.totalErrors}${RESET}` : '0'}   Uptime: ${formatUptime(data?.uptimeSec)}   SSE Sessions: ${data?.sseSessions || 0}   Tools: ${data?.toolsCount || 0}`;
  lines.push(`│ ${padLine(metricsRow, w - 4)} │`);

  // Background jobs
  const jobs = Array.isArray(data?.jobs) ? data.jobs : [];
  if (jobs.length > 0) {
    lines.push(`├─ ${BOLD}Active Background Jobs (${jobs.length})${RESET} ${'─'.repeat(Math.max(2, w - 28))}┤`);
    for (const job of jobs.slice(0, 3)) {
      const statusColor = job.status === 'running' ? GREEN : GRAY;
      const jobLine = `  ${BOLD}${job.id}${RESET}: ${statusColor}${job.status}${RESET} — ${truncateVisible(job.command, w - 30)}`;
      lines.push(`│ ${padLine(jobLine, w - 4)} │`);
    }
  }

  // Recent activity
  lines.push(`├─ ${BOLD}Recent Activity${RESET} ${'─'.repeat(Math.max(2, w - 20))}┤`);
  const recentCalls = Array.isArray(data?.recentCalls) ? data.recentCalls.slice(0, 5) : [];
  if (recentCalls.length === 0) {
    lines.push(`│ ${padLine(`  ${GRAY}(no tool calls yet)${RESET}`, w - 4)} │`);
  } else {
    for (const c of recentCalls) {
      const time = c.ts ? new Date(c.ts).toLocaleTimeString() : '';
      const okBadge = c.ok ? `${GREEN}OK${RESET}` : `${RED}ERR${RESET}`;
      const line = `  ${GRAY}${time}${RESET}  ${BOLD}${padLine(c.tool, 18)}${RESET} ${okBadge}  ${GRAY}(${c.ms}ms)${RESET}`;
      lines.push(`│ ${padLine(line, w - 4)} │`);
    }
  }

  // Status message or prompt
  if (inputPrompt) {
    lines.push(`├─ ${BOLD}${YELLOW}Input Prompt${RESET} ${'─'.repeat(Math.max(2, w - 17))}┤`);
    lines.push(`│ ${padLine(`  ${YELLOW}${inputPrompt}${RESET}`, w - 4)} │`);
  } else if (statusMsg) {
    lines.push(`├─ ${BOLD}${CYAN}Message${RESET} ${'─'.repeat(Math.max(2, w - 12))}┤`);
    lines.push(`│ ${padLine(`  ${statusMsg}`, w - 4)} │`);
  }

  // Footer hotkeys
  lines.push(`└─ ${BOLD}[r]${RESET}eadOnly ${BOLD}[s]${RESET}hell ${BOLD}[j]${RESET}ail ${BOLD}[t]${RESET}unnel ${BOLD}[p]${RESET}roject ${BOLD}[b]${RESET}rowse ${BOLD}[q]${RESET}uit ${'─'.repeat(Math.max(2, w - 62))}┘`);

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
        let resBody = '';
        res.on('data', d => resBody += d);
        res.on('end', () => {
          try {
            const parsed = JSON.parse(resBody || '{}');
            resolve({ status: res.statusCode, data: parsed });
          } catch (e) {
            resolve({ status: res.statusCode, raw: resBody });
          }
        });
      });
      req.on('error', reject);
      req.on('timeout', () => { req.destroy(); reject(new Error('Request timed out')); });
      if (payload) req.write(payload);
      req.end();
    });
  }

  getDashboard() {
    return this.request('/api/dashboard', 'GET').then(r => r.data);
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
  // If not provided, try reading from ~/.easy-mcp/
  const easyMcpHome = path.join(os.homedir(), '.easy-mcp');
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
    const width = stdout.columns || 80;
    const height = stdout.rows || 24;
    const promptDisplay = isInputMode ? `${inputPromptText}: ${inputBuffer}_` : '';
    const view = renderTuiView(currentData, width, height, statusMsg, promptDisplay);
    // Move cursor to top-left and redraw
    stdout.write(`${ESC}H${ESC}2J${view.replace(/\n/g, '\r\n')}`);
  }

  async function poll() {
    try {
      currentData = await client.getDashboard();
    } catch (e) {
      currentData = { status: 'offline', error: e.message };
    }
    render();
  }

  // Terminal setup
  if (stdin.isTTY && typeof stdin.setRawMode === 'function') {
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
  }

  // Switch to alternate screen buffer, hide cursor
  stdout.write(`${ESC}?1049h${ESC}?25l`);

  function cleanupAndExit() {
    clearInterval(pollInterval);
    // Restore normal screen buffer, show cursor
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

  // Poll interval
  const pollInterval = setInterval(poll, pollIntervalMs);
  poll();

  if (typeof stdout.on === 'function') {
    stdout.on('resize', render);
  }

  stdin.on('data', async (chunk) => {
    const str = chunk.toString('utf8');
    for (const char of str) {
      // If in text input mode:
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

      // Normal hotkey mode
      switch (char) {
        case 'q':
        case 'Q':
        case '\u0003': // Ctrl+C
          clearInterval(pollInterval);
          cleanupAndExit();
          return;

        case 'r':
        case 'R':
          if (currentData) {
            const next = !currentData.readOnly;
            await client.setSettings({ readOnly: next });
            setStatus(`Read-only mode ${next ? 'enabled' : 'disabled'}`);
            await poll();
          }
          break;

        case 's':
        case 'S':
          if (currentData) {
            const next = !currentData.disableShell;
            await client.setSettings({ disableShell: next });
            setStatus(`Shell ${!next ? 'enabled' : 'blocked'}`);
            await poll();
          }
          break;

        case 'j':
        case 'J':
          if (currentData) {
            const next = !currentData.skipJail;
            await client.setSettings({ skipJail: next });
            setStatus(`Folder jail ${!next ? 'active' : 'disabled (DANGEROUS)'}`);
            await poll();
          }
          break;

        case 't':
        case 'T':
          if (currentData) {
            const modes = ['cloudflare', 'funnel', 'none'];
            const idx = modes.indexOf(currentData.tunnelMode || 'cloudflare');
            const nextMode = modes[(idx + 1) % modes.length];
            setStatus(`Switching tunnel to ${nextMode}...`, 0);
            render();
            await client.setTunnel(nextMode);
            setStatus(`Tunnel mode set to ${nextMode}`);
            await poll();
          }
          break;

        case 'p':
        case 'P': {
          // Change project folder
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
              setStatus(`Error: ${e.message}`);
            }
            await poll();
          };
          render();
          break;
        }

        case 'b':
        case 'B':
          // Open folder picker or browser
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
          // Stop job
          if (currentData?.jobs?.length) {
            isInputMode = true;
            inputPromptText = `Enter Job ID to stop (e.g. ${currentData.jobs[0].id})`;
            inputBuffer = '';
            inputCallback = async (jobId) => {
              const id = jobId.trim();
              if (!id) return;
              try {
                const res = await client.stopJob(id);
                if (res.success) {
                  setStatus(`Stopped job: ${id}`);
                } else {
                  setStatus(`Error: ${res.error}`);
                }
              } catch (e) {
                setStatus(`Error: ${e.message}`);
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
    isInputMode: () => isInputMode
  };
}

module.exports = {
  renderTuiView,
  TuiClient,
  startTui
};
