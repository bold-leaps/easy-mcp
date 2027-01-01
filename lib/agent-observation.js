'use strict';

const crypto = require('crypto');
const { classifyCodexModelPrompt } = require('./codex-model-prompt');
const { detect413Fault } = require('./context-recovery');
const { write: logEvent } = require('./logger');

const STATUS_SCREEN_LINES = 120;
const UNKNOWN_READINESS_ADAPTERS = new Set(['codex', 'pi', 'pig', 'antigravity']);
const UNKNOWN_READINESS_BLOCKED_SIGNALS = new Set([
  'active_work_footer', 'progress_text', 'spinner_title', 'background_work_marker',
  'explicit_compaction_text', 'codex_model_selection_candidate', 'user_draft_present',
  'interactive_permission_menu'
]);

function fingerprint(text) {
  return crypto.createHash('sha1').update(String(text || '')).digest('hex');
}

function activeRegion(text) {
  const lines = String(text || '').replace(/\r/g, '').split('\n');
  return lines.slice(-STATUS_SCREEN_LINES).join('\n');
}

function identifyClient(pane, screen = '') {
  if (pane.processIdentity?.family) return { family: pane.processIdentity.family, identity: 'verified_process' };
  const command = String(pane.command || '').trim().toLowerCase();
  const shell = /^(?:bash|sh|zsh|fish|node|npm|pnpm|yarn|)$/.test(command);
  if (!shell) {
    if (/\b(?:antigravity|agy)\b/.test(command)) return { family: 'antigravity', identity: 'pane_command' };
    if (/\bcodex\b/.test(command)) return { family: 'codex', identity: 'pane_command' };
    if (/\bclaude(?:[- ]code)?\b|\banthropic\b/.test(command)) return { family: 'claude', identity: 'pane_command' };
    if (/(?:^|[\s/-])pig(?:$|[\s/-])/.test(command)) return { family: 'pig', identity: 'pane_command' };
    if (/(?:^|[\s/-])pi(?:$|[\s/-])/.test(command)) return { family: 'pi', identity: 'pane_command' };
  }
  // Structural fallback is allowed only for a complete current interface.
  const clean = activeRegion(screen);
  if (antigravityInterface(clean)) return { family: 'antigravity', identity: 'current_interface' };
  if (piEditor(clean)) return { family: 'pi', identity: 'current_interface' };
  if (codexDraftInterface(clean)) return { family: 'codex', identity: 'current_interface' };
  const recent = clean.slice(-1800);
  if (/(?:GPT|Claude|[A-Za-z0-9._/-]+)\s+(?:low|medium|high)\s+·/.test(recent) && /\?\s+for shortcuts/.test(recent) && /Ask Codex to do anything/.test(recent)) {
    return { family: 'codex', identity: 'current_interface' };
  }
  return { family: 'generic', identity: 'unverified' };
}

function meaningfulLines(clean) {
  return clean.split('\n').map((line, index) => ({ line: line.trim(), index })).filter(item => item.line);
}

function currentTail(clean, count = 14) {
  return meaningfulLines(clean).slice(-count);
}

function structuralWorkEvidence(clean, family) {
  const all = meaningfulLines(clean);
  const anchor = all.map(({ line, index }) => ({ line, index })).filter(({ line }) =>
    /^(?:[›❯>]\s*Ask Codex to do anything|\?\s+for shortcuts\b|(?:~\/|\/)[^\n]{1,160}\s+\([^\n)]{1,40}\)|\d+(?:\.\d+)?%\/\d+(?:\.\d+)?[kKmMgG]?\s+\(auto\))/i.test(line)).at(-1)?.index;
  const current = Number.isInteger(anchor) ? all.filter(({ index }) => index >= Math.max(0, anchor - 4)) : all.slice(-6);
  const tail = current;
  const lines = tail.map(item => item.line);
  const promptIndex = family === 'codex' ? all.filter(({ line }) => /Ask Codex to do anything/i.test(line)).at(-1)?.index : undefined;
  // Keep a physical-line window around the current composer.  The previous
  // two-meaningful-line cut dropped a real compaction footer when Codex put
  // blank lines, a tip, or a quota notice between the footer and composer.
  // The prompt is the current-interface anchor; no elapsed time or screen
  // fingerprint participates in this decision.
  const physical = clean.split('\n');
  const physicalPromptIndex = Number.isInteger(promptIndex)
    ? physical.findLastIndex((line) => /Ask Codex to do anything/i.test(line))
    : -1;
  const liveStart = physicalPromptIndex >= 0 ? Math.max(0, physicalPromptIndex - 12) : Math.max(0, physical.length - 12);
  const liveLines = physical.slice(liveStart, physicalPromptIndex >= 0 ? physicalPromptIndex + 1 : undefined)
    .map(line => line.trim()).filter(Boolean);
  // A bare word such as "Working..." is historical prose surprisingly often.
  // Require a current UI marker; interrupt instructions are checked separately.
  const exactWorking = /^(?:[•·⏺◦⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]\s*)(?:working|thinking|streaming|running|tool call|executing|planning|generating)(?:\s|\.\.\.|\(|:|$)/i;
  const interrupt = /^(?:esc|ctrl.?c) to interrupt$/i;
  const activeFooter = /^(?:[•·⏺]\s*)?(?:working|thinking|streaming|running)\b[^\n]{0,100}(?:\([^\n]*(?:esc|ctrl).{0,30}interrupt[^\n]*\)|esc to interrupt|ctrl.?c to interrupt)/i;
  const active = liveLines.some(line => exactWorking.test(line) || interrupt.test(line) || activeFooter.test(line));
  const progress = liveLines.some(line => exactWorking.test(line) || interrupt.test(line));
  const compact = liveLines.some(line =>
    /^(?:[•·⏺]\s*)?(?:compacting context|compressing context|summarizing context)(?:\b|…|\.\.\.)/i.test(line) &&
    (/(?:esc|ctrl.?c)\s+to\s+interrupt/i.test(line) || /^(?:[•·⏺]\s*)?(?:compacting context|compressing context|summarizing context)(?:…|\.\.\.)?$/i.test(line))
  );
  // Background activity is a distinct dimension and only counts when it is a
  // current footer marker adjacent to the current interface, not a report line.
  const background = lines.some(line => /^(?:waiting for )?background terminal(?:s)?(?:\s+running)?(?:\s+·\s+\/ps\s+to\s+view\s+·\s+\/stop\s+to\s+close)?$|^\d+ background terminals? running(?:\s+·\s+\/ps\s+to\s+view\s+·\s+\/stop\s+to\s+close)?$/i.test(line) || /\b\d+ background terminals? running\s+·\s+\/ps\s+to\s+view\s+·\s+\/stop\s+to\s+close\b/i.test(line));
  return { active, progress, compact, background, family };
}

