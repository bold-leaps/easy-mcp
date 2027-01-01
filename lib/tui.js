'use strict';

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const { write: logEvent } = require('./logger');
const { inventoryPolicy } = require('./zellij-inventory-policy');
const { safeText, truncateGrapheme, cellWidth: previewCellWidth } = require('./argument-preview');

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
  return previewCellWidth(clean);
}

function renderActivityRow(call, boxW, showPreview = true) {
  const contentW = Math.max(0, boxW - 6); // borders plus exactly two cells of inner padding
  const time = call?.ts ? new Date(call.ts).toLocaleTimeString() : '';
  const tool = safeText(call?.tool || 'tool') || 'tool';
  const ok = call?.ok ? '✓ OK' : '✗ ERR';
  const duration = `(${Number.isFinite(Number(call?.ms)) ? Number(call.ms) : 0}ms)`;
  const fixed = `${time}  ${ok}  ${duration}`;
  const toolRoom = Math.max(0, contentW - stringWidth(fixed) - 2);
  const toolFit = truncateGrapheme(tool, toolRoom, stringWidth);
  const fittedTool = toolFit.truncated
    ? (toolRoom >= 3 ? `${truncateGrapheme(tool, toolRoom - 3, stringWidth).text}...` : '')
    : toolFit.text;
  const metaPlain = fittedTool ? `${time}  ${fittedTool}  ${ok}  ${duration}` : `${time}  ${ok}  ${duration}`;
  const toolStyled = fittedTool ? `${BOLD}${fittedTool}${RESET}` : '';
  const statusStyled = call?.ok ? `${GREEN}${ok}${RESET}` : `${RED}${ok}${RESET}`;
  const meta = fittedTool
    ? `${GRAY}${time}${RESET}  ${toolStyled}  ${statusStyled}  ${GRAY}${duration}${RESET}`
    : `${GRAY}${time}${RESET}  ${statusStyled}  ${GRAY}${duration}${RESET}`;
  let content = meta;
  const preview = showPreview && typeof call?.preview === 'string' ? safeText(call.preview) : '';
  if (preview) {
    const remaining = contentW - stringWidth(metaPlain) - 2;
    const needsMarker = call.preview_truncated === true;
    const fullFits = !needsMarker && stringWidth(preview) <= remaining;
    const fullWithMarkerFits = needsMarker && remaining >= 3 && stringWidth(preview) + 3 <= remaining;
    if (fullFits || fullWithMarkerFits) {
      content += `  ${DIM}${preview}${needsMarker ? '...' : ''}${RESET}`;
    } else if (remaining >= 3) {
      const fitted = truncateGrapheme(preview, remaining - 3, stringWidth);
      const display = `${fitted.text}...`;
      if (stringWidth(display) <= remaining) content += `  ${DIM}${display}${RESET}`;
    }
  }
  const padding = Math.max(0, contentW - stringWidth(content));
  return `│  ${content}${' '.repeat(padding)}  │`;
}

function validateDashboardSnapshot(value) {
  const d = value;
  const fail = reason => {
    const error = new Error(`Invalid dashboard response: ${reason}`);
    error.code = 'SCHEMA_ERROR';
    throw error;
  };
  if (!d || typeof d !== 'object' || Array.isArray(d)) fail('object required');
  if (d.status !== 'online') fail('server is not online');
  if (typeof d.project !== 'string' || !d.project) fail('project required');
  if (!Array.isArray(d.tools) || !Array.isArray(d.recentCalls)) fail('tools and recentCalls arrays required');
  for (const tool of d.tools) {
    if (!tool || typeof tool.name !== 'string' || typeof tool.description !== 'string' || typeof tool.enabled !== 'boolean') fail('invalid tool');
  }
  for (const call of d.recentCalls) {
    if (!call || typeof call.tool !== 'string' || typeof call.ok !== 'boolean') fail('invalid recent call');
  }
  for (const field of ['readOnly', 'disableShell', 'skipJail', 'gitCommitEnabled']) {
    if (typeof d[field] !== 'boolean') fail(`invalid ${field}`);
  }
  if (typeof d.mcpUrl !== 'string' || typeof d.dashboardUrl !== 'string') fail('URLs required');
  if (typeof d.toolsCount !== 'number' || typeof d.totalCalls !== 'number' || typeof d.totalErrors !== 'number') fail('invalid counters');
  if (d.zellij && typeof d.zellij !== 'object') fail('invalid zellij snapshot');
  if (d.showToolArgumentPreviews != null && typeof d.showToolArgumentPreviews !== 'boolean') fail('invalid showToolArgumentPreviews');
  if (d.allowUnknownReadiness !== undefined && typeof d.allowUnknownReadiness !== 'boolean') fail('invalid allowUnknownReadiness');
  for (const field of ['serverGeneration', 'snapshotRevision', 'processGeneration']) {
    if (d[field] != null && typeof d[field] !== 'string' && typeof d[field] !== 'number') fail(`invalid ${field}`);
  }
  return d;
}

function validateMutation(data, label, allowCancelled = false) {
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    const error = new Error(`${label} returned an invalid response`);
    error.code = 'SCHEMA_ERROR';
    throw error;
  }
  if (data.success === false || (!allowCancelled && data.success !== true)) {
    const error = new Error(data.error || `${label} failed`);
    error.code = 'OPERATION_FAILED';
    throw error;
  }
  return data;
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
const HELP_ENTRY_COUNT = 30;

// Bounded help geometry shared by rendering and key handling: the box is
// always terminal-height minus one spare row with three permanent chrome
// rows (title border, page line, bottom border); only the entry window
// scrolls.
function helpViewport(rows) {
  const boxH = Math.max(6, (rows || 24) - 1);
  const contentRows = Math.max(2, boxH - 3);
  return { boxH, contentRows, maxScroll: Math.max(0, HELP_ENTRY_COUNT - contentRows) };
}

