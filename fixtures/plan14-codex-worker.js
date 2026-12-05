'use strict';

const fs = require('node:fs');
const crypto = require('node:crypto');
const path = require('node:path');
const { StringDecoder } = require('node:string_decoder');
const receiptPath = process.argv[2];
const mode = process.argv[3] || 'normal';
// Private instruction roots only: the campaign must pass the disposable
// instruction directory explicitly. Without one the fixture recognizes no
// instruction path at all, so a missing argument can never make an inert
// worker read live shared instruction storage.
const instructionRoot = process.argv[4] || process.env.PLAN14_INSTRUCTION_ROOT
  ? path.resolve(process.argv[4] || process.env.PLAN14_INSTRUCTION_ROOT)
  : null;
if (!receiptPath) throw new Error('receipt path required');
const decoder = new StringDecoder('utf8');
let buffer = '';
let draft = '';
let pasted = 0;
let entered = 0;
let enterCount = 0;
let read = 0;
const received = [];
function prompt() {
  // Keep the disposable fixture's visible viewport bounded to the current
  // interface. Real Codex redraws the composer in place; allowing synthetic
  // transcript rows to accumulate would test scrollback classification rather
  // than the production delivery path.
  process.stdout.write('\x1b[2J\x1b[H› Ask Codex to do anything\nGPT-5 medium · /tmp · ? for shortcuts\n');
}
function record() {
  fs.writeFileSync(receiptPath, JSON.stringify({ pasted, entered, enter_count: enterCount, read, received, pane_id: process.env.ZELLIJ_PANE_ID || null, session_name: process.env.ZELLIJ_SESSION_NAME || null }) + '\n', { mode: 0o600 });
}
function instructionPath(text) {
  if (!instructionRoot) return null;
  const file = /Open and read (\/[^\s]+\/instruction-[^\s/]+\.txt)/.exec(text)?.[1];
  return file && path.dirname(file) === instructionRoot ? file : null;
}
function submit(text) {
  entered += 1;
  const file = instructionPath(text);
  if (file) {
    try {
      const contents = fs.readFileSync(file, 'utf8');
      read += 1;
      received.push({ path: file, payload_digest: crypto.createHash('sha256').update(contents).digest('hex') });
    } catch {}
  }
  buffer = '';
  draft = '';
  record();
  prompt();
}
function renderDraft(text) {
  if (mode === 'merged') {
    return `Worked for 4m 0s • 09:29› ${text}  GPT-5 medium · /tmp · fixture  ← for agents · ? for shortcuts ... ⚠ 3 warnings · f2 to view`;
  }
  return `› ${text}\nGPT-5 medium · /tmp · ? for shortcuts`;
}
process.stdin.setRawMode?.(true);
process.stdin.resume();
process.stdin.on('data', chunk => {
  const wasEmpty = buffer.length === 0;
  // StringDecoder preserves a UTF-8 code point when Zellij splits it across
  // PTY chunks. ASCII bracketed-paste markers remain independently visible.
  const text = decoder.write(chunk).replace(/\x1b\[200~/g, '').replace(/\x1b\[201~/g, '');
  buffer += text;
  if (!buffer.includes('\r') && !buffer.includes('\n')) {
    if (wasEmpty) pasted += 1;
    draft = buffer;
    const redraw = mode === 'merged'
      ? `\x1b[2J\x1b[H› Ask Codex to do anything\nGPT-5 medium · /tmp · ? for shortcuts\n${renderDraft(draft)}\n`
      : `\r\x1b[2K${renderDraft(draft)}\n`;
    process.stdout.write(redraw);
    record();
    return;
  }
  enterCount += (buffer.match(/[\r\n]/g) || []).length;
  const submitted = buffer.replace(/[\r\n]+$/, '');
  if (wasEmpty) {
    pasted += 1;
    draft = submitted;
    process.stdout.write(`\r\x1b[2K${renderDraft(draft)}\n`);
    record();
    buffer = '';
    setTimeout(() => submit(submitted), 500);
  } else {
    submit(submitted);
  }
});
prompt();
record();