function piEditor(clean) {
  const lines = clean.split('\n');
  // Newer Pi versions render a provider/model token instead of a parenthesized provider.
  const currentUsage = /^(?:(?:[↑↓RW]\d+(?:\.\d+)?[kKmMgG]?|CH\d+(?:\.\d+)?%)\s+)*\d+(?:\.\d+)?%\/\d+(?:\.\d+)?[kKmMgG]?\s+\(auto\)\s+[A-Za-z0-9._-]+\/[A-Za-z0-9._:-]+(?:\s+•\s+(?:off|minimal|low|medium|high|xhigh|max))?$/i;
  const usage = lines.map((line, index) => ({ line: line.trim(), index })).filter(({ line }) => currentUsage.test(line) || /^(?:[^\n]*\s)?\d+(?:\.\d+)?%\/\d+(?:\.\d+)?[kKmMgG]?\s+\(auto\)\s+\([^()\n]{1,80}\)\s+[^\s•]{1,160}(?:\s+•\s+\S+)?\s*$/i.test(line) || /^[↑↓].*(?:\([^)]*\)|\b(?:qwen|claude|gpt|model)\b)/i.test(line));
  const activeUsage = usage.at(-1);
  if (!activeUsage) return null;
  // Pi can render a current MCP status row after its usage footer. Accept
  // only that exact bounded status format; arbitrary trailing text could be
  // a menu, a draft, or a stale interface.
  const trailing = lines.slice(activeUsage.index + 1).map(line => line.trim()).filter(Boolean);
  if (trailing.length > 1 || (trailing.length === 1 && !/^🔌 MCP: (?:0|[1-9]\d{0,2}) servers? enabled(?: \((?:0|[1-9]\d{0,2}) connected\))?$/.test(trailing[0]))) return null;
  // Outside a Git repository, Pi/Pig renders the workspace without a
  // parenthesized branch. Require the complete structured usage row for
  // that layout, rather than accepting the legacy loose arrow fallback.
  // Never search backwards across unrelated text for a stale workspace.
  const footer = meaningfulLines(clean).filter(({ index }) => index < activeUsage.index).at(-1);
  if (!footer || activeUsage.index - footer.index > 3) return null;
  const withBranch = /^(?:~\/|\/)[^\n]{1,160}\s+\([^\n)]{1,40}\)\s*$/.test(footer.line);
  const bareWorkspace = /^(?:~(?:\/[^\s()]{1,159})?|\/[^\s()]{0,159})$/.test(footer.line);
  const structuredUsage = /^(?:(?:[↑↓RW]\d+(?:\.\d+)?[kKmMgG]?|CH\d+(?:\.\d+)?%)\s+)*\d+(?:\.\d+)?%\/\d+(?:\.\d+)?[kKmMgG]?\s+\(auto\)\s+\([^()\n]{1,80}\)\s+[^\s•]{1,160}(?:\s+•\s+\S+)?$/i;
  if (!withBranch && !(bareWorkspace && (structuredUsage.test(activeUsage.line) || currentUsage.test(activeUsage.line)))) return null;
  const separators = lines.map((line, index) => ({ line, index })).filter(item => /^\s*─{8,}\s*$/.test(item.line) && item.index < footer.index);
  if (separators.length < 2 || footer.index - separators.at(-1).index > 3) return null;
  const first = separators.at(-2).index;
  const second = separators.at(-1).index;
  if (lines.slice(second + 1, footer.index).some(line => line.trim())) return null;
  // A current selection/approval interface adjacent to the editor is not
  // proof of a ready composer, even if a complete old footer remains.
  if (!withBranch && lines.slice(Math.max(0, first - 4), first).some(line =>
    /^\s*(?:select (?:a |the )?(?:model|provider)|choose (?:a |the )?(?:model|provider)|allow once|always allow|approve|reject)\s*[:?]?\s*$/i.test(line))) return null;
  const editorLines = lines.slice(first + 1, second).map(line => line.trim()).filter(Boolean);
  return { draft: editorLines.length > 0, editorLines, first, second, footer: footer.index };
}