function renderTuiView(data, width = 80, height = 24, statusMsg = '', inputPrompt = '', showHelp = false, showTools = false, selectedTool = 0, showAgents = false, selectedAgent = 0, connection = null, showBrowser = false, browserState = null, selectedBrowserTask = 0, selectedBrowserSubscription = 0, helpScroll = 0) {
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

  // 1. TOOL TOGGLE OVERLAY VIEW
  if (showTools) {
    const tools = Array.isArray(data?.tools) ? data.tools : [];
    const active = selectedTool < 0 ? -1 : Math.max(0, Math.min(selectedTool, Math.max(0, tools.length - 1)));
    const toolTargetH = Math.max(20, (height || 24) - 1);
    const title = ' Tool Access ';
    const topDashes = Math.max(0, boxW - 3 - stringWidth(title));
    lines.push(`╭─${BOLD}${CYAN}${title}${RESET}${'─'.repeat(topDashes)}╮`);
    lines.push(row(''));
    lines.push(row(`${BOLD}Enable or disable tools exposed to connected AI clients${RESET}`));
    lines.push(row(`${GRAY}↑/↓ or j/k navigate   Space/Enter toggle   Esc/o close${RESET}`));
    lines.push(row(''));

    const descriptionRows = Math.max(3, Math.min(6, Math.floor(toolTargetH * 0.25)));
    const listRows = Math.max(1, toolTargetH - lines.length - descriptionRows - 7);
    const first = Math.max(0, Math.min(active - Math.floor(listRows / 2), tools.length - listRows));
    for (const [i, tool] of tools.slice(first, first + listRows).entries()) {
      const index = first + i;
      const isSelected = index === active;
      const marker = tool.enabled ? `${GREEN}[x]${RESET}` : `${GRAY}[ ]${RESET}`;
      const prefix = isSelected ? `${BOLD}${CYAN}›${RESET}` : ' ';
      lines.push(row(`${prefix} ${marker} ${isSelected ? BOLD : ''}${tool.name}${isSelected ? RESET : ''}`));
    }
    while (lines.length < toolTargetH - descriptionRows - 4) lines.push(row(''));
    lines.push(sep(`${BOLD}Selected Tool${RESET}`));
    lines.push(row(`  ${BOLD}${tools[active]?.name || '(no tools available)'}${RESET}`));
    let rest = tools[active]?.description || 'No tool description available.';
    for (let i = 0; i < descriptionRows; i++) {
      if (rest) {
        let cut = 0;
        let used = 0;
        for (const ch of rest) {
          const cw = charWidth(ch.codePointAt(0));
          if (used + cw > innerW - 4) break;
          used += cw;
          cut += ch.length;
        }
        if (!cut) cut = rest.length;
        lines.push(row(`  ${rest.slice(0, cut)}`));
        rest = rest.slice(cut).trimStart();
      } else {
        lines.push(row(''));
      }
    }
    while (lines.length < toolTargetH - 1) lines.push(row(''));
    const hint = ' [Space]/[Enter] toggle  [Esc]/[o] close ';
    const bottomDashes = Math.max(0, boxW - 2 - stringWidth(hint));
    lines.push(`╰${BOLD}${hint}${RESET}${'─'.repeat(bottomDashes)}╯`);
    return lines.join('\n');
  }

  // 2. ZELLIJ AGENT PANEL
  if (showAgents) {
    const zellij = data?.zellij || {};
    const panes = Array.isArray(zellij.panes) ? zellij.panes : [];
    const active = selectedAgent < 0 ? -1 : Math.max(0, Math.min(selectedAgent, Math.max(0, panes.length - 1)));
    const agentTargetH = Math.max(20, (height || 24) - 1);
    const title = ' Zellij Agents ';
    const topDashes = Math.max(0, boxW - 3 - stringWidth(title));
    lines.push(`╭─${BOLD}${MAGENTA}${title}${RESET}${'─'.repeat(topDashes)}╮`);
    lines.push(row(''));
    if (!zellij.available) {
      lines.push(row(`${YELLOW}Zellij was not detected in the Easy MCP server process.${RESET}`));
      lines.push(row(`${GRAY}Start Easy MCP from inside Zellij to enable agent controls.${RESET}`));
    } else if (zellij.inventory?.state === 'uninitialized') {
      lines.push(row(`${YELLOW}Zellij pane inventory is still loading; no panes are confirmed yet.${RESET}`));
      lines.push(row(`${GRAY}Wait for the next refresh before changing agent enablement.${RESET}`));
    } else {
      lines.push(row(`${BOLD}Enable terminal panes as agents for connected MCP clients${RESET}`));
      const onboarding = data?.agentOnboarding?.nativeInterfacesSupported === false ? 'native pairing/registration unavailable (authorization continuity gate)' : `Onboarding: ${(data?.agentOnboarding?.policy || 'terminal_only')} by default; pairing/configuration requires explicit human approval`;
      lines.push(row(`${GRAY}${onboarding}${RESET}`));
      lines.push(row(`${GRAY}↑/↓ or j/k navigate   Space/Enter toggle   Esc/a close${RESET}`));
      lines.push(row(`${GRAY}p policy: off/manual/1 switch/2 keep/3 hide; m opens human confirmation${RESET}`));
      lines.push(row(`${GRAY}r remembers this workspace's exact approved agents; f forgets pending selections${RESET}`));
      const restore = data?.enablementRestore;
      const restoreText = data?.rememberEnabledAgents
        ? `Remember: ON for this workspace · restored ${restore?.restored || 0}${restore?.skipped ? ` · ${restore.skipped}` : ''}`
        : 'Remember: OFF for this workspace · selected agents are not restored on restart';
      lines.push(row(`${data?.rememberEnabledAgents ? GREEN : GRAY}${restoreText}${RESET}`));
      const sessionOnly = Array.isArray(data?.sessionOnlyAgents) ? data.sessionOnlyAgents : [];
      if (sessionOnly.length) lines.push(row(`${YELLOW}Session only: ${sessionOnly.join(', ')} · identity cannot be restored after restart${RESET}`));
      const sessionPending = Array.isArray(data?.sessionAuthorization?.details) ? data.sessionAuthorization.details.filter(item => item.state === 'observation_pending' || item.state === 'changed_identity') : [];
      if (sessionPending.length) lines.push(row(`${YELLOW}Session authorization: ${sessionPending.map(item => `${item.agent_id || 'agent'}=${item.state}`).join(', ')}${RESET}`));
      const pending = Array.isArray(restore?.details) ? restore.details.filter(item => item.state !== 'restored') : [];
      if (pending.length) lines.push(row(`${YELLOW}Pending: ${pending.map(item => `${item.agent_id || 'agent'}=${item.state}`).join(', ')}${RESET}`));
      lines.push(row(''));
      const detailRows = 10;
      const listRows = Math.max(1, agentTargetH - lines.length - detailRows - 6);
      const first = Math.max(0, Math.min(active - Math.floor(listRows / 2), panes.length - listRows));
      for (const [i, pane] of panes.slice(first, first + listRows).entries()) {
        const index = first + i;
        const isSelected = index === active;
        const marker = pane.enabled ? `${GREEN}[x]${RESET}` : `${GRAY}[ ]${RESET}`;
        const prefix = isSelected ? `${BOLD}${MAGENTA}›${RESET}` : ' ';
        const status = pane.status || 'unknown';
        const statusSymbol = status === 'working' ? '~' : status === 'waiting_for_input' ? '?' : status === 'compacting_context' ? '…' : status === 'idle' ? '·' : status === 'exited' ? '×' : '!';
        const statusColor = status === 'working' ? CYAN : status === 'waiting_for_input' ? GREEN : status === 'compacting_context' ? YELLOW : status === 'exited' ? RED : GRAY;
        const label = `${pane.label || pane.tabName} ${GRAY}·${RESET} ${pane.title || pane.agentId} ${statusColor}[${statusSymbol} ${status}]${RESET}`;
        lines.push(row(`${prefix} ${marker} ${isSelected ? BOLD : ''}${label}${isSelected ? RESET : ''}`));
      }
      if (!panes.length) lines.push(row(`${GRAY}(no terminal panes found)${RESET}`));
      while (lines.length < agentTargetH - detailRows - 4) lines.push(row(''));
      lines.push(sep(`${BOLD}Selected Agent${RESET}`));
      const pane = panes[active];
      lines.push(row(`  ${BOLD}${pane?.label || '(none selected)'}${RESET}  ${pane?.agentId || ''}`));
      lines.push(row(`  ${pane?.command || '(command unavailable)'}${pane?.cwd ? `  ${pane.cwd}` : ''}`));
      lines.push(row(`  ${pane?.enabled ? `${GREEN}Enabled${RESET}` : `${GRAY}Disabled${RESET}`}  ${pane?.focused_in_tab ? `${CYAN}Focused in tab${RESET}` : 'Not focused in tab'}  ${pane?.detector || 'generic'}`));
      const selectedStatus = pane?.status || 'unknown';
      const inputCapability = pane?.accepts_input === true ? 'accepts input' : pane?.accepts_input === false ? 'input blocked' : 'input unknown';
      const confidence = typeof pane?.confidence === 'number' ? `  confidence ${(pane.confidence * 100).toFixed(0)}%` : '';
      const safety = pane?.input_safety && pane.input_safety !== 'unknown' ? `  ${pane.input_safety}` : '';
      const background = pane?.background_working ? `  ${YELLOW}background work${RESET}` : '';
      lines.push(row(`  ${selectedStatus}  ${inputCapability}${confidence}${safety}${background}`));
      if (pane?.codex_model_prompt?.state === 'recognized_candidate') {
        const modelPolicy = String(data?.codexModelPromptPolicy || '2');
        const policyLabel = { disabled: 'disabled', manual: 'manual', '1': 'switch model', '2': 'keep current', '3': 'hide reminders' }[modelPolicy] || 'unknown';
        lines.push(row(`${YELLOW}Codex model-selection menu visible; policy ${modelPolicy} (${policyLabel})${RESET}`));
        lines.push(row(`${GRAY}Option ${pane.codex_model_prompt.selected_option} highlighted; verify Codex UI before m + YES${RESET}`));
      } else {
        lines.push(row(`${GRAY}Codex model-prompt policy: ${data?.codexModelPromptPolicy || '2'}${RESET}`));
      }
      if (pane?.codex_model_prompt_action) {
        const action = pane.codex_model_prompt_action;
        const verification = action.verification === 'menu_removed_after_enter' ? ', model change unverified' : '';
        lines.push(row(`${GRAY}Last selection: ${action.state}, option ${action.selected_option}${verification}${action.error_code ? ` (${action.error_code})` : ''}${RESET}`));
      }
      if (inputPrompt) lines.push(row(`${YELLOW}${inputPrompt}${RESET}`));
      lines.push(row(''));
    }
    if (statusMsg) lines.push(row(`  ${YELLOW}${statusMsg}${RESET}`));
    while (lines.length < agentTargetH - 1) lines.push(row(''));
    const hint = ' [Space]/[Enter] toggle  [r] remember  [f] forget  [Esc]/[a] close ';
    const bottomDashes = Math.max(0, boxW - 2 - stringWidth(hint));
    lines.push(`╰${BOLD}${hint}${RESET}${'─'.repeat(bottomDashes)}╯`);
    return lines.join('\n');
  }

  // 3. BROWSER SETUP OVERLAY VIEW
  if (showBrowser) {
    const browser = browserState || {};
    const options = browser.options || {};
    const tasks = Array.isArray(options.tasks) ? options.tasks : [];
    const subscriptions = Array.isArray(options.subscriptions) ? options.subscriptions.filter(item => !item.revoked_at) : [];
    const selected = new Set(Array.isArray(browser.selectedTaskIds) ? browser.selectedTaskIds : []);
    const browserTargetH = Math.max(20, (height || 24) - 1);
    const title = ' Browser Setup ';
    const topDashes = Math.max(0, boxW - 3 - stringWidth(title));
    lines.push(`╭─${BOLD}${CYAN}${title}${RESET}${'─'.repeat(topDashes)}╮`);
    lines.push(row(''));
    lines.push(row(`${BOLD}Read-only completion observer for Chrome/Firefox${RESET}`));
    lines.push(row(`${GRAY}Exact retained tasks only; no broad future enrollment or automatic provisioning${RESET}`));
    if (browser.loading) {
      lines.push(row(`${YELLOW}Loading browser observer options…${RESET}`));
    } else if (options.enabled !== true) {
      lines.push(row(`${YELLOW}Browser feed is disabled.${RESET}`));
      lines.push(row(`${GRAY}Enable explicitly with EASY_MCP_ENABLE_BROWSER_COMPLETION_FEED=1${RESET}`));
      lines.push(row(`${GRAY}and set EASY_MCP_BROWSER_SERVER_ID to a pinned ID, then restart Easy MCP.${RESET}`));
      lines.push(row(`${GRAY}This panel never enables the live service automatically.${RESET}`));
    } else {
      lines.push(row(`Feed: ${GREEN}ENABLED${RESET}  server ${options.server_id || '(unknown)'}`));
      lines.push(row(`Workspace: ${options.workspace_id || '(unknown)'}`));
      lines.push(row(`Origin: ${browser.originDraft || options.verified_origin || '(not set)'}`));
      if (options.origin_requires_confirmation) lines.push(row(`${YELLOW}Origin requires explicit confirmation before provisioning.${RESET}`));
      lines.push(row(`${GRAY}↑/↓ or j/k tasks   Space select   p provision   o origin   c copy JSON${RESET}`));
      lines.push(row(`${GRAY}v revoke subscription   r refresh   Esc/e close${RESET}`));
      lines.push(row(''));
      const listRows = Math.max(2, Math.min(8, browserTargetH - 18));
      const first = Math.max(0, Math.min(selectedBrowserTask - Math.floor(listRows / 2), tasks.length - listRows));
      lines.push(row(`${BOLD}Exact task allowlist${RESET}`));
      for (const [i, task] of tasks.slice(first, first + listRows).entries()) {
        const index = first + i;
        const isSelected = index === selectedBrowserTask;
        const marker = selected.has(task.task_id) ? `${GREEN}[x]${RESET}` : `${GRAY}[ ]${RESET}`;
        const prefix = isSelected ? `${BOLD}${CYAN}›${RESET}` : ' ';
        const id = String(task.task_id || 'unknown task');
        const detail = `${task.agent_id || 'unknown agent'} · ${task.state || 'unknown state'}`;
        lines.push(row(`${prefix} ${marker} ${isSelected ? BOLD : ''}${id}${RESET} ${GRAY}${detail}${RESET}`));
      }
      if (!tasks.length) lines.push(row(`${GRAY}(no retained structured tasks)${RESET}`));
      lines.push(row(`${GRAY}Scope: ${selected.size} exact task(s)${selected.size ? ` · ${[...selected].join(', ')}` : ''}${RESET}`));
      if (browser.resultJson) {
        lines.push(sep(`${BOLD}Generated connection JSON${RESET}`));
        const jsonLines = String(browser.resultJson).split('\n');
        const maxJsonRows = Math.max(2, browserTargetH - lines.length - 7);
        const scroll = Math.max(0, Math.min(Number(browser.jsonScroll) || 0, Math.max(0, jsonLines.length - maxJsonRows)));
        for (const line of jsonLines.slice(scroll, scroll + maxJsonRows)) lines.push(row(`  ${line}`));
        if (jsonLines.length > maxJsonRows) lines.push(row(`  ${GRAY}JSON lines ${scroll + 1}-${Math.min(jsonLines.length, scroll + maxJsonRows)}/${jsonLines.length}; u/d scroll, c copies all${RESET}`));
      } else {
        lines.push(sep(`${BOLD}Setup${RESET}`));
        lines.push(row(`  ${GRAY}1. Select exact task IDs with Space.${RESET}`));
        lines.push(row(`  ${GRAY}2. Press p and confirm the exact origin/action.${RESET}`));
        lines.push(row(`  ${GRAY}3. Import the copied JSON unchanged in the reviewed extension.${RESET}`));
        lines.push(row(`  ${GRAY}The token is never shown in routine status, logs, or URLs.${RESET}`));
      }
      lines.push(sep(`${BOLD}Active subscriptions${RESET}`));
      if (!subscriptions.length) lines.push(row(`  ${GRAY}None${RESET}`));
      else subscriptions.slice(0, 3).forEach((item, i) => lines.push(row(`  ${i === selectedBrowserSubscription ? `${BOLD}›${RESET}` : ' '} ${item.subscription_id}`)));
    }
    if (browser.message) lines.push(row(`${YELLOW}${browser.message}${RESET}`));
    while (lines.length < browserTargetH - 1) lines.push(row(''));
    const hint = ' [Space] select  [p] provision  [c] copy  [v] revoke  [r] refresh  [u/d] scroll  [Esc]/[e] close ';
    const bottomDashes = Math.max(0, boxW - 2 - stringWidth(hint));
    lines.push(`╰${BOLD}${hint}${RESET}${'─'.repeat(bottomDashes)}╯`);
    return lines.join('\n');
  }

  // 4. HELP OVERLAY VIEW
  if (showHelp) {
    // Bounded scrollable help: the top title border, the page-position row
    // and the bottom return-hint border are permanent chrome so the title
    // can never scroll away at any terminal size; only the entry window
    // moves. Total output never exceeds the terminal row count.
    const helpViewportNow = helpViewport(height);
    const helpBoxH = helpViewportNow.boxH;
    const helpContentRows = helpViewportNow.contentRows;
    let helpTitle = ' Keyboard Shortcuts & Help ';
    if (stringWidth(helpTitle) > boxW - 6) {
      helpTitle = ' Help ';
    }
    const topDashes = Math.max(0, boxW - 3 - stringWidth(helpTitle));
    lines.push(`╭─${BOLD}${CYAN}${helpTitle}${RESET}${'─'.repeat(topDashes)}╮`);

    const helpEntries = [
      row(''),
      row(`${BOLD}Navigation & Workspace:${RESET}`),
      row(`  ${CYAN}p${RESET}        Set project folder path (or type 1-N for recents)`),
      row(`  ${CYAN}c${RESET}        Copy public MCP Link to clipboard (OSC 52 + system)`),
      row(`  ${CYAN}b${RESET}        Open native OS folder picker dialog`),
      row(`  ${CYAN}e${RESET}        Open Browser setup panel (exact task observer)`),
      row(''),
      row(`${BOLD}Security & Controls:${RESET}`),
      row(`  ${CYAN}r${RESET}        Toggle Read-Only mode (blocks file modifications)`),
      row(`  ${CYAN}s${RESET}        Toggle Shell execution (allow or block scripts)`),
      row(`  ${CYAN}g${RESET}        Toggle human authorization for safe local Git commits (never push or enable Shell)`),
      row(`  ${CYAN}j${RESET}        Toggle Folder Jail boundary restriction`),
      row(`  ${CYAN}u${RESET}        Toggle Unknown-readiness fallback (per-call opt-in still required)`),
      row(''),
      row(`${BOLD}Network & Tasks:${RESET}`),
      row(`  ${CYAN}t${RESET}        Cycle tunnel mode: cloudflare → funnel → none`),
      row(`  ${CYAN}v${RESET}        Toggle sanitized tool argument previews`),
      row(`  ${CYAN}k${RESET}        Stop an active background job by ID`),
      row(`  ${CYAN}o${RESET}        Open tool access panel`),
      row(`  ${CYAN}a${RESET}        Open Zellij agent panel (when available)`),
      row(''),
      row(`${BOLD}Issue reporting:${RESET}`),
      row(`  Use submit_issue_report only when the connected catalog exposes it for this role.`),
      row(`  Otherwise notify the supervisor; never paste secrets, raw transcripts, or task text.`),
      row(`  Browser notifications and copied drafts are handoffs, not delivery confirmation.`),
      row(''),
      row(`${BOLD}General:${RESET}`),
      row(`  ${CYAN}?${RESET}        Toggle this help screen`),
      row(`  ${CYAN}q${RESET}        Quit Easy MCP TUI (Ctrl+C also exits)`),
      row('')
    ];
    const clampedScroll = Math.max(0, Math.min(Number(helpScroll) || 0, helpViewportNow.maxScroll));
    const helpWindow = helpEntries.slice(clampedScroll, clampedScroll + helpContentRows);
    for (const entry of helpWindow) lines.push(entry);
    while (lines.length < helpBoxH - 2) lines.push(row(''));

    const firstShown = clampedScroll + 1;
    const lastShown = Math.min(helpEntries.length, clampedScroll + helpContentRows);
    lines.push(row(`  ${GRAY}Help lines ${firstShown}-${lastShown}/${helpEntries.length} · [j/k or \u2193/\u2191] scroll · [u/d] page${RESET}`));

    let returnHint = ' [?] or [Esc] return · [Ctrl+C] quit ';
    if (stringWidth(returnHint) > boxW - 6) {
      returnHint = ' [?]/[Esc] return ';
    }
    const bottomDashes = Math.max(0, boxW - 3 - stringWidth(returnHint));
    lines.push(`╰─${BOLD}${returnHint}${RESET}${'─'.repeat(bottomDashes)}╯`);
    return lines.join('\n');
  }

  // 4. MAIN DASHBOARD VIEW
  // Top header: ╭ Easy MCP v... ────...──── [● Online] ╮
  let title = ` Easy MCP v${data?.version || '2.3.1'} `;
  const isOnline = data?.status === 'online';
  const connectionState = connection?.state || (isOnline ? 'online' : 'offline');
  const stateLabel = connectionState === 'online' ? 'Online' : connectionState === 'connecting' ? 'Connecting' : connectionState === 'degraded' ? 'Stale' : connectionState === 'unauthorized' ? 'Unauthorized' : 'Offline';
  const stateColor = connectionState === 'online' ? GREEN : connectionState === 'degraded' ? YELLOW : connectionState === 'connecting' ? CYAN : RED;
  const statusBadge = ` [${stateColor}● ${stateLabel}${RESET}] `;
  if (stringWidth(title) + stringWidth(statusBadge) > boxW - 4) {
    title = ' Easy MCP ';
  }
  const topDashes = Math.max(2, boxW - 2 - stringWidth(title) - stringWidth(statusBadge));
  lines.push(`╭${BOLD}${CYAN}${title}${RESET}${'─'.repeat(topDashes)}${statusBadge}╮`);

  // Workspace & Endpoints section (with HTML-like padding: 1 empty row above & below)
  lines.push(row(''));
  if (connectionState !== 'online') {
    const age = connection?.lastSuccessAt ? `${Math.max(0, Math.floor((Date.now() - connection.lastSuccessAt) / 1000))}s` : 'unknown';
    lines.push(row(`  ${YELLOW}Last verified update: ${age} ago — retaining last known data; retrying${RESET}`));
  }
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
  const readOnlyBadge = typeof data?.readOnly !== 'boolean' ? `${GRAY}[?] Read-Only unknown${RESET}` : data.readOnly ? `${YELLOW}[x] Read-Only (r)${RESET}` : `${GRAY}[ ] Read-Only (r)${RESET}`;
  const shellBadge = typeof data?.disableShell !== 'boolean' ? `${GRAY}[?] Shell unknown${RESET}` : !data.disableShell ? `${GREEN}[x] Allow Shell (s)${RESET}` : `${GRAY}[ ] Allow Shell (s)${RESET}`;
  const gitCommitBadge = data?.gitCommitSupported === false ? `${YELLOW}[!] Git Commits unavailable (review gate)${RESET}` : typeof data?.gitCommitEnabled !== 'boolean' ? `${GRAY}[?] Git Commits unknown${RESET}` : data.gitCommitEnabled ? `${GREEN}[x] Git Commits (g)${RESET}` : `${GRAY}[ ] Git Commits (g)${RESET}`;
  const jailBadge = typeof data?.skipJail !== 'boolean' ? `${GRAY}[?] Jail unknown${RESET}` : data.skipJail ? `${RED}[!] Jail Disabled (j)${RESET}` : `${GREEN}[x] Folder Jailed (j)${RESET}`;
  lines.push(row(`  ${readOnlyBadge}    ${shellBadge}    ${jailBadge}`));
  lines.push(row(`  ${gitCommitBadge}`));
  const unknownReadinessBadge = typeof data?.allowUnknownReadiness !== 'boolean'
    ? `${GRAY}[?] Unknown-readiness fallback${RESET}`
    : `${data.allowUnknownReadiness ? YELLOW : GRAY}[${data.allowUnknownReadiness ? 'x' : ' '}] Unknown-readiness fallback (u)${RESET}`;
  lines.push(row(`  ${unknownReadinessBadge}`));

  const tunnelMode = data?.tunnelMode || 'none';
  const tunnelModes = ['custom', 'cloudflare', 'funnel', 'none'].map(m => {
    return m === tunnelMode ? `${BOLD}${CYAN}[${m}]${RESET}` : `${GRAY}${m}${RESET}`;
  }).join('  ');
  lines.push(row(`  ${BOLD}Tunnel Mode (t):${RESET} ${tunnelModes}${data?.tunnelError ? `  ${RED}(Error: ${data.tunnelError})${RESET}` : ''}`));
  if (data?.tunnelNotice) lines.push(row(`  ${YELLOW}⚠ ${data.tunnelNotice}${RESET}`));
  lines.push(row(''));

  // Metrics Bar / Stat Cards (with padding above and below)
  lines.push(sep(`${BOLD}Status & Metrics${RESET}`));
  lines.push(row(''));
  const errText = data?.totalErrors ? `${RED}${data.totalErrors}${RESET}` : '0';
  lines.push(row(`  Total Calls: ${BOLD}${data?.totalCalls || 0}${RESET}   Errors: ${errText}   Uptime: ${formatUptime(data?.uptimeSec)}   SSE: ${data?.sseSessions || 0}   Tools: ${data?.toolsCount || 0}`));
  lines.push(row(''));

  // Calculate dynamic rows for jobs & recent calls based on terminal height
  const fixedHeaderRows = lines.length;
  const narrowFooter = boxW < 62;
  const footerRows = (narrowFooter ? 2 : 1) + 1 + (inputPrompt || statusMsg ? 3 : 0);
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
      lines.push(renderActivityRow(c, boxW, data?.showToolArgumentPreviews !== false));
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
  const footerLines = narrowFooter
    ? [' [a] Agents  [o] Tools  [e] Browser  [q]uit ', ' [r] [s] [j] [u] [t] [p] [c] [b] [?] help ']
    : [' [r] [s] [j] [u] [t] [p] [c] [b] [e] Browser  [a] Agents  [o] Tools  [?] help  [q]uit '];
  if (narrowFooter) {
    for (const footerLine of footerLines) lines.push(row(footerLine));
    lines.push(`╰${'─'.repeat(boxW - 2)}╯`);
  } else {
    const hotkeys = footerLines[0];
    const bottomDashes = Math.max(0, boxW - 2 - stringWidth(hotkeys));
    lines.push(`╰${BOLD}${hotkeys}${RESET}${'─'.repeat(bottomDashes)}╯`);
  }

  return lines.join('\n');
}

