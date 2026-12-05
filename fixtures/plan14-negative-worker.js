'use strict';

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { StringDecoder } = require('node:string_decoder');

const receiptPath = process.argv[2];
const mode = process.argv[3] || 'normal';
if (!receiptPath) throw new Error('receipt path required');
// Private instruction roots only: without an explicit disposable root the
// fixture recognizes no instruction path, so an inert negative-case worker can
// never read live shared instruction storage in any mode.
const instructionRoot = process.argv[4] || process.env.PLAN14_INSTRUCTION_ROOT
  ? path.resolve(process.argv[4] || process.env.PLAN14_INSTRUCTION_ROOT)
  : null;
const decoder = new StringDecoder('utf8');
let buffer = '';
let pasted = 0;
let entered = 0;
let read = 0;
const received = [];

function prompt() {
  const states = {
    normal: '› Ask Codex to do anything\nGPT-5 medium · /tmp · ? for shortcuts',
    conflicting_paste: '› Ask Codex to do anything\nGPT-5 medium · /tmp · ? for shortcuts',
    slow_partial_redraw: '› Ask Codex to do anything\nGPT-5 medium · /tmp · ? for shortcuts',
    menu: 'Approaching rate limits\nSwitch to gpt-5-fast for lower credit usage?\n1. Switch to gpt-5-fast Fast and affordable model for easier tasks.\n2. Keep current model\n3. Keep current model (never show again) Hide future rate limit reminders about switching models\nEnter select · Esc back',
    busy: '• Working (2m • esc to interrupt)\n› Ask Codex to do anything\nGPT-5 medium · /tmp · ? for shortcuts',
    background: '› Ask Codex to do anything\nWaiting for background terminal\n1 background terminal running\nGPT-5 medium · /tmp · ? for shortcuts',
    unknown: 'historical output without a current composer proof',
    draft: '› human draft owned outside coordinator\nGPT-5 medium · /tmp · ? for shortcuts',
    partial: '› Ask Codex to do anything\nGPT-5 medium · /tmp · ? for shortcuts'
  };
  process.stdout.write(`\x1b[2J\x1b[H${states[mode] || states.unknown}\n`);
}

function record() {
  fs.writeFileSync(receiptPath, JSON.stringify({ mode, pasted, entered, read, received, pane_id: process.env.ZELLIJ_PANE_ID || null, session_name: process.env.ZELLIJ_SESSION_NAME || null }) + '\n', { mode: 0o600 });
}

function instructionPath(text) {
  if (!instructionRoot) return null;
  const file = /Open and read (\/[^\s]+\/instruction-[^\s/]+\.txt)/.exec(text)?.[1];
  return file && path.dirname(file) === instructionRoot && !path.relative(instructionRoot, file).startsWith('..') ? file : null;
}

function submit(text) {
  const file = instructionPath(text);
  if (file) {
    try { read += 1; received.push({ path: file, payload_digest: crypto.createHash('sha256').update(fs.readFileSync(file, 'utf8')).digest('hex') }); } catch { received.push({ path: file, payload_digest: 'unreadable' }); record(); prompt(); buffer = ''; return; }
  }
  buffer = '';
  record();
  prompt();
}

process.stdin.setRawMode?.(true);
process.stdin.resume();
process.stdin.on('data', chunk => {
  const wasEmpty = buffer.length === 0;
  const text = decoder.write(chunk).replace(/\x1b\[200~/g, '').replace(/\x1b\[201~/g, '');
  buffer += text;
  if (!buffer.includes('\r') && !buffer.includes('\n')) {
    if (wasEmpty) pasted += 1;
    record();
    if (mode === 'conflicting' || mode === 'conflicting_paste') process.stdout.write('\r\x1b[2K› human conflicting draft\nGPT-5 medium · /tmp · ? for shortcuts\n');
    else if (mode === 'partial') process.stdout.write('\r\x1b[2K› Open and read\nGPT-5 medium · /tmp · ? for shortcuts\n');
    else process.stdout.write(`\r\x1b[2K› ${buffer}\nGPT-5 medium · /tmp · ? for shortcuts\n`);
    return;
  }
  // Enter bytes are counted in every mode, including refusal modes, so an
  // unexpected Enter during draft/menu/busy/unknown/background surfaces in the
  // receipt instead of being silently discarded by the refusal branch.
  entered += (buffer.match(/[\r\n]/g) || []).length;
  if (mode === 'normal') {
    const submitted = buffer.replace(/[\r\n]+$/, '');
    if (wasEmpty) { pasted += 1; record(); setTimeout(() => submit(submitted), 250); }
    else submit(submitted);
  } else {
    buffer = '';
    record();
  }
});

prompt();
record();