function antigravityInterface(clean) {
  const lines = clean.split('\n');
  // The shortcut hint disappears while the Antigravity editor contains text.
  // Recognize that specific draft footer, but never use it alone as evidence
  // of an empty, ready composer.
  const fullFooter = /^\?\s+for shortcuts\b.*\s·\s+(?:low|medium|high)\s*$/i;
  const draftFooter = /^accept-edits\s+·\s+Gemini\s+[A-Za-z0-9._ -]{1,80}\s+·\s+(?:low|medium|high)$/i;
  const footer = lines.map((line, index) => ({ line: line.trim(), index })).filter(({ line }) => fullFooter.test(line) || draftFooter.test(line)).at(-1);
  if (!footer || lines.slice(footer.index + 1).some(line => line.trim())) return null;
  const separators = lines.map((line, index) => /^\s*─{8,}\s*$/.test(line) ? index : -1).filter(index => index >= 0 && index < footer.index);
  if (separators.length < 2 || footer.index - separators.at(-1) > 2) return null;
  const first = separators.at(-2); const second = separators.at(-1);
  const editor = lines.slice(first + 1, second).map(line => line.trim()).filter(Boolean);
  const permissionBanner = /^>\s+Accept-edits mode:\s+file edits auto-approved \(shift\+tab to cycle\)$/i;
  const permission = editor.filter(line => permissionBanner.test(line));
  const menu = lines.slice(first + 1, footer.index).some(line => /^(?:allow once|always allow|reject|approve|accept|deny)\b/i.test(line.trim())) ? 'permission' : 'none';
  // Antigravity renders the current prompt as a literal ">" even when empty.
  // Strip only the first current prompt marker, never later draft lines.
  // The legacy exact permission banner is also a recognized empty interface.
  const legacyBannerOnly = editor.length === 1 && permission.length === 1;
  const content = legacyBannerOnly ? [] : [...editor];
  const hasPrompt = content.length > 0 && /^>(?:\s|$)/.test(content[0]);
  if (hasPrompt) content[0] = content[0].slice(1).trimStart();
  const composerLines = content.filter(Boolean);
  // A hint-free footer is evidence of a draft only, not readiness.
  const completeFooter = fullFooter.test(footer.line);
  const composerState = composerLines.length ? 'draft' : (completeFooter && (hasPrompt || legacyBannerOnly)) ? 'empty' : 'unknown';
  // Multiple banner-looking rows or a banner mixed with text are ambiguous.
  // Preserve all their content, but never authorize our own-paste match.
  const supported = permission.length === 0 ? hasPrompt : legacyBannerOnly && completeFooter;
  return { footer: footer.line, permissionMode: legacyBannerOnly || /\baccept-edits\s*·/i.test(footer.line), composerState, composerLines, menu, separators: { first, second }, supported };
}

// A live Codex draft can hide both its placeholder and shortcut row.
// Require the distinctive final model/workspace/title footer and a single
// current prompt immediately above it. This is draft evidence only.
// Windows Codex 0.173 renders workspace-first status and a separate
// goal/warning widget. Recognize only the measured current layout. A
// Windows-looking footer with unknown suffixes must not fall through to the
// permissive legacy composer matcher.
const WINDOWS_CODEX_FOOTER_START = /^[A-Za-z]:\\[^·\r\n]{1,200}\s+·\s+[^·\r\n]{1,200}\s+·\s+GPT-[A-Za-z0-9._/-]{1,80}\s+·/i;
const WINDOWS_CODEX_READY_FOOTER = /^[A-Za-z]:\\[^·\r\n]{1,200}\s+·\s+[^·\r\n]{1,200}\s+·\s+GPT-[A-Za-z0-9._/-]{1,80}\s+·\s+(?:low|medium|high)\s+·\s+Ready\s+·\s+(?:Full Access|Default Permissions|Read Only)\s+·\s+Context (?:100|[0-9]{1,2})% used\s+·\s+weekly (?:100|[0-9]{1,2})% left\s+·\s+Standard(?:\s+·\s+Main \[default\])?$/i;
const WINDOWS_CODEX_WIDGET = /^(?:Goal stalled \(\/goal resume\)|Goal achieved \(\d{1,4}[smh](?:\s+\d{1,3}[smh])?\))(?:\s+(?:·\s+)?⚠\uFE0F?\s+\d{1,3}\s+warnings?\s+·\s+f2\s+to\s+view)?$|^⚠\uFE0F?\s+\d{1,3}\s+warnings?\s+·\s+f2\s+to\s+view$/i;
function windowsCodexDraftInterface(clean) {
  const physical = clean.split('\n');
  const lines = meaningfulLines(clean);
  // Consider only the current tail, never an old footer elsewhere in history.
  const footer = lines.slice(-4).findLast(item => WINDOWS_CODEX_FOOTER_START.test(item.line));
  if (!footer) return null;
  const rejected = { composerState: 'unknown', menu: 'none', windowsLayout: true };
  if (!WINDOWS_CODEX_READY_FOOTER.test(footer.line)) return rejected;
  const tail = lines.filter(item => item.index > footer.index);
  if (tail.length > 1) return rejected;
  let scrolled = false;
  if (tail.length) {
    const row = tail[0].line;
    const hint = /^esc latest(?:\s{2,}(.+))?$/.exec(row);
    if (hint) {
      scrolled = true;
      if (hint[1] && !WINDOWS_CODEX_WIDGET.test(hint[1])) return rejected;
    } else if (!WINDOWS_CODEX_WIDGET.test(row)) return rejected;
    if (tail[0].index - footer.index > 2) return rejected;
  }
  const prior = lines.filter(item => item.index < footer.index);
  const markerIndex = prior.findLastIndex(item => /^›\s+\S/.test(item.line));
  if (markerIndex < 0) return rejected;
  const marker = prior[markerIndex];
  if (footer.index - marker.index > 17) return rejected;
  const pairedScroll = markerIndex > 0 &&
    /^↓ Back to bottom · esc$/.test(prior[markerIndex - 1].line) &&
    marker.index - prior[markerIndex - 1].index <= 3;
  if (scrolled !== pairedScroll) return rejected;
  if (/^›\s+Ask Codex to do anything(?:\s|$)/i.test(marker.line)) return rejected;
  const rows = physical.slice(marker.index, footer.index);
  while (rows.length && !rows.at(-1).trim()) rows.pop();
  if (!rows.length || rows.length > 16 ||
      rows.slice(1).some(row => !/^\s{2,}\S/.test(row) || /^\s*[›❯>]/.test(row))) return rejected;
  const content = [rows[0].trim().replace(/^›\s+/, ''), ...rows.slice(1).map(row => row.trim())].join(' ');
  return { composerState: 'draft', menu: 'none', windowsLayout: true, content };
}