class TuiClient {
  constructor({ port = 9494, adminSecret = '', token = '' } = {}) {
    this.port = port;
    this.adminSecret = adminSecret;
    this.token = token;
  }

  request(pathname, method = 'GET', body = null, { signal = null, timeoutMs = 4000, maxBytes = 2 * 1024 * 1024 } = {}) {
    return new Promise((resolve, reject) => {
      let settled = false;
      let deadlineTimer = null;
      const finish = (fn, value) => {
        if (settled) return;
        settled = true;
        clearTimeout(deadlineTimer);
        if (signal) signal.removeEventListener('abort', onAbort);
        fn(value);
      };
      const onAbort = () => {
        req.destroy(new Error('Request aborted'));
        const error = new Error('Request aborted');
        error.code = 'ABORT_ERR';
        finish(reject, error);
      };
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
        timeout: timeoutMs
      }, (res) => {
        const chunks = [];
        let bytes = 0;
        res.on('data', chunk => {
          bytes += chunk.length;
          if (bytes > maxBytes) {
            const error = new Error('Response exceeded maximum size');
            error.code = 'RESPONSE_TOO_LARGE';
            req.destroy(error);
            finish(reject, error);
            return;
          }
          chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
        });
        res.on('end', () => {
          if (settled) return;
          const raw = Buffer.concat(chunks).toString('utf8');
          const status = res.statusCode || 0;
          const contentType = String(res.headers['content-type'] || '').toLowerCase();
          let data;
          try {
            data = JSON.parse(raw);
          } catch {
            data = raw;
          }
          if (status < 200 || status >= 300) {
            const reason = typeof data?.error === 'string' && /^[A-Z][A-Z0-9_]{0,79}$/.test(data.error) ? data.error : null;
            const error = new Error(`HTTP ${status}${reason ? ` (${reason})` : ''}`);
            error.code = reason || (status === 401 || status === 403 ? 'UNAUTHORIZED' : 'HTTP_ERROR');
            error.status = status;
            finish(reject, error);
            return;
          }
          if (raw && !contentType.includes('application/json')) {
            const error = new Error('Unexpected response content type');
            error.code = 'INVALID_CONTENT_TYPE';
            finish(reject, error);
            return;
          }
          finish(resolve, { status, data });
        });
        res.on('aborted', () => {
          const error = new Error('Response aborted');
          error.code = 'ECONNRESET';
          finish(reject, error);
        });
        res.on('error', error => finish(reject, error));
        res.on('close', () => {
          if (!res.complete) {
            const error = new Error('Response closed before completion');
            error.code = 'ECONNRESET';
            finish(reject, error);
          }
        });
      });

      req.on('timeout', () => {
        req.destroy();
        const error = new Error('Request timed out');
        error.code = 'ETIMEDOUT';
        finish(reject, error);
      });

      req.on('error', (err) => {
        finish(reject, err);
      });

      if (signal) {
        if (signal.aborted) return onAbort();
        signal.addEventListener('abort', onAbort, { once: true });
      }

      deadlineTimer = setTimeout(() => {
        req.destroy();
        const error = new Error('Request deadline exceeded');
        error.code = 'ETIMEDOUT';
        finish(reject, error);
      }, Math.max(100, timeoutMs));
      if (payload) {
        req.write(payload);
      }
      req.end();
    });
  }

  getDashboard() {
    return this.request('/api/dashboard').then(r => validateDashboardSnapshot(r.data));
  }

  getAgentStatuses(agentId = null) {
    const query = agentId ? `?agent_id=${encodeURIComponent(agentId)}` : '';
    return this.request(`/api/agent-status${query}`).then(r => r.data);
  }

  resolveCodexModelPrompt(agentId, expectedOccurrence, expectedModel, expectedOption) {
    return this.request('/api/codex-model-prompt', 'POST', {
      agent_id: agentId,
      confirm_visible_prompt: true,
      expected_occurrence: expectedOccurrence,
      expected_model: expectedModel,
      expected_option: expectedOption
    }).then(r => validateMutation(r.data, 'Codex model prompt action'));
  }

  setSettings(settings) {
    return this.request('/api/settings', 'POST', settings, { timeoutMs: inventoryPolicy().settingsTimeoutMs }).then(r => validateMutation(r.data, 'Settings update'));
  }

  setTunnel(mode) {
    return this.request('/api/set-tunnel', 'POST', { mode }).then(r => validateMutation(r.data, 'Tunnel update'));
  }

  setProject(projectPath) {
    return this.request('/api/set-project', 'POST', { path: projectPath }).then(r => validateMutation(r.data, 'Project update'));
  }

  pickFolder() {
    return this.request('/api/pick-folder', 'POST', {}).then(r => {
      if (r.data?.status === 'cancelled') return r.data;
      return validateMutation(r.data, 'Folder picker');
    });
  }

  stopJob(id) {
    return this.request('/api/stop-job', 'POST', { id }).then(r => validateMutation(r.data, 'Job stop'));
  }

  getBrowserObserverOptions() {
    return this.request('/api/browser-observer/options').then(r => r.data);
  }

  provisionBrowserObserver(scope, origin, originConfirmed) {
    return this.request('/api/browser-observer/provision', 'POST', {
      scope,
      origin: origin || '',
      origin_confirmed: originConfirmed === true
    }).then(r => validateMutation(r.data, 'Browser observer provisioning'));
  }

  revokeBrowserObserver(subscriptionId) {
    return this.request('/api/browser-observer/revoke', 'POST', {
      subscription_id: subscriptionId
    }).then(r => validateMutation(r.data, 'Browser observer revocation'));
  }
}