// Linux Codex can show the home directory as "~" and the model name with
// a product tier. The warning counter is a separate, noninteractive row.
// Require the complete current footer and preserve every composer row.
function linuxCodexDraftInterface(clean) {
  const rows = meaningfulLines(clean);
  const footerPattern = /^GPT-[A-Za-z0-9._/-]{1,60}(?: [A-Za-z0-9._/-]{1,30}){1,2} (?:low|medium|high) · (?:~(?:\/[^·\n]{1,160})?|\/[^·\n]{1,160}) · [^·\n]{1,120}(?: · [^·\n]{1,60} \[default\])?$/i;
  const footer = rows.findLast(row => footerPattern.test(row.line));
  if (!footer) return null;
  const rejected = { composerState: 'unknown', menu: 'none' };
  const tail = rows.filter(row => row.index > footer.index);
  const warningRow = /^⚠\uFE0F? \d{1,3} warnings? · f2 to view$/i;
  const shortcutRow = /^← for agents · \? for shortcuts(?:\s{2,}⚠\uFE0F? \d{1,3} warnings? · f2 to view)?$/i;
  if (tail.length > 1 || (tail.length === 1 &&
      !warningRow.test(tail[0].line) && !shortcutRow.test(tail[0].line))) return rejected;
  const before = rows.filter(row => row.index < footer.index);
  const marker = before.findLast(row => /^›(?:\s|$)/.test(row.line));
  if (marker && /^›\s+Ask Codex to do anything(?:\s|$)/i.test(marker.line)) return null;
  if (!marker || !/^›\s+\S/.test(marker.line) || footer.index - marker.index > 16) return rejected;
  const physical = clean.split('\n');
  const contentRows = physical.slice(marker.index, footer.index);
  while (contentRows.length && !contentRows.at(-1).trim()) contentRows.pop();
  if (!contentRows.length || contentRows.slice(1).some(row => !/^\s{2,}\S/.test(row) || /^\s*[›❯>]/.test(row))) return rejected;
  return { composerState: 'draft', menu: 'none',
    content: [marker.line.replace(/^›\s+/, ''), ...contentRows.slice(1).map(row => row.trim())].join(' ') };
}

function codexDraftInterface(clean) {
  const linuxDraft = linuxCodexDraftInterface(clean);
  if (linuxDraft) return linuxDraft;
  const windowsDraft = windowsCodexDraftInterface(clean);
  if (windowsDraft?.composerState === 'draft') return windowsDraft;
  const lines = meaningfulLines(clean);
  const footerPattern = /^GPT-[A-Za-z0-9._/-]{1,80}\s+(?:low|medium|high)\s+·\s+(?:~\/|\/)[^·\n]{1,200}\s+·\s+[^·\n]{1,200}$/i;
  // Codex can append its noninteractive warning counter to the goal footer.
  // Recognize only the observed counter/view hint; arbitrary notices remain
  // unverified and cannot be discarded from the current composer.
  const goalPattern = /^Goal achieved \(\d{1,4}[smh](?:\s+\d{1,3}[smh])?\)(?:\s+·\s+⚠\uFE0F?\s+\d{1,3}\s+warnings?\s+·\s+f2\s+to\s+view)?$/i;
  // The warnings widget is also rendered on its own physical row in a
  // current editor. Only the exact noninteractive counter/view hint can
  // be skipped; additional arbitrary trailing text remains unverified.
  const warningPattern = /^⚠\uFE0F?\s+\d{1,3}\s+warnings?\s+·\s+f2\s+to\s+view$/i;
  let end = lines.length - 1;
  // Codex can leave the viewport above the latest transcript while its
  // current editor remains visible. This observed hint is draft evidence
  // only, and requires the paired current scrollback indicator immediately
  // before the editor. It never establishes readiness on its own.
  const scrolledDraft = lines[end]?.line === 'esc latest';
  if (scrolledDraft) end--;
  if (end >= 0 && warningPattern.test(lines[end].line)) end--;
  if (end >= 0 && goalPattern.test(lines[end].line)) end--;
  if (end < 1 || !footerPattern.test(lines[end].line)) return null;
  // The instruction may occupy multiple physical rows as the pane width
  // changes. Find the nearest current Codex marker before the final footer
  // and retain every continuation row (including unexpected text).
  // Bound the search; an unrecognized layout must never become ready.
  const start = Math.max(0, end - 16);
  let markerIndex = end - 1;
  while (markerIndex >= start && !/^›(?:\s|$)/.test(lines[markerIndex].line)) markerIndex--;
  if (markerIndex < start) return null;
  if (scrolledDraft && (markerIndex < 1 ||
      !/^↓ Back to bottom · esc$/.test(lines[markerIndex - 1].line) ||
      lines[markerIndex].index - lines[markerIndex - 1].index > 3)) return null;
  const marker = lines[markerIndex].line;
  if (!/^›\s+\S/.test(marker) || /^›\s+Ask Codex to do anything(?:\s|$)/i.test(marker)) return null;
  const physical = clean.split('\n');
  const contentRows = physical.slice(lines[markerIndex].index, lines[end].index);
  // A blank line separates the composer from the footer. Interior blank
  // rows or another prompt are ambiguous, not a verified own paste.
  while (contentRows.length && !contentRows.at(-1).trim()) contentRows.pop();
  if (contentRows.length > 16 || contentRows.slice(1).some(row => !row.trim() || /^\s*[›❯>]/.test(row))) return null;
  const text = [marker.replace(/^›\s+/, ''), ...contentRows.slice(1).map(row => row.trim())].join(' ');
  return { composerState: 'draft', menu: 'none', content: text };
}