function connectionErrorData(error) {
  return {
    code: error?.code || 'NETWORK_ERROR',
    message: error?.code === 'ECONNREFUSED' ? 'server refused the connection' : (error?.message || 'request failed')
  };
}

function startTui({
  port = 9494,
  adminSecret = '',
  token = '',
  stdin = process.stdin,
  stdout = process.stdout,
  pollIntervalMs = 1500,
  maxSnapshotAgeMs = 10000,
  maxInventoryAgeMs = inventoryPolicy().tuiMaxAgeMs,
  onExit = null,
  client: injectedClient = null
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

  const client = injectedClient || new TuiClient({ port, adminSecret, token });
  let currentData = null;
  let connection = { state: 'connecting', failures: 0, lastSuccessAt: 0, inFlight: false };
  let lastRenderedFrame = null;
  let renderQueued = false;
  let pollTimer = null;
  let pollInFlight = null;
  let pollAgain = false;
  let pollGeneration = 0;
  let snapshotGeneration = 0;
  let telemetryGeneration = 0;
  let pollAbort = null;
  let statusMsg = '';
  let statusTimer = null;
  let isInputMode = false;
  let showHelp = false;
  let helpScroll = 0;
  let showTools = false;
  let selectedTool = 0;
  let selectedToolName = null;
  let showAgents = false;
  let selectedAgent = 0;
  let selectedAgentId = null;
  let showBrowser = false;
  let browserState = { options: null, selectedTaskIds: [], selectedSubscription: 0, originDraft: '', originEdited: false, resultJson: null, jsonScroll: 0, loading: false, message: '' };
  let selectedBrowserTask = 0;
  let selectedBrowserSubscription = 0;
  let browserJsonScroll = 0;
  let browserPanelGeneration = 0;
  let browserRefreshFlight = null;
  let browserMutationInFlight = false;
  let browserConfirmation = null;
  let agentStatusRefreshInFlight = false;
  let mutationInFlight = false;
  let promptContext = null;
  let writeBlocked = false;
  let pendingOutput = null;
  let clearFrameTail = true;
  const monotonicNow = () => (typeof performance !== 'undefined' && typeof performance.now === 'function') ? performance.now() : Date.now();
  let inputPromptText = '';
  let inputBuffer = '';
  let inputCallback = null;

  function setStatus(msg, timeout = 3000) {
    if (exiting) return;
    statusMsg = msg;
    clearTimeout(statusTimer);
    if (timeout > 0) {
      statusTimer = setTimeout(() => {
        statusMsg = '';
        if (exiting) return;
        render();
      }, timeout);
    }
  }

  function clearBrowserResult() {
    browserJsonScroll = 0;
    browserState = { ...browserState, resultJson: null, jsonScroll: 0, message: '' };
  }

  function resetBrowserState(message = '') {
    browserPanelGeneration += 1;
    browserConfirmation = null;
    browserJsonScroll = 0;
    browserState = { options: null, selectedTaskIds: [], selectedSubscription: 0, originDraft: '', originEdited: false, resultJson: null, jsonScroll: 0, loading: false, message };
  }

  function browserTasks() {
    return Array.isArray(browserState.options?.tasks) ? browserState.options.tasks : [];
  }

  function browserSubscriptions() {
    return Array.isArray(browserState.options?.subscriptions) ? browserState.options.subscriptions.filter(item => !item.revoked_at) : [];
  }

  async function refreshBrowserOptions({ preserveResult = false } = {}) {
    if (browserRefreshFlight) return browserRefreshFlight;
    if (!preserveResult) clearBrowserResult();
    browserState = { ...browserState, loading: true, message: '' };
    render();
    const generation = browserPanelGeneration;
    const workspace = connection.workspace;
    const serverGeneration = connection.serverGeneration;
    browserRefreshFlight = (async () => {
      try {
        const options = await client.getBrowserObserverOptions();
        if (!showBrowser || generation !== browserPanelGeneration || workspace !== connection.workspace || serverGeneration !== connection.serverGeneration) return;
        const tasks = Array.isArray(options.tasks) ? options.tasks : [];
        const validIds = new Set(tasks.map(task => task.task_id).filter(Boolean));
        const selectedTaskIds = browserState.selectedTaskIds.filter(taskId => validIds.has(taskId));
        const originDraft = browserState.originEdited ? browserState.originDraft : (options.verified_origin || browserState.originDraft || '');
        const subscriptions = Array.isArray(options.subscriptions) ? options.subscriptions.filter(item => !item.revoked_at) : [];
        selectedBrowserTask = Math.max(0, Math.min(selectedBrowserTask, Math.max(0, tasks.length - 1)));
        selectedBrowserSubscription = Math.max(0, Math.min(selectedBrowserSubscription, Math.max(0, subscriptions.length - 1)));
        browserState = { ...browserState, options, selectedTaskIds, originDraft, loading: false, message: '' };
      } catch (error) {
        if (!showBrowser || generation !== browserPanelGeneration || workspace !== connection.workspace || serverGeneration !== connection.serverGeneration) return;
        resetBrowserState(`Browser setup refresh failed: ${error.message}. Any generated JSON was cleared; refresh and review before retrying.`);
      } finally {
        browserRefreshFlight = null;
        if (showBrowser && generation === browserPanelGeneration) render();
      }
    })();
    return browserRefreshFlight;
  }

  function closeBrowserPanel() {
    showBrowser = false;
    resetBrowserState();
    isInputMode = false;
    inputBuffer = '';
    inputCallback = null;
    render();
  }

  function beginBrowserConfirmation() {
    if (browserMutationInFlight) {
      browserState = { ...browserState, message: 'A browser operation is already in progress; wait for reconciliation.' };
      render();
      return;
    }
    const options = browserState.options || {};
    if (options.enabled !== true) {
      browserState = { ...browserState, message: 'Feed disabled; set the documented environment variables and restart first.' };
      render();
      return;
    }
    const taskIds = [...new Set(browserState.selectedTaskIds)];
    if (!taskIds.length) {
      browserState = { ...browserState, message: 'Select at least one exact retained task with Space.' };
      render();
      return;
    }
    if (!browserState.originDraft) {
      isInputMode = true;
      inputPromptText = 'Enter exact browser origin (or Esc to cancel)';
      inputBuffer = '';
      inputCallback = value => {
        const origin = value.trim();
        if (!origin) { isInputMode = false; inputCallback = null; render(); return; }
        browserState = { ...browserState, originDraft: origin, originEdited: true };
        isInputMode = false;
        inputCallback = null;
        beginBrowserConfirmation();
      };
      render();
      return;
    }
    browserConfirmation = {
      generation: browserPanelGeneration,
      workspace: connection.workspace,
      serverGeneration: connection.serverGeneration,
      serverId: options.server_id,
      workspaceId: options.workspace_id,
      projectRoot: options.project_root,
      origin: browserState.originDraft,
      originWasVerified: !browserState.originEdited && browserState.originDraft === options.verified_origin,
      taskIds
    };
    isInputMode = true;
    promptContext = { workspace: connection.workspace, serverGeneration: connection.serverGeneration };
    inputPromptText = `Type YES to provision exact tasks for ${browserState.originDraft}`;
    inputBuffer = '';
    inputCallback = async value => {
      isInputMode = false;
      inputBuffer = '';
      inputCallback = null;
      if (value.trim() !== 'YES') { browserState = { ...browserState, message: 'Provisioning cancelled.' }; render(); return; }
      const confirmation = browserConfirmation;
      browserConfirmation = null;
      if (!confirmation || confirmation.generation !== browserPanelGeneration || !showBrowser || !promptStillValid('browser')) { browserState = { ...browserState, message: 'Browser setup confirmation expired; refresh and review again.' }; render(); return; }
      try {
        const fresh = await client.getBrowserObserverOptions();
        const freshTasks = Array.isArray(fresh.tasks) ? fresh.tasks : [];
        const freshIds = freshTasks.map(task => task.task_id).filter(Boolean);
        const sameIds = freshIds.length === new Set(freshIds).size && confirmation.taskIds.every(taskId => freshIds.includes(taskId));
        const sameIdentity = fresh.enabled === true && fresh.server_id === confirmation.serverId && fresh.workspace_id === confirmation.workspaceId && fresh.project_root === confirmation.projectRoot;
        const originStillValid = confirmation.origin === browserState.originDraft && (!confirmation.originWasVerified || confirmation.origin === fresh.verified_origin);
        if (!sameIds || !sameIdentity || !originStillValid || confirmation.generation !== browserPanelGeneration || !showBrowser) {
          browserState = { ...browserState, message: 'Browser scope changed before provisioning; no action taken. Review the refreshed task IDs and origin.' };
          await refreshBrowserOptions();
          render();
          return;
        }
        const scope = { server_id: confirmation.serverId, workspace_id: confirmation.workspaceId, project_root: confirmation.projectRoot, task_ids: confirmation.taskIds };
        browserMutationInFlight = true;
        const mutationGeneration = browserPanelGeneration;
        try {
          const configuration = await client.provisionBrowserObserver(scope, confirmation.origin, true);
          if (mutationGeneration !== browserPanelGeneration || !showBrowser) return;
          browserJsonScroll = 0;
          browserState = { ...browserState, resultJson: JSON.stringify(configuration, null, 2), jsonScroll: 0, message: 'JSON generated. Press c to copy the complete unchanged configuration. Clipboard contents persist outside this panel; clear them when finished.' };
          await refreshBrowserOptions({ preserveResult: true });
        } finally {
          browserMutationInFlight = false;
        }
      } catch (error) {
        if (confirmation?.generation === browserPanelGeneration && showBrowser) {
          browserState = { ...browserState, message: `Provisioning response was not confirmed: ${error.message}. Refresh subscriptions and revoke any orphaned subscription explicitly; do not retry blindly.` };
          await refreshBrowserOptions();
        }
      }
      render();
    };
    render();
  }

  function beginBrowserRevoke() {
    if (browserMutationInFlight) {
      browserState = { ...browserState, message: 'A browser operation is already in progress; wait for reconciliation.' };
      render();
      return;
    }
    const subscription = browserSubscriptions()[selectedBrowserSubscription];
    if (!subscription?.subscription_id) {
      browserState = { ...browserState, message: 'No active subscription is selected.' };
      render();
      return;
    }
    const revokeGeneration = browserPanelGeneration;
    const revokeSubscriptionId = subscription.subscription_id;
    isInputMode = true;
    promptContext = { workspace: connection.workspace, serverGeneration: connection.serverGeneration };
    inputPromptText = `Type YES to revoke ${subscription.subscription_id}`;
    inputBuffer = '';
    inputCallback = async value => {
      isInputMode = false;
      inputBuffer = '';
      inputCallback = null;
      if (value.trim() !== 'YES') { browserState = { ...browserState, message: 'Revocation cancelled.' }; render(); return; }
      if (revokeGeneration !== browserPanelGeneration || !showBrowser || !promptStillValid('browser')) { browserState = { ...browserState, message: 'Revocation confirmation expired; refresh and review again.' }; render(); return; }
      try {
        const fresh = await client.getBrowserObserverOptions();
        const stillActive = (fresh.subscriptions || []).some(item => item.subscription_id === revokeSubscriptionId && !item.revoked_at);
        if (!stillActive) { browserState = { ...browserState, message: 'Subscription changed before revocation; no action taken.' }; await refreshBrowserOptions(); render(); return; }
        browserMutationInFlight = true;
        try {
          await client.revokeBrowserObserver(revokeSubscriptionId);
          if (revokeGeneration === browserPanelGeneration && showBrowser) {
            clearBrowserResult();
            await refreshBrowserOptions();
            browserState = { ...browserState, message: 'Subscription revoked; generated JSON cleared.' };
          }
        } finally {
          browserMutationInFlight = false;
        }
      } catch (error) {
        if (revokeGeneration === browserPanelGeneration && showBrowser) {
          browserState = { ...browserState, message: `Revocation response was not confirmed: ${error.message}. Refresh before retrying.` };
          await refreshBrowserOptions();
        }
      }
      render();
    };
    render();
  }

  function render() {
    if (renderQueued) return;
    renderQueued = true;
    setImmediate(() => {
      renderQueued = false;
      if (exiting) return;
      renderNow();
    });
  }

  function renderNow() {
    syncSelection();
    const width = stdout.columns || process.stdout.columns || 80;
    const height = stdout.rows || process.stdout.rows || 24;
    const promptDisplay = isInputMode ? `${inputPromptText}: ${inputBuffer}_` : '';
    const view = renderTuiView(currentData, width, height, statusMsg, promptDisplay, showHelp, showTools, selectedTool, showAgents, selectedAgent, connection, showBrowser, browserState, selectedBrowserTask, selectedBrowserSubscription, helpScroll);
    const frame = view.replace(/\n/g, '\r\n');
    if (frame === lastRenderedFrame) return;
    const initial = lastRenderedFrame === null;
    lastRenderedFrame = frame;
    const output = initial || clearFrameTail
      ? `${initial ? `${ESC}2J` : ''}${ESC}H${frame}${ESC}J`
      : `${ESC}H${frame}`;
    clearFrameTail = false;
    writeFrame(output);
  }

  function writeFrame(output) {
    if (writeBlocked) {
      pendingOutput = output;
      return;
    }
    if (!stdout.write(output)) {
      writeBlocked = true;
      pendingOutput = null;
      logEvent('debug', 'tui_render_backpressure', { frame_bytes: Buffer.byteLength(output) });
      if (typeof stdout.once === 'function') stdout.once('drain', flushPendingFrame);
    }
  }

  function flushPendingFrame() {
    writeBlocked = false;
    const output = pendingOutput;
    pendingOutput = null;
    if (output) writeFrame(output);
  }

  function syncSelection() {
    const tools = Array.isArray(currentData?.tools) ? currentData.tools : [];
    if (selectedToolName) {
      const index = tools.findIndex(tool => tool.name === selectedToolName);
      if (index >= 0) selectedTool = index;
      else selectedTool = tools.length ? 0 : -1;
    } else if (tools.length && selectedTool < 0) {
      selectedTool = 0;
      selectedToolName = tools[0].name;
    } else if (selectedTool >= tools.length) selectedTool = tools.length ? 0 : -1;
    const panes = Array.isArray(currentData?.zellij?.panes) ? currentData.zellij.panes : [];
    if (selectedAgentId) {
      const index = panes.findIndex(pane => pane.agentId === selectedAgentId);
      selectedAgent = index;
    } else if (panes.length) {
      selectedAgent = Math.max(0, Math.min(selectedAgent, panes.length - 1));
      selectedAgentId = panes[selectedAgent]?.agentId || null;
    } else {
      selectedAgent = -1;
    }
  }

  async function poll({ authoritative = false } = {}) {
    if (exiting) return currentData;
    if (pollInFlight) {
      pollAgain = true;
      return pollInFlight;
    }
    const generation = pollGeneration;
    pollAbort = new AbortController();
    connection.inFlight = true;
    pollInFlight = (async () => {
      const startedAt = Date.now();
      try {
        const next = await client.request('/api/dashboard', 'GET', null, { signal: pollAbort.signal }).then(r => validateDashboardSnapshot(r.data));
        if (!exiting && generation === pollGeneration) {
          const priorWorkspace = connection.workspace;
          const priorServerGeneration = connection.serverGeneration;
          const receivedMonotonic = monotonicNow();
          snapshotGeneration++;
          telemetryGeneration = snapshotGeneration;
          currentData = Object.freeze({ ...next, _snapshotGeneration: snapshotGeneration });
          connection = { ...connection, state: 'online', failures: 0, lastSuccessAt: Date.now(), lastSuccessMonotonic: receivedMonotonic, inventoryBaseAgeMs: Number(next.zellij?.inventory?.ageMs) || 0, inventoryReceivedMonotonic: receivedMonotonic, lastError: null, inFlight: false, workspace: next.project, serverGeneration: next.serverGeneration || next.processGeneration || null };
          if (browserState.resultJson && ((priorWorkspace && priorWorkspace !== next.project) || (priorServerGeneration && priorServerGeneration !== connection.serverGeneration))) {
            clearBrowserResult();
            resetBrowserState('Browser setup cleared after the active project/server changed.');
          }
          syncSelection();
          if (statusMsg && statusMsg.includes('Server offline')) statusMsg = '';
          logEvent('debug', 'tui_poll', { outcome: 'online', duration_ms: Date.now() - startedAt, failures: 0, generation });
        }
      } catch (e) {
        if (e.code === 'ABORT_ERR' || exiting) return currentData;
        const failures = connection.failures + 1;
        const errorInfo = connectionErrorData(e);
        if (generation === pollGeneration) {
          connection = { ...connection, state: e.code === 'UNAUTHORIZED' ? 'unauthorized' : (failures >= 3 ? 'offline' : 'degraded'), failures, lastError: errorInfo, inFlight: false };
          if (e.code === 'ECONNREFUSED' && !statusMsg) statusMsg = `${YELLOW}Server offline at 127.0.0.1:${port}; retaining last verified data.${RESET}`;
          logEvent('debug', 'tui_poll', { outcome: connection.state, duration_ms: Date.now() - startedAt, failures, error_code: errorInfo.code, generation });
        }
      } finally {
        if (generation === pollGeneration) connection = { ...connection, inFlight: false };
      }
      render();
      refreshAgentStatuses();
      return currentData;
    })();
    try { return await pollInFlight; } finally {
      pollInFlight = null;
      pollAbort = null;
      if (!exiting) {
        const delay = connection.failures ? Math.min(15000, pollIntervalMs * (2 ** Math.min(connection.failures - 1, 3))) : pollIntervalMs;
        clearTimeout(pollTimer);
        pollTimer = setTimeout(() => poll(), delay);
        if (pollAgain) {
          pollAgain = false;
          poll({ authoritative }).catch(() => {});
        }
      }
    }
  }

  async function refreshAfterMutation() {
    if (exiting) return currentData;
    pollGeneration++;
    if (pollAbort) pollAbort.abort();
    if (pollInFlight) await pollInFlight.catch(() => {});
    return poll({ authoritative: true });
  }

  function hasFreshSnapshot() {
    return !exiting && !mutationInFlight && connection.state === 'online' && currentData?.status === 'online' && currentData?._snapshotGeneration === snapshotGeneration && monotonicNow() - (connection.lastSuccessMonotonic || 0) <= maxSnapshotAgeMs && Boolean(connection.workspace) && Boolean(connection.serverGeneration);
  }

  function requireFreshSnapshot(action, { inventory = false } = {}) {
    const inventoryAge = (connection.inventoryBaseAgeMs || 0) + (monotonicNow() - (connection.inventoryReceivedMonotonic || 0));
    const inventoryFresh = currentData?.zellij?.inventory?.state === 'complete' && inventoryAge <= maxInventoryAgeMs;
    if (hasFreshSnapshot() && (!inventory || inventoryFresh)) return true;
    const reason = !hasFreshSnapshot() ? 'server_snapshot_unavailable_or_stale'
      : currentData?.zellij?.inventory?.state !== 'complete' ? 'inventory_incomplete' : 'inventory_stale';
    logEvent('warn', 'tui_action_blocked', {
      action, reason, connection_state: connection.state,
      inventory_state: currentData?.zellij?.inventory?.state || 'unknown',
      inventory_age_ms: Number.isFinite(inventoryAge) ? Math.round(inventoryAge) : null
    });
    setStatus(`${action} blocked: ${reason}; wait for a fresh snapshot`, 0);
    render();
    return false;
  }

  async function runMutation(action, operation) {
    if (mutationInFlight) {
      setStatus(`${action} already in progress; wait for reconciliation`, 2500);
      render();
      return null;
    }
    mutationInFlight = true;
    pollGeneration++;
    pollAgain = false;
    if (pollAbort) pollAbort.abort();
    if (pollInFlight) await pollInFlight.catch(() => {});
    try {
      return await operation();
    } catch (error) {
      // A timeout or connection loss leaves POST delivery ambiguous. Keep the
      // last data for display, but invalidate it for every consequential action.
      snapshotGeneration++;
      connection = { ...connection, state: 'degraded', lastError: connectionErrorData(error) };
      throw error;
    } finally {
      mutationInFlight = false;
    }
  }

  async function refreshAgentStatuses() {
    if (agentStatusRefreshInFlight || !showAgents || !currentData?.zellij?.available) return;
    agentStatusRefreshInFlight = true;
    const generation = snapshotGeneration;
    const workspace = connection.workspace;
    const serverGeneration = connection.serverGeneration;
    try {
      const statusData = await client.getAgentStatuses();
      if (exiting || generation !== snapshotGeneration || workspace !== connection.workspace || serverGeneration !== connection.serverGeneration) return;
      const telemetryFields = ['status', 'accepts_input', 'input_mode', 'input_readiness', 'submission_modes', 'selected_submission_mode', 'confidence', 'detector', 'signals', 'foreground_input_ready', 'background_working', 'input_safety', 'codex_model_prompt', 'codex_model_prompt_action', 'observed_at', 'error'];
      const byId = new Map((statusData.agents || []).filter(agent => agent && typeof agent.agent_id === 'string').map(agent => [agent.agent_id, Object.fromEntries(telemetryFields.filter(field => Object.prototype.hasOwnProperty.call(agent, field)).map(field => [field, agent[field]]))]));
      if (currentData?.zellij) {
        const telemetry = new Map([...byId.entries()].map(([id, value]) => [id, { ...value, telemetry_generation: generation, telemetry_age_ms: 0 }]));
        currentData = Object.freeze({ ...currentData, zellij: { ...currentData.zellij, panes: (currentData.zellij.panes || []).map(pane => ({
          ...pane,
          ...(telemetry.get(pane.agentId) || {})
        })) } });
        render();
      }
    } catch {} finally {
      agentStatusRefreshInFlight = false;
    }
  }

  // Terminal setup
  if (stdin.isTTY && typeof stdin.setRawMode === 'function') {
    stdin.setRawMode(true);
    stdin.resume();
    stdin.setEncoding('utf8');
  }

  stdout.write(`${ESC}?1049h${ESC}?25l`);

  let resizeTimer = null;
  let exiting = false;
  function handleResize() {
    clearTimeout(resizeTimer);
    clearFrameTail = true;
    lastRenderedFrame = null;
    resizeTimer = setTimeout(() => {
      render();
    }, 50);
  }

  function cleanupAndExit() {
    if (exiting) return;
    exiting = true;
    clearTimeout(pollTimer);
    clearTimeout(statusTimer);
    pollGeneration++;
    if (pollAbort) pollAbort.abort();
    clearTimeout(resizeTimer);
    process.removeListener('SIGWINCH', handleResize);
    process.removeListener('SIGINT', cleanupAndExit);
    process.removeListener('SIGTERM', cleanupAndExit);
    if (typeof stdout.removeListener === 'function') {
      stdout.removeListener('resize', handleResize);
    }
    if (typeof stdin.removeListener === 'function') stdin.removeListener('data', handleInputData);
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

  function promptStillValid(kind, target = null) {
    if (!promptContext || promptContext.workspace !== connection.workspace || promptContext.serverGeneration !== connection.serverGeneration || !hasFreshSnapshot()) return false;
    if (kind === 'job') return Boolean(currentData?.jobs?.some(job => job.id === target));
    return true;
  }

  process.on('SIGINT', cleanupAndExit);
  process.on('SIGTERM', cleanupAndExit);

  poll();

  if (typeof stdout.on === 'function') {
    stdout.on('resize', handleResize);
  }
  process.on('SIGWINCH', handleResize);

  let inputQueue = '';
  let inputProcessing = false;

  function handleInputData(chunk) {
    if (exiting) return;
    inputQueue += chunk.toString('utf8');
    if (inputProcessing) return;
    inputProcessing = true;
    processInputQueue().catch(error => {
      inputProcessing = false;
      setStatus(`Input error: ${error.message}`);
      render();
    });
  }
  stdin.on('data', handleInputData);

  async function processInputQueue() {
    try {
      while (inputQueue.length) {
        const str = inputQueue;
        inputQueue = '';
        syncSelection();
        for (let pos = 0; pos < str.length; pos++) {
      const sequence = str.slice(pos, pos + 3);
      if (!isInputMode && (showTools || showAgents || showBrowser) && (sequence === '\u001b[A' || sequence === '\u001b[B')) {
        if (showTools) {
          selectedTool = Math.max(0, Math.min((currentData?.tools?.length || 1) - 1, selectedTool + (sequence === '\u001b[A' ? -1 : 1)));
          selectedToolName = currentData?.tools?.[selectedTool]?.name || selectedToolName;
        } else if (showAgents) {
          selectedAgent = Math.max(0, Math.min((currentData?.zellij?.panes?.length || 1) - 1, selectedAgent + (sequence === '\u001b[A' ? -1 : 1)));
          selectedAgentId = currentData?.zellij?.panes?.[selectedAgent]?.agentId || selectedAgentId;
        } else {
          selectedBrowserTask = Math.max(0, Math.min(Math.max(0, browserTasks().length - 1), selectedBrowserTask + (sequence === '\u001b[A' ? -1 : 1)));
        }
        pos += 2;
        render();
        continue;
      }
      const char = str[pos];
      if (showBrowser && !isInputMode) {
        const tasks = browserTasks();
        const subscriptions = browserSubscriptions();
        if (char === 'e' || char === 'E' || char === '\u001b' || char === 'q' || char === 'Q') {
          closeBrowserPanel();
          continue;
        }
        if (char === 'j' || char === 'J' || char === 'k' || char === 'K') {
          selectedBrowserTask = Math.max(0, Math.min(Math.max(0, tasks.length - 1), selectedBrowserTask + (char.toLowerCase() === 'j' ? 1 : -1)));
          render();
          continue;
        }
        if (char === '[' || char === ']') {
          selectedBrowserSubscription = Math.max(0, Math.min(Math.max(0, subscriptions.length - 1), selectedBrowserSubscription + (char === ']' ? 1 : -1)));
          render();
          continue;
        }
        if (char === 'u' || char === 'U' || char === 'd' || char === 'D') {
          browserJsonScroll = Math.max(0, browserJsonScroll + (char.toLowerCase() === 'd' ? 1 : -1));
          browserState = { ...browserState, jsonScroll: browserJsonScroll };
          render();
          continue;
        }
        if (char === ' ') {
          if (tasks[selectedBrowserTask]) {
            const taskId = tasks[selectedBrowserTask]?.task_id;
            const selected = new Set(browserState.selectedTaskIds);
            if (selected.has(taskId)) selected.delete(taskId); else if (taskId) selected.add(taskId);
            browserState = { ...browserState, selectedTaskIds: [...selected], message: '' };
          }
          render();
          continue;
        }
        if (char === 'r' || char === 'R') {
          await refreshBrowserOptions();
          continue;
        }
        if (char === 'o' || char === 'O') {
          isInputMode = true;
          inputPromptText = 'Enter exact browser origin (or Esc to cancel)';
          inputBuffer = browserState.originDraft || '';
          inputCallback = value => {
            browserState = { ...browserState, originDraft: value.trim(), originEdited: true, message: '' };
            isInputMode = false;
            inputBuffer = '';
            inputCallback = null;
            render();
          };
          render();
          continue;
        }
        if (char === 'p' || char === 'P') {
          beginBrowserConfirmation();
          continue;
        }
        if (char === 'c' || char === 'C') {
          if (browserState.resultJson) {
            copyToClipboard(browserState.resultJson, stdout);
            browserState = { ...browserState, message: 'Copied the complete browser configuration JSON.' };
          } else browserState = { ...browserState, message: 'Generate the configuration first with p.' };
          render();
          continue;
        }
        if (char === 'v' || char === 'V') {
          beginBrowserRevoke();
          continue;
        }
        continue;
      }
      if (isInputMode) {
        if (char === '\r' || char === '\n') {
          const val = inputBuffer;
          isInputMode = false;
          inputBuffer = '';
          const callback = inputCallback;
          inputCallback = null;
          if (callback) callback(val);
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

      // Help mode owns the keyboard: close keys return to the dashboard,
      // scroll/page keys move the bounded window, Ctrl+C still quits, and
      // every other key is swallowed so no unrelated key can mutate real
      // settings while the overlay is open.
      if (showHelp && !isInputMode) {
        const helpSeq = str.slice(pos, pos + 3);
        const helpView = helpViewport(stdout.rows || process.stdout.rows || 24);
        if (helpSeq === '\u001b[A') { helpScroll = Math.max(0, helpScroll - 1); pos += 2; render(); continue; }
        if (helpSeq === '\u001b[B') { helpScroll = Math.min(helpView.maxScroll, helpScroll + 1); pos += 2; render(); continue; }
        if (char === '?' || char === '\u001b' || char === 'q' || char === 'Q' || char === '\r' || char === '\n') {
          showHelp = false;
          helpScroll = 0;
          render();
          continue;
        }
        if (char === 'j' || char === 'J') { helpScroll = Math.min(helpView.maxScroll, helpScroll + 1); render(); continue; }
        if (char === 'k' || char === 'K') { helpScroll = Math.max(0, helpScroll - 1); render(); continue; }
        if (char === 'd') { helpScroll = Math.min(helpView.maxScroll, helpScroll + helpView.contentRows); render(); continue; }
        if (char === 'u') { helpScroll = Math.max(0, helpScroll - helpView.contentRows); render(); continue; }
        if (char === '\u0003') { cleanupAndExit(); continue; }
        render();
        continue;
      }

      if (showTools) {
        const tools = Array.isArray(currentData?.tools) ? currentData.tools : [];
        if (char === 'o' || char === 'O' || char === '\u001b' || char === 'q' || char === 'Q') {
          showTools = false;
          render();
          continue;
        }
        if (char === 'j' || char === 'J' || char === 'k' || char === 'K') {
          selectedTool = Math.max(0, Math.min(Math.max(0, tools.length - 1), selectedTool + (char.toLowerCase() === 'j' ? 1 : -1)));
          selectedToolName = tools[selectedTool]?.name || selectedToolName;
          render();
          continue;
        }
        if (char === ' ' || char === '\r' || char === '\n') {
          syncSelection();
          const tool = selectedToolName ? tools.find(item => item.name === selectedToolName) : null;
          if (tool && requireFreshSnapshot('Tool changes')) {
            const freshTools = Array.isArray(currentData?.tools) ? currentData.tools : [];
            const freshTool = freshTools.find(item => item.name === tool.name);
            if (!freshTool) { setStatus('Selected tool disappeared; refresh the panel'); render(); continue; }
            const disabledTools = freshTools
              .filter(item => item.name === freshTool.name ? freshTool.enabled : !item.enabled)
              .map(item => item.name)
              .filter((name, index, names) => names.indexOf(name) === index);
            try {
              await runMutation('Tool changes', async () => {
                await client.setSettings({ disabledTools: [...new Set(disabledTools)] });
                setStatus(`${freshTool.name} ${freshTool.enabled ? 'disabled' : 'enabled'}`);
                await refreshAfterMutation();
              });
            } catch (err) {
              setStatus(`Tool update failed: ${err.message}`);
              render();
            }
          }
          continue;
        }
        continue;
      }

      if (showAgents) {
        const panes = Array.isArray(currentData?.zellij?.panes) ? currentData.zellij.panes : [];
        if (char === 'a' || char === 'A' || char === '\u001b' || char === 'q' || char === 'Q') {
          showAgents = false;
          render();
          continue;
        }
        if (char === 'j' || char === 'J' || char === 'k' || char === 'K') {
          selectedAgent = Math.max(0, Math.min(Math.max(0, panes.length - 1), selectedAgent + (char.toLowerCase() === 'j' ? 1 : -1)));
          selectedAgentId = panes[selectedAgent]?.agentId || selectedAgentId;
          render();
          continue;
        }
        if (char === 'p' || char === 'P') {
          const policies = ['disabled', 'manual', '1', '2', '3'];
          const current = String(currentData?.codexModelPromptPolicy || '2');
          const next = policies[(policies.indexOf(current) + 1) % policies.length];
          try {
            await runMutation('Codex prompt policy', async () => {
              await client.setSettings({ codexModelPromptPolicy: next });
              setStatus(`Codex model prompt policy: ${next}`);
              await refreshAfterMutation();
            });
          } catch (err) {
            setStatus(`Policy update failed: ${err.message}`);
            render();
          }
          continue;
        }
        if (char === 'r' || char === 'R') {
          try {
            await runMutation('Remembered agent policy', async () => {
              const next = currentData?.rememberEnabledAgents !== true;
              await client.setSettings({ rememberEnabledAgents: next });
              setStatus(next ? 'Remembered agents enabled for this workspace' : 'Remembered agents disabled and revoked for this workspace');
              await refreshAfterMutation();
            });
          } catch (err) {
            setStatus(`Remembered agent policy failed: ${err.message}`);
            render();
          }
          continue;
        }
        if (char === 'f' || char === 'F') {
          try {
            await runMutation('Forget pending agents', async () => {
              await client.setSettings({ forgetRememberedAgents: true });
              setStatus('Pending remembered agents forgotten for this workspace');
              await refreshAfterMutation();
            });
          } catch (err) {
            setStatus(`Could not forget pending agents: ${err.message}`);
            render();
          }
          continue;
        }
        if (char === 'x' || char === 'X') {
          if (!requireFreshSnapshot('Disable all agents')) continue;
          try {
            await runMutation('Disable all agents', async () => {
              const restore = currentData?.enablementRestore || {};
              await client.setSettings({
                enabledAgents: [],
                rememberEnabledAgents: false,
                forgetRememberedAgents: true,
                ...(restore.installation_id ? { rememberedInstallationId: restore.installation_id } : {}),
                ...(restore.workspace_id ? { rememberedWorkspaceId: restore.workspace_id } : {}),
                ...(typeof restore.revision === 'number' ? { rememberedRevision: restore.revision } : {})
              });
              setStatus('All agents disabled and remembered workspace grants revoked');
              await refreshAfterMutation();
            });
          } catch (err) {
            setStatus(`Could not disable all agents: ${err.message}`);
            render();
          }
          continue;
        }
        if (char === 'b' || char === 'B') {
          if (!requireFreshSnapshot('Rebind agent', { inventory: true })) continue;
          syncSelection();
          const pane = selectedAgentId ? panes.find(item => item.agentId === selectedAgentId) : null;
          if (!pane) {
            setStatus('Select a target agent pane before rebinding');
            render();
            continue;
          }
          try {
            await runMutation('Rebind agent', async () => {
              const restore = currentData?.enablementRestore || {};
              const nextEnabled = [...new Set([...panes.filter(p => p.enabled).map(p => p.agentId), pane.agentId])];
              await client.setSettings({
                enabledAgents: nextEnabled,
                ...(restore.installation_id ? { rememberedInstallationId: restore.installation_id } : {}),
                ...(restore.workspace_id ? { rememberedWorkspaceId: restore.workspace_id } : {}),
                ...(typeof restore.revision === 'number' ? { rememberedRevision: restore.revision } : {})
              });
              setStatus(`Rebound ${pane.agentId}`);
              await refreshAfterMutation();
            });
          } catch (err) {
            setStatus(`Could not rebind agent: ${err.message}`);
            render();
          }
          continue;
        }
        if (char === 'm' || char === 'M') {
          syncSelection();
          const pane = selectedAgentId ? panes.find(item => item.agentId === selectedAgentId) : null;
          if (!pane?.enabled) {
            setStatus('Model prompt action requires an enabled agent');
            render();
            continue;
          }
          if (currentData?.readOnly) {
            setStatus('Model prompt action is unavailable in read-only mode');
            render();
            continue;
          }
          try {
            const status = await client.getAgentStatuses(pane.agentId);
            const current = status?.agents?.[0];
            const candidate = current?.codex_model_prompt;
            if (candidate?.state !== 'recognized_candidate') throw new Error('No complete active Codex model-selection menu is confirmed');
            const policy = String(currentData?.codexModelPromptPolicy || '2');
            if (!['1', '2', '3'].includes(policy)) throw new Error(`Policy ${policy} requires manual handling`);
            isInputMode = true;
            promptContext = { workspace: connection.workspace, serverGeneration: connection.serverGeneration };
            inputPromptText = `Verify Codex UI; type YES to select option ${policy} for ${candidate.model}`;
            inputBuffer = '';
            inputCallback = async value => {
              if (value.trim() !== 'YES') { setStatus('Model prompt action cancelled'); render(); return; }
              if (!promptStillValid('project')) { setStatus('Prompt confirmation expired; no action taken'); render(); return; }
              try {
                await runMutation('Codex model prompt action', async () => {
                  const freshStatus = await client.getAgentStatuses(pane.agentId);
                  const fresh = freshStatus?.agents?.[0]?.codex_model_prompt;
                  if (fresh?.state !== 'recognized_candidate' || fresh.occurrence_fingerprint !== candidate.occurrence_fingerprint || fresh.model !== candidate.model) {
                    throw new Error('The confirmed menu changed; no action taken');
                  }
                  const result = await client.resolveCodexModelPrompt(
                    pane.agentId,
                    candidate.occurrence_fingerprint,
                    candidate.model,
                    policy
                  );
                  setStatus(`Model prompt ${result.result.state}; menu removed, model change unverified`);
                  await refreshAfterMutation();
                });
              } catch (err) {
                setStatus(`Model prompt action stopped: ${err.message}`);
                render();
              }
            };
            render();
          } catch (err) {
            setStatus(`Model prompt action unavailable: ${err.message}`);
            render();
          }
          continue;
        }
        if (char === ' ' || char === '\r' || char === '\n') {
          syncSelection();
          const pane = selectedAgentId ? panes.find(item => item.agentId === selectedAgentId) : null;
          if (pane && requireFreshSnapshot('Agent changes', { inventory: true })) {
            const freshPanes = currentData?.zellij?.panes || [];
            const freshPane = freshPanes.find(item => item.agentId === pane.agentId);
            if (!freshPane) { setStatus('Selected agent disappeared; refresh the panel'); render(); continue; }
            const enabledAgents = freshPanes.filter(item => item.enabled).map(item => item.agentId);
            if (freshPane.enabled) {
              const at = enabledAgents.indexOf(pane.agentId);
              if (at >= 0) enabledAgents.splice(at, 1);
            } else {
              enabledAgents.push(pane.agentId);
            }
            try {
              await runMutation('Agent changes', async () => {
                logEvent('info', 'tui_agent_toggle_requested', { agent_id: freshPane.agentId, enabled: !freshPane.enabled });
                const result = await client.setSettings({ enabledAgents: [...new Set(enabledAgents)] });
                if (!Array.isArray(result.enabledAgents) || result.enabledAgents.includes(freshPane.agentId) !== !freshPane.enabled) {
                  const error = new Error('server did not confirm the requested selection');
                  error.code = 'SELECTION_NOT_CONFIRMED';
                  throw error;
                }
                logEvent('info', 'tui_agent_toggle_confirmed', { agent_id: freshPane.agentId, enabled: !freshPane.enabled });
                setStatus(`${freshPane.label || freshPane.agentId} ${freshPane.enabled ? 'disabled' : 'enabled as agent'}`, 6000);
                await refreshAfterMutation();
              });
            } catch (err) {
              logEvent('warn', 'tui_agent_toggle_failed', {
                agent_id: freshPane.agentId, code: /^[A-Z0-9_]{1,80}$/.test(String(err.code || '')) ? err.code : 'UNKNOWN',
                http_status: Number.isInteger(err.status) ? err.status : null
              });
              setStatus(`Agent update failed: ${err.message}`, 0);
              render();
            }
          }
          continue;
        }
        continue;
      }

      // Normal hotkey mode
      switch (char) {
        case 'o':
        case 'O':
          showTools = true;
          selectedTool = Math.max(0, Math.min(selectedTool, (currentData?.tools?.length || 1) - 1));
          selectedToolName = currentData?.tools?.[selectedTool]?.name || null;
          render();
          break;
        case 'a':
        case 'A':
          if (currentData?.zellij?.available) {
            showAgents = true;
            selectedAgent = Math.max(0, Math.min(selectedAgent, (currentData.zellij.panes?.length || 1) - 1));
            selectedAgentId = currentData.zellij.panes?.[selectedAgent]?.agentId || null;
            await poll();
          } else {
            setStatus('Zellij is unavailable');
            render();
          }
          break;
        case '?':
          showHelp = !showHelp;
          if (showHelp) helpScroll = 0;
          render();
          break;

        case 'q':
        case 'Q':
        case '\u0003': // Ctrl+C
          cleanupAndExit();
          return;

        case 'r':
        case 'R':
          if (requireFreshSnapshot('Read-only changes')) {
            const next = !currentData.readOnly;
            await runMutation('Read-only changes', async () => {
              await client.setSettings({ readOnly: next });
              setStatus(`Read-only mode ${next ? 'enabled' : 'disabled'}`);
              await refreshAfterMutation();
            });
          } else {
            setStatus('Server is offline');
            render();
          }
          break;

        case 's':
        case 'S':
          if (requireFreshSnapshot('Shell changes')) {
            const next = !currentData.disableShell;
            await runMutation('Shell changes', async () => {
              await client.setSettings({ disableShell: next });
              setStatus(`Shell ${!next ? 'enabled' : 'blocked'}`);
              await refreshAfterMutation();
            });
          } else {
            setStatus('Server is offline');
            render();
          }
          break;

        case 'j':
        case 'J':
          if (requireFreshSnapshot('Jail changes')) {
            const next = !currentData.skipJail;
            await runMutation('Jail changes', async () => {
              await client.setSettings({ skipJail: next });
              setStatus(`Folder jail ${!next ? 'active' : 'disabled (DANGEROUS)'}`);
              await refreshAfterMutation();
            });
          } else {
            setStatus('Server is offline');
            render();
          }
          break;

        case 'u':
        case 'U':
          if (!requireFreshSnapshot('Unknown-readiness fallback changes')) break;
          if (typeof currentData.allowUnknownReadiness !== 'boolean') {
            setStatus('Unknown-readiness policy unavailable on this server');
            render();
            break;
          }
          await runMutation('Unknown-readiness fallback changes', async () => {
            const next = !currentData.allowUnknownReadiness;
            await client.setSettings({ allowUnknownReadiness: next });
            const refreshed = await refreshAfterMutation();
            if (connection.state === 'online' && refreshed?.allowUnknownReadiness === next) {
              setStatus(`Unknown-readiness fallback ${next ? 'enabled (per-call opt-in still required)' : 'disabled'}`);
            } else {
              setStatus('Unknown-readiness policy update not verified; check server status');
            }
            render();
          });
          break;

        case 'g':
        case 'G':
          if (currentData && currentData.status === 'online') {
            const next = !currentData.gitCommitEnabled;
            await client.setSettings({ gitCommitEnabled: next });
            setStatus(`Safe local Git commits ${next ? 'enabled' : 'disabled'}`);
            await poll();
          } else {
            setStatus('Server is offline');
            render();
          }
          break;

        case 't':
        case 'T':
          if (requireFreshSnapshot('Tunnel changes')) {
            const modes = ['cloudflare', 'funnel', 'none'];
            const idx = modes.indexOf(currentData.tunnelMode || 'cloudflare');
            const nextMode = modes[(idx + 1) % modes.length];
            setStatus(`Switching tunnel to ${nextMode}...`, 0);
            render();
            // Tunnel startup/teardown can involve an external process and may
            // take longer than the interactive input deadline. Keep the TUI
            // responsive so the next command is not stranded in inputQueue.
            (async () => {
              await client.setTunnel(nextMode);
              setStatus(`Tunnel mode set to ${nextMode}`);
              await refreshAfterMutation();
            })().catch(error => setStatus(`Tunnel change failed: ${error.message}`));
          } else {
            setStatus('Server is offline');
            render();
          }
          break;

        case 'v':
        case 'V':
          if (requireFreshSnapshot('Preview setting')) {
            const next = currentData.showToolArgumentPreviews === false;
            await runMutation('Preview setting', async () => {
              await client.setSettings({ showToolArgumentPreviews: next });
              setStatus(`Tool argument previews ${next ? 'shown' : 'hidden'}`);
              await refreshAfterMutation();
            });
          }
          break;

        case 'p':
        case 'P': {
          if (!requireFreshSnapshot('Project changes')) break;
          const recents = currentData?.recentProjects || [];
          let promptText = 'Enter project path';
          if (recents.length > 1) {
            promptText += ` (or 1-${recents.length} for recent)`;
          }
          isInputMode = true;
          promptContext = { workspace: connection.workspace, serverGeneration: connection.serverGeneration };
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
            if (!promptStillValid('project')) { setStatus('Project prompt expired; refresh before submitting'); render(); return; }
            try {
              await runMutation('Project changes', async () => {
                const res = await client.setProject(target);
                if (res.success) {
                  showBrowser = false;
                  clearBrowserResult();
                  setStatus(`Project set to: ${res.project}`);
                }
                else setStatus(`Error: ${res.error || 'Failed to set project'}`);
                await refreshAfterMutation();
              });
            } catch (e) {
              const msg = e.code === 'ECONNREFUSED' ? `Server offline at 127.0.0.1:${port}` : e.message;
              setStatus(`Error: ${msg}`);
            }
          };
          render();
          break;
        }

        case 'c':
        case 'C': {
          if (!requireFreshSnapshot('Copying the MCP link')) break;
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
          if (!requireFreshSnapshot('Folder changes')) break;
          setStatus('Opening native folder picker...');
          render();
          (async () => {
            try {
              await runMutation('Folder changes', async () => {
                try {
                  const res = await client.pickFolder();
                  if (res?.success) setStatus(`Selected: ${res.project}`);
                  else if (res?.status === 'cancelled') setStatus('Folder selection cancelled');
                  else setStatus(`Picker error: ${res?.error || 'failed'}`);
                } finally {
                  await refreshAfterMutation();
                }
              });
            } catch (err) {
              setStatus(`Picker error: ${err.message}`);
            }
          })().catch(err => setStatus(`Picker error: ${err.message}`));
          break;

        case 'e':
        case 'E':
          if (!requireFreshSnapshot('Browser setup')) break;
          showBrowser = true;
          selectedBrowserTask = 0;
          selectedBrowserSubscription = 0;
          browserJsonScroll = 0;
          resetBrowserState();
          render();
          await refreshBrowserOptions();
          break;

        case 'k':
        case 'K':
          if (requireFreshSnapshot('Job changes') && currentData.jobs && currentData.jobs.length > 0) {
            const defaultJob = currentData.jobs[0].id;
            isInputMode = true;
            promptContext = { workspace: connection.workspace, serverGeneration: connection.serverGeneration };
            inputPromptText = `Enter Job ID to stop (default: ${defaultJob})`;
            inputBuffer = '';
            inputCallback = async (jobId) => {
              const target = jobId.trim() || defaultJob;
              if (!promptStillValid('job', target)) { setStatus('Job prompt expired or target changed; refresh before submitting'); render(); return; }
              try {
                await runMutation('Job changes', async () => {
                  const res = await client.stopJob(target);
                  if (res.success) setStatus(`Stopped job: ${target}`);
                  else setStatus(`Error: ${res.error || 'Failed to stop job'}`);
                  await refreshAfterMutation();
                });
              } catch (e) {
                setStatus(`Error stopping job: ${e.message}`);
              }
            };
            render();
          } else {
            setStatus('No active jobs to stop');
            render();
          }
          break;
      }
        }
      }
    } finally {
      inputProcessing = false;
    }
  }

  return {
    client,
    poll,
    render,
    stop: cleanupAndExit,
    getData: () => currentData,
    getStatusMsg: () => statusMsg,
    isInputMode: () => isInputMode,
    isInputProcessing: () => inputProcessing,
    isHelpMode: () => showHelp,
    getHelpScroll: () => helpScroll,
    helpViewport,
    isToolsMode: () => showTools,
    isAgentsMode: () => showAgents
  };
}

module.exports = {
  renderTuiView,
  renderActivityRow,
  helpViewport,
  HELP_ENTRY_COUNT,
  TuiClient,
  startTui,
  stripAnsi,
  stringWidth,
  charWidth,
  copyToClipboard
};