// Some dump-screen consumers flatten the current Codex composer, completion
// metadata, and footer into one visual row.  This is deliberately a separate,
// bounded grammar: it requires the current completion prefix, exactly one
// prompt marker, the complete Codex footer, and (when present) the exact goal
// footer.  It never searches arbitrary transcript text for a prompt.
function codexFlattenedDraftInterface(clean) {
  const rows = meaningfulLines(clean);
  // A real Zellij dump can retain the immediately preceding empty
  // composer and its short footer. Accept only that exact two-row
  // prefix (not arbitrary history or a second draft).
  const priorFooterPattern = /^(GPT-[A-Za-z0-9._/-]{1,80}\s+(?:low|medium|high)\s+·\s+(?:~\/|\/)[^·\n]{1,200})\s+·\s+\?\s+for shortcuts$/i;
  const priorFooter = rows.length === 3 && rows[0].line === '› Ask Codex to do anything'
    ? priorFooterPattern.exec(rows[1].line) : null;
  if (rows.length !== 1 && !priorFooter) return null;
  const line = rows.at(-1).line;
  const prefix = /^Worked for \d{1,3}m \d{1,2}s\s+•\s+\d{1,2}:\d{2}›\s+(.+)$/i.exec(line);
  if (!prefix || (line.match(/[›❯>]/g) || []).length !== 1) return null;
  const body = prefix[1];
  const footerStart = body.search(/\s{2,}GPT-[A-Za-z0-9._/-]{1,80}\s+(?:low|medium|high)\s+·\s+(?:~\/|\/)/i);
  if (footerStart < 1) return null;
  const content = body.slice(0, footerStart).trimEnd();
  let footer = body.slice(footerStart).trim();
  const goalMatch = /\s{2,}Goal achieved \(\d{1,4}[smh](?:\s+\d{1,3}[smh])?\)(?:\s+·\s+⚠\uFE0F?\s+\d{1,3}\s+warnings?\s+·\s+f2\s+to\s+view)?$/i.exec(footer);
  if (goalMatch) footer = footer.slice(0, goalMatch.index).trimEnd();
  // At a physical wrap the flattened dump may omit whitespace adjacent
  // to the shortcut separator. Do not normalize the draft itself.
  const shortcuts = /\s{2,}←\s+for agents\s*·\s*\?\s+for shortcuts(?:\s+\.\.\.)?(?:\s+⚠\uFE0F?\s+\d{1,3}\s+warnings?\s+·\s+f2\s+to\s+view)?$/i.exec(footer);
  if (shortcuts) footer = footer.slice(0, shortcuts.index).trimEnd();
  else if (/←\s+for agents|\?\s+for shortcuts|⚠/i.test(footer)) return null;
  const footerPattern = /^(GPT-[A-Za-z0-9._/-]{1,80}\s+(?:low|medium|high)\s+·\s+(?:~\/|\/)[^·\n]{1,200})\s+·\s+[^·\n]{1,200}$/i;
  const verifiedFooter = footerPattern.exec(footer);
  if (!verifiedFooter || /^Ask Codex to do anything(?:\s|$)/i.test(content)) return null;
  if (priorFooter && normalizedComposerText(priorFooter[1]) !== normalizedComposerText(verifiedFooter[1])) return null;
  return { composerState: 'draft', menu: 'none', content, flattened: true, exactContent: content };
}

// Codex can flatten a current completion warning, quota notice, empty prompt,
// and footer into three rows. Keep this grammar separate from transcript text.
function codexWarningCompletionInterface(clean) {
  const rows = meaningfulLines(clean).map(item => item.line);

  if (rows.length !== 3) return null;

  const durationPattern = new RegExp(
    '^Worked for \\d{1,3}m \\d{1,2}s\\s+•\\s+\\d{1,2}:\\d{2}$',
    'i'
  );
  if (!durationPattern.test(rows[0])) return null;

  const noticePattern = new RegExp([
    '^⚠ Heads up, you have less than ',
    '(?:[1-9]\\d?|100)% of your weekly limit left\\. ',
    'Run \\/status for a breakdown\\.$'
  ].join(''), 'i');
  if (!noticePattern.test(rows[1])) return null;

  if ((rows[2].match(/[›❯>]/g) || []).length !== 1) return null;

  const quotaPattern = new RegExp([
    '^⚠ weekly limit: (?:100|[1-9]?\\d)% left · resets at ',
    '(?:[01]?\\d|2[0-3]):[0-5]\\d on \\d{1,2} [A-Za-z]{3} · ',
    '\\/status› Ask Codex to do anything  (.+)$'
  ].join(''), 'i');
  const quota = quotaPattern.exec(rows[2]);
  if (!quota) return null;

  const footerPattern = new RegExp([
    '^GPT-[A-Za-z0-9._/-]{1,80}\\s+(?:low|medium|high)\\s+·\\s+',
    '(?:~\\/|\\/)[^·\\n]{1,200}\\s+·\\s+(.+?)\\s{2}',
    '← for agents · \\? for shortcuts\\s{4}⚠\\s+\\d{1,3} ',
    'warnings? · f2 to view$'
  ].join(''), 'i');
  if (!footerPattern.test(quota[1])) return null;
  return { composerState: 'empty', menu: 'none', flattened: true, warning: true };
}

function codexComposer(clean) {
  const modelPrompt = classifyCodexModelPrompt(clean);
  if (modelPrompt?.state === 'recognized_candidate') return { composerState: 'unknown', menu: 'model_selection', modelPrompt };
  const currentDraft = codexDraftInterface(clean);
  if (currentDraft) return currentDraft;
  const flattenedDraft = codexFlattenedDraftInterface(clean);
  if (flattenedDraft) return flattenedDraft;
  const warningCompletion = codexWarningCompletionInterface(clean);
  if (warningCompletion) return warningCompletion;
  const tail = currentTail(clean, 12);
  const footer = tail.some(({ line }) => /(?:\b(?:GPT|Claude|model)\b.*\b(?:low|medium|high)\b|(?:for agents|for shortcuts)|(?:~\/|\/home\/|\/root\/)[^\n]{1,180}\s*[·•])/i.test(line));
  const candidates = tail.filter(({ line }) => /^\s*(?:\d{1,2}:\d{2}\s*)?[›❯>]\s*(?:Ask Codex to do anything|[^\n]{1,300})/i.test(line));
  const candidate = candidates.at(-1);
  if (!candidate) {
    const embedded = tail.map(({ line }) => line).join(' ');
    const embeddedEmpty = /Ask Codex to do anything\s+(?:GPT|Claude|[A-Za-z0-9._/-]+)\s+(?:low|medium|high)\s+·\s+(?:~\/|\/home\/|\/root\/)[^·]{1,200}\s+·\s+[^·]{1,200}\s+← for agents\s+·\s+\? for shortcuts\b/i.test(embedded);
    if (embeddedEmpty && (embedded.match(/[›❯]/g) || []).length === 1 && !/assistant said|user said|previous instruction|quoted|stale earlier|unexpected trailing|select a model|unknown notification|unknown›|\bworking\b/i.test(embedded)) return { composerState: 'empty', menu: 'none', flattened: true };
    const flattenedIndex = tail.findIndex(({ line }) => /^Worked for \d{1,3}m \d{1,2}s\s+•\s+\d{1,2}:\d{2}/i.test(line));
    if (flattenedIndex >= 0) {
      const flattened = tail.slice(flattenedIndex).map(({ line }) => line).join(' ');
      const markerCount = (flattened.match(/[›❯]/g) || []).length;
      const hasEmpty = markerCount === 1 && /Worked for \d{1,3}m \d{1,2}s\s+•\s+\d{1,2}:\d{2}[^›❯]*›\s*Ask Codex to do anything\s+(?:GPT|Claude|[A-Za-z0-9._/-]+)\s+(?:low|medium|high)\s+·\s+(?:~\/|\/home\/|\/root\/)[^·\n]{1,200}\s+·\s+[^·\n]{1,200}\s+← for agents\s+·\s+\? for shortcuts(?:\s+\.\.\.)?\s+⚠\s+\d{1,3}\s+warnings\s+·\s+f2\s+to\s+view\s*$/i.test(flattened);
      const prefix = tail.slice(0, flattenedIndex).map(({ line }) => line).join('\n');
      const priorWork = /^(?:[•·⏺⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]\s+)?(?:working|thinking|streaming|running)\b|(?:esc|ctrl.?c) to interrupt/i.test(prefix);
      const trailingWork = tail.slice(flattenedIndex + 1).some(({ line }) => /^(?:[•·⏺⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]\s+)?(?:working|thinking|streaming|running)\b|(?:esc|ctrl.?c) to interrupt/i.test(line));
      const suspicious = /previous instruction marker|\bunknown notification\b|unknown›|\bworking\b/i.test(flattened) || /(?:previous instruction marker|assistant said|quoted)/i.test(prefix);
      const trailingGarbage = tail.slice(flattenedIndex + 1).some(({ line }) => !/^(?:✓\s+New session started|─{8,}|(?:~\/|\/)[^\n]{1,160}\s+\([^\n)]{1,40}\)\s*$|\d+(?:\.\d+)?%\/\d+(?:\.\d+)?[kKmMgG]?\s+\(auto\)|(?:[↑↓].*\(auto\))|[A-Za-z0-9._/-]{1,80}\s+(?:low|medium|high)\s+·)/i.test(line));
      if (hasEmpty && !priorWork && !trailingWork && !trailingGarbage && !suspicious) return { composerState: 'empty', menu: 'none', flattened: true };
      if (hasEmpty && (priorWork || trailingWork)) return { composerState: 'unknown', menu: 'none', flattened: true, historicalWork: true, reason: 'completion_context' };
      if (flattenedIndex >= 0) return { composerState: 'unknown', menu: 'none', flattened: true, reason: 'completion_context' };
    }
    const completionMention = tail.some(({ line }) => /Worked for \d{1,3}m \d{1,2}s\s+•/i.test(line));
    return { composerState: 'unknown', menu: 'none', reason: completionMention ? 'completion_context' : 'no_candidate' };
  }
  const value = candidate.line.slice(Math.max(candidate.line.lastIndexOf('›'), candidate.line.lastIndexOf('❯'), candidate.line.lastIndexOf('>')) + 1).trim();
  if (/^ask codex to do anything(?:\s|$)/i.test(value)) return { composerState: 'empty', menu: 'none' };
  if (!footer) return { composerState: 'unknown', menu: 'none' };
  return { composerState: 'draft', menu: 'none' };
}

function normalizedComposerText(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

// This is intentionally a current-composer check, not a search through the
// transcript. The caller uses it only after its own paste and requires a
// visible interface anchor for clients whose screen can contain scrollback.
function composerMatchesInstruction(screen, instruction, family) {
  const expected = normalizedComposerText(instruction);
  if (!expected) return false;
  const clean = activeRegion(screen);
  const lines = clean.split('\n');
  if (family === 'pi' || family === 'pig') {
    const editor = piEditor(clean);
    return Boolean(editor?.draft && normalizedComposerText(editor.editorLines.join(' ')) === expected);
  }
  if (family === 'antigravity') {
    const current = antigravityInterface(clean);
    if (!current || !current.supported || current.menu !== 'none' || current.composerState !== 'draft') return false;
    return normalizedComposerText(current.composerLines.join(' ')) === expected;
  }
  if (family === 'codex') {
    const windowsDraft = windowsCodexDraftInterface(clean);
    if (windowsDraft) {
      return windowsDraft.composerState === 'draft' && windowsDraft.content === String(instruction);
    }
    const currentDraft = codexDraftInterface(clean);
    if (currentDraft) {
      const observed = normalizedComposerText(currentDraft.content);
      return observed === expected;
    }
    const flattenedDraft = codexFlattenedDraftInterface(clean);
    if (flattenedDraft) return flattenedDraft.exactContent === String(instruction);
    const marker = lines.map((line, index) => ({ line: line.trim(), index }))
      .filter(item => /^[›❯>]\s*/.test(item.line)).at(-1);
    if (!marker) return false;
    const footer = lines.slice(marker.index + 1).filter(line => /(?:for shortcuts|for agents|\b(?:GPT|Claude|model)\b.*\b(?:low|medium|high)\b)/i.test(line)).length > 0;
    if (!footer) return false;
    const content = [marker.line.replace(/^[›❯>]\s*/, ''), ...lines.slice(marker.index + 1)].filter(line => !/(?:for shortcuts|for agents|\b(?:GPT|Claude|model)\b.*\b(?:low|medium|high)\b)/i.test(line));
    const observed = normalizedComposerText(content.join(' '));
    // A narrow terminal can wrap a pasted word exactly at the right margin;
    // some terminal dumps omit the visual wrap boundary space. The current
    // prompt marker, client footer and own-paste transaction already bind this
    // comparison to the active composer, so ignore only whitespace here.
    return observed === expected;
  }
  return false;
}

// Family adapters are intentionally small and composable.  They interpret
// only their own current-interface anchors; reconciliation below owns the
// cross-family state dimensions and delivery safety policy.
const OBSERVATION_ADAPTERS = Object.freeze({
  codex: Object.freeze({ family: 'codex', composer: codexComposer }),
  pi: Object.freeze({ family: 'pi', editor: piEditor }),
  pig: Object.freeze({ family: 'pig', editor: piEditor }),
  antigravity: Object.freeze({ family: 'antigravity', interface: antigravityInterface }),
  claude: Object.freeze({ family: 'claude' }),
  generic: Object.freeze({ family: 'generic' })
});

function submissionModes(family, executionState, inputReadiness, composerState, background) {
  if (background || composerState === 'draft' || inputReadiness !== 'ready') return [];
  if (family === 'codex' && executionState === 'working') return ['steer'];
  if (family === 'codex' && ['idle', 'waiting_for_input'].includes(executionState)) return ['auto'];
  if (['pi', 'pig', 'antigravity'].includes(family) && executionState === 'idle') return ['auto'];
  return [];
}

function statusResult(pane, screen, _previous = null, now = Date.now(), observationOptions = {}) {
  const clean = activeRegion(screen);
  const client = identifyClient(pane, clean);
  const adapter = OBSERVATION_ADAPTERS[client.family] || OBSERVATION_ADAPTERS.generic;
  const signals = [];
  const rawWork = structuralWorkEvidence(clean, client.family);
  const editor = adapter.editor ? adapter.editor(clean) : null;
  const agy = adapter.interface ? adapter.interface(clean) : null;
  const codex = adapter.composer ? adapter.composer(clean) : null;
  const titleSpinner = /[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏]/.test(String(pane.title || ''));
  const work = codex?.historicalWork ? { ...rawWork, active: false, progress: false, compact: false } : { ...rawWork, active: rawWork.active || titleSpinner, progress: rawWork.progress || titleSpinner };
  if (titleSpinner) signals.push('spinner_title');
  const menu = codex?.menu && codex.menu !== 'none' ? codex.menu : (agy?.menu && agy.menu !== 'none' ? agy.menu : null);
  const composerState = editor ? (editor.draft ? 'draft' : 'empty') : agy?.composerState || codex?.composerState || 'unknown';
  const draft = composerState === 'draft';
  let executionState = 'unknown';
  let inputReadiness = 'unknown';
  let acceptsInput = null;
  let inputMode = 'unknown';
  let confidence = client.family === 'generic' ? 0.2 : 0.55;

  if (pane.exited || pane.held) {
    executionState = 'exited'; inputReadiness = 'not_ready'; acceptsInput = false; inputMode = 'not_applicable'; confidence = 1; signals.push(pane.held ? 'pane_held' : 'pane_exited');
  } else if (menu) {
    executionState = 'interactive_prompt'; inputReadiness = 'interactive_prompt'; acceptsInput = false; inputMode = 'interactive_prompt'; confidence = 0.9; signals.push(menu === 'model_selection' ? 'codex_model_selection_candidate' : 'interactive_permission_menu');
  } else if (work.compact) {
    executionState = 'compacting_context'; inputReadiness = 'not_ready'; acceptsInput = false; inputMode = 'busy'; confidence = 0.95; signals.push('explicit_compaction_text');
  } else if (work.active) {
    executionState = 'working'; confidence = client.family === 'generic' ? 0.55 : 0.9; signals.push('active_work_footer');
    if (work.progress) signals.push('progress_text');
    if (draft) { inputReadiness = 'draft_present'; inputMode = 'editor'; acceptsInput = false; signals.push('user_draft_present'); }
    else if (codex?.flattened && (composerState === 'unknown' || titleSpinner)) { inputReadiness = 'unknown'; inputMode = 'unknown'; acceptsInput = null; signals.push('contradictory_current_ui'); }
    else if (client.family === 'codex' && composerState === 'empty') { inputReadiness = 'ready'; inputMode = 'editor'; acceptsInput = true; }
  } else if (editor && !draft) {
    executionState = 'idle'; inputReadiness = 'ready'; acceptsInput = true; inputMode = 'editor'; confidence = 0.9; signals.push('structured_editor', 'empty_editor');
  } else if (agy && composerState === 'empty') {
    executionState = 'idle'; inputReadiness = 'ready'; acceptsInput = true; inputMode = agy.permissionMode ? 'editor' : 'prompt'; confidence = 0.9; signals.push('antigravity_footer', 'empty_composer'); if (agy.permissionMode) signals.push('permission_mode');
  } else if (codex && composerState === 'empty') {
    executionState = 'waiting_for_input'; inputReadiness = 'ready'; acceptsInput = true; inputMode = 'prompt'; confidence = 0.9; signals.push('codex_prompt_marker');
  } else if (composerState === 'draft') {
    executionState = 'idle'; inputReadiness = 'draft_present'; acceptsInput = false; inputMode = 'editor'; confidence = 0.82; signals.push('user_draft_present');
  } else {
    signals.push('insufficient_evidence');
  }

  const backgroundActivity = work.background ? 'running' : 'unknown';
  if (work.background) signals.push('background_work_marker');
  const foregroundReady = inputReadiness === 'ready' ? true : inputReadiness === 'draft_present' ? false : null;
  const inputSafety = work.background ? 'defer_background_work' : inputReadiness === 'ready' ? 'safe_to_prompt' : executionState === 'working' || executionState === 'compacting_context' ? 'requires_explicit_interrupt' : 'unknown';
  const modes = submissionModes(client.family, executionState, inputReadiness, composerState, work.background);
  const evidence = [...new Set(signals)];
  const observed = new Date(now).toISOString();
  const contextFault = detect413Fault({
    screen: clean,
    adapter: client.family,
    editorEvidence: editor ? { ...editor, draftPresent: editor.draft } : null,
    activityEvidence: { activeWork: work.active, progress: work.progress, spinner: titleSpinner, compacting: work.compact, backgroundWorking: work.background },
    agentId: `tab:${pane.tabId}/pane:${pane.id}`,
    sessionId: observationOptions.sessionId || null,
    paneIdentity: observationOptions.paneIdentity || null,
    workspace: observationOptions.workspace || null,
    contextRecoveryMode: 'suggest',
    now
  });
  const result = {
    status: executionState,
    execution_state: executionState,
    accepts_input: acceptsInput,
    input_mode: inputMode,
    input_readiness: inputReadiness,
    submission_modes: modes,
    selected_submission_mode: null,
    draft_present: draft,
    composer_state: composerState,
    interactive_menu_state: menu || 'none',
    background_activity: backgroundActivity,
    background_working: work.background,
    task_lifecycle: 'unknown',
    observation_source: 'terminal_structured_adapter',
    observation_freshness: 'fresh_capture',
    confidence,
    detector: client.family,
    client_family: client.family,
    client_identity_source: client.identity,
    signals: evidence,
    codex_model_prompt: codex?.modelPrompt || null,
    codex_composer_reason: codex?.reason || null,
    foreground_input_ready: foregroundReady,
    input_safety: inputSafety,
    context_fault: contextFault,
    observed_at: observed,
    observedAt: now,
    fingerprint: fingerprint(clean)
  };
  logEvent('debug', 'agent_readiness_decision', {
    agent_id: `tab:${pane.tabId}/pane:${pane.id}`, detector: client.family,
    status: result.status, readiness: result.input_readiness, safety: result.input_safety,
    supported_modes: result.submission_modes.join(','), evidence_labels: result.signals.join(','),
    observed_at: observed,
    refusal_category: result.draft_present ? 'user_draft_present' : (result.background_working ? 'background_work' : result.input_readiness === 'unknown' ? 'insufficient_evidence' : null)
  });
  return result;
}

function permitsUnknownReadiness(status, requested, policy, { freshCapture = false, targetVerified = false, allowOwnPasteChange = false, ownComposerVerified = false } = {}) {
  if (requested !== true || policy !== true || !freshCapture || !targetVerified || !status) return false;
  if (!UNKNOWN_READINESS_ADAPTERS.has(status.detector) || !['idle', 'unknown'].includes(status.status)) return false;
  if (!['current_interface', 'verified_process', 'pane_command'].includes(status.client_identity_source)) return false;
  const ownPaste = allowOwnPasteChange && ownComposerVerified;
  if (!['unknown', 'draft_present'].includes(status.input_readiness) || status.error || (status.draft_present && !ownPaste) || status.background_working) return false;
  if (!ownPaste && (status.accepts_input === false || status.foreground_input_ready === false)) return false;
  if (status.codex_model_prompt?.state === 'recognized_candidate' || status.interactive_menu_state !== 'none') return false;
  return !(status.signals || []).some(signal => UNKNOWN_READINESS_BLOCKED_SIGNALS.has(signal) && !(signal === 'user_draft_present' && ownPaste));
}

function reconcileNativeObservation(terminal, native, { now = Date.now(), maxAgeMs = 30_000 } = {}) {
  const result = { ...terminal, native_telemetry: { state: 'unbound', fields: {} } };
  if (!native || native.binding?.state !== 'verified' || !native.binding.agent_id || native.binding.agent_id !== terminal.agent_id) return result;
  const fields = {};
  for (const [key, value] of Object.entries(native.fields || {})) {
    const received = value && Date.parse(value.received_at);
    if (!value || !Number.isFinite(received) || received > now || now - received > maxAgeMs) continue;
    fields[key] = value;
  }
  result.native_telemetry = { state: Object.keys(fields).length ? 'verified' : 'expired', fields, instance_id: native.instance_id, session_id: native.session_id, epoch: native.epoch };
  const execution = fields.execution?.value;
  const terminalClosed = ['exited', 'unavailable'].includes(result.status) || result.execution_state === 'exited';
  if (execution === 'working' && !terminalClosed && !result.background_working && !result.compacting_context) {
    result.status = result.execution_state = 'working';
    result.signals = [...new Set([...(result.signals || []), 'native_execution_working'])];
  } else if (execution === 'closed' && !terminalClosed) {
    result.status = result.execution_state = 'exited';
    result.input_readiness = 'not_ready';
    result.accepts_input = false;
    result.foreground_input_ready = false;
    result.signals = [...new Set([...(result.signals || []), 'native_session_closed'])];
  }
  const nativeReadiness = fields.readiness;
  const terminalUnsafe = result.draft_present || result.interactive_menu_state !== 'none';
  const terminalSafeToReflect = !terminalClosed && !result.background_working && !result.compacting_context && !terminalUnsafe;
  if (nativeReadiness && ['ready', 'not_ready'].includes(nativeReadiness.value) && terminalSafeToReflect && nativeReadiness.value === 'not_ready') {
    result.input_readiness = nativeReadiness.value;
    result.accepts_input = false;
    result.foreground_input_ready = false;
    result.signals = [...new Set([...(result.signals || []), 'native_readiness_verified'])];
  }
  if (result.input_readiness !== 'ready' || result.accepts_input === false) result.submission_modes = [];
  if (fields.settlement?.value === 'settled') result.native_telemetry.settled = true;
  return result;
}

module.exports = { statusResult, permitsUnknownReadiness, reconcileNativeObservation, identifyClient, fingerprint, composerMatchesInstruction, OBSERVATION_ADAPTERS };
