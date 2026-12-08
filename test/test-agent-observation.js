'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { statusResult, composerMatchesInstruction } = require('../lib/agent-observation');

const pane = (command, title = command, tabName = command) => ({ id: 0, tabId: 0, command, title, tabName, exited: false, held: false });
const semantic = result => {
  const copy = { ...result };
  delete copy.observed_at;
  delete copy.observedAt;
  delete copy.fingerprint;
  return copy;
};

test('identical current observations are interval and history invariant', () => {
  const screen = '• Working (2m 25s • esc to interrupt)\n› Ask Codex to do anything';
  const baseline = statusResult(pane('codex'), screen, null, 1000);
  for (const interval of [100, 1000, 3000, 10000, 60000, 1733, 48129]) {
    const observed = statusResult(pane('codex'), screen, {
      fingerprint: `different-${interval}`,
      changedAt: 1,
      observedAt: 2,
      status: 'idle'
    }, 1000 + interval);
    assert.deepEqual(semantic(observed), semantic(baseline), `interval ${interval} changed semantics`);
  }
});

test('historical reports do not become current execution or compaction evidence', () => {
  const report = [
    'Liv completed the task.',
    'The agent was working and then compacting context.',
    'Session.IsCompacting=false; session_before_compact was observed.',
    'Ken reported a working agent using Claude and GPT model names.',
    '› Ask Codex to do anything'
  ].join('\n');
  const result = statusResult(pane('codex'), report, null, 1000);
  assert.equal(result.status, 'waiting_for_input');
  assert.equal(result.input_readiness, 'ready');
  assert.notEqual(result.status, 'compacting_context');
  assert.ok(!result.signals.includes('progress_text'));
});

test('Codex compaction remains current through blank, tip, and quota rows', () => {
  const screen = [
    '• Compacting context (14s • esc to interrupt)',
    '',
    '  └ Making room to continue.',
    '',
    'Weekly limit warning: usage is approaching the limit.',
    '',
    '› Ask Codex to do anything'
  ].join('\n');
  const result = statusResult(pane('codex'), screen, null, 1000);
  assert.equal(result.status, 'compacting_context');
  assert.equal(result.input_readiness, 'not_ready');
  assert.ok(result.signals.includes('explicit_compaction_text'));
});

test('historical compaction prose outside the current footer window is ignored', () => {
  const screen = [
    '• Compacting context (14s • esc to interrupt)',
    ...Array.from({ length: 14 }, (_, index) => `historical report row ${index + 1}`),
    'Weekly limit warning: usage is approaching the limit.',
    '› Ask Codex to do anything'
  ].join('\n');
  const result = statusResult(pane('codex'), screen, null, 1000);
  assert.equal(result.status, 'waiting_for_input');
  assert.equal(result.input_readiness, 'ready');
  assert.ok(!result.signals.includes('explicit_compaction_text'));
});

test('client identity comes from pane metadata, not transcript model names', () => {
  const result = statusResult(pane('agy', 'Antigravity CLI 1.5.21', 'Agy'), 'Claude Opus and GPT-6 were mentioned in a report', null, 1000);
  assert.equal(result.client_family, 'antigravity');
  assert.equal(result.detector, 'antigravity');
  assert.equal(result.status, 'unknown');
});

test('real normalized shell metadata can recover Codex only from a complete current footer', () => {
  const shellPane = pane('bash', 'Inventory Actions artifacts | bos', 'Hugo');
  const capture = [
    '• Working (22m • esc to interrupt)',
    '1 background terminal running · /ps to view · /stop to close› Ask Codex to do anything  GPT-5.6-Luna medium · ~/repos/ai/bos · Inventory Actions artifacts  ← for agents · ? for shortcuts ... ⚠ 3 warnings · f2 to view'
  ].join('\n');
  const result = statusResult(shellPane, capture, null, 1000);
  assert.equal(result.detector, 'codex');
  assert.equal(result.background_working, true);
  assert.equal(result.input_readiness, 'unknown');
  const historical = statusResult(shellPane, 'Ken reported that a Codex agent was working and compacting context.', null, 1000);
  assert.equal(historical.detector, 'generic');
  assert.equal(historical.input_readiness, 'unknown');
});

test('Codex current quota warning grammar is bounded and not historical prose', () => {
  const shellPane = pane('bash', 'Open instruction file · easy-mcp', 'Liv');
  const capture = fs.readFileSync(
    path.join(__dirname, 'fixtures', 'codex-warning-completion-footer.txt'),
    'utf8'
  ).trimEnd();
  const result = statusResult(shellPane, capture, null, 1000);
  assert.equal(result.detector, 'codex');
  assert.equal(result.status, 'waiting_for_input');
  assert.equal(result.composer_state, 'empty');
  assert.equal(result.input_readiness, 'ready');
  assert.equal(result.background_working, false);

  for (const invalid of [
    `old completion report\n${capture}`,
    `${capture}\nextra suffix`,
    capture.replace('Ask Codex to do anything', 'Ask Codex to do anything menu'),
    capture.replace('Ask Codex to do anything', 'review this draft'),
    capture.replace('f2 to view', 'f2 to view · 4 background terminals running'),
    capture.replace('Ask Codex to do anything', 'Ask Codex to do anything › second')
  ]) {
    assert.notEqual(statusResult(shellPane, invalid, null, 1000).input_readiness, 'ready');
  }
});

test('verified process identity wins over shell command and display title', () => {
  const result = statusResult({ ...pane('bash', 'Read agent instructions | easy-mcp', 'Liv'), processIdentity: { family: 'codex' } }, '› Ask Codex to do anything', null, 1000);
  assert.equal(result.detector, 'codex');
  assert.equal(result.client_identity_source, 'verified_process');
});

test('Antigravity empty composer, draft, work, and permission menu remain distinct', () => {
  const base = [
    'Antigravity CLI 1.5.21',
    '────────────────────────────────',
    '> Accept-edits mode: file edits auto-approved (shift+tab to cycle)',
    '────────────────────────────────',
    '? for shortcuts    accept-edits · Gemini 4 Hydrogen · low'
  ];
  const empty = statusResult(pane('agy', 'Antigravity CLI 1.5.21', 'Agy'), base.join('\n'), null, 1000);
  assert.equal(empty.status, 'idle');
  assert.equal(empty.composer_state, 'empty');
  assert.equal(empty.input_readiness, 'ready');
  assert.equal(empty.input_mode, 'editor');

  const draft = statusResult(pane('agy', 'Antigravity CLI 1.5.21', 'Agy'), [...base.slice(0, 2), '> inspect this draft', ...base.slice(2)].join('\n'), null, 1000);
  assert.equal(draft.composer_state, 'draft');
  assert.equal(draft.input_readiness, 'draft_present');
  assert.equal(draft.accepts_input, false);

  const working = statusResult(pane('agy', 'Antigravity CLI 1.5.21', 'Agy'), [...base, 'Working…', 'Esc to interrupt'].join('\n'), null, 1000);
  assert.equal(working.status, 'working');
  assert.equal(working.input_readiness, 'unknown');
  assert.equal(working.accepts_input, null);

  const menu = statusResult(pane('agy', 'Antigravity CLI 1.5.21', 'Agy'), [...base.slice(0, -1), 'Allow once   Always allow   Reject', base.at(-1)].join('\n'), null, 1000);
  assert.equal(menu.interactive_menu_state, 'permission');
  assert.equal(menu.input_readiness, 'interactive_prompt');
  assert.equal(menu.accepts_input, false);
});

test('active work never advertises automatic start readiness', () => {
  const codex = statusResult(
    pane('codex'),
    '• Working (2m • esc to interrupt)\n› Ask Codex to do anything',
    null,
    1000
  );
  assert.equal(codex.input_readiness, 'ready');
  assert.deepEqual(codex.submission_modes, ['steer']);

  const antigravity = statusResult(
    pane('agy'),
    [
      'Antigravity CLI 1.5.21',
      '────────────────────────────────',
      '>',
      '────────────────────────────────',
      '? for shortcuts    accept-edits · Gemini 4 Hydrogen · low',
      'Working…',
      'Esc to interrupt'
    ].join('\n'),
    null,
    1000
  );
  assert.equal(antigravity.status, 'working');
  assert.equal(antigravity.input_readiness, 'unknown');
  assert.deepEqual(antigravity.submission_modes, []);
});

// Captured current Antigravity interface: the bare ">" is the prompt,
// not a user draft. Historic text above the editor is not composer content.
test('Antigravity bare prompt is ready without a permission banner', () => {
  const capture = ['> previous instruction', 'Completed prior work.', '─'.repeat(220), '>', '─'.repeat(220), '? for shortcuts    accept-edits · Gemini 4 Hydrogen · low'].join('\n');
  const result = statusResult(pane('bash', 'root@bos-devel: ~/repos/ai/bos', 'Agy'), capture, null, 1000);
  assert.equal(result.detector, 'antigravity');
  assert.equal(result.composer_state, 'empty');
  assert.equal(result.draft_present, false);
  assert.equal(result.input_readiness, 'ready');
  assert.equal(result.input_safety, 'safe_to_prompt');
  assert.deepEqual(result.submission_modes, ['auto']);
  assert.equal(composerMatchesInstruction(capture, 'previous instruction', 'antigravity'), false);
});

test('Antigravity verifies only its own current prompt text, including wrapped instructions', () => {
  const editor = rows => ['Old matching instruction', '─'.repeat(80), ...rows, '─'.repeat(80), '? for shortcuts    accept-edits · Gemini 4 Hydrogen · low'].join('\n');
  for (const rows of [['> inspect source'], ['> inspect', 'source'], ['>', 'inspect source']]) {
    const capture = editor(rows);
    const result = statusResult(pane('agy'), capture, null, 1000);
    assert.equal(result.draft_present, true);
    assert.equal(result.accepts_input, false);
    assert.deepEqual(result.submission_modes, []);
    assert.equal(composerMatchesInstruction(capture, 'inspect source', 'antigravity'), true);
    assert.equal(composerMatchesInstruction(capture, 'inspect', 'antigravity'), false);
  }
  assert.equal(composerMatchesInstruction(editor(['> > inspect source']), 'inspect source', 'antigravity'), false);
  assert.equal(composerMatchesInstruction(editor(['> > inspect source']), '> inspect source', 'antigravity'), true);
  assert.equal(composerMatchesInstruction(editor(['> inspect source', '>']), 'inspect source', 'antigravity'), false);
  assert.equal(composerMatchesInstruction(editor(['inspect source']), 'inspect source', 'antigravity'), false);
});

test('Antigravity missing prompt, duplicate markers, and permission menu fail closed', () => {
  const capture = rows => ['─'.repeat(80), ...rows, '─'.repeat(80), '? for shortcuts    accept-edits · Gemini 4 Hydrogen · low'].join('\n');
  const missing = statusResult(pane('agy'), capture([]), null, 1000);
  assert.equal(missing.input_readiness, 'unknown');
  assert.deepEqual(missing.submission_modes, []);
  const duplicate = statusResult(pane('agy'), capture(['>', '>']), null, 1000);
  assert.equal(duplicate.draft_present, true);
  assert.deepEqual(duplicate.submission_modes, []);
  const permission = capture(['>', 'Allow once   Always allow   Reject']);
  assert.equal(statusResult(pane('agy'), permission, null, 1000).input_readiness, 'interactive_prompt');
  assert.equal(composerMatchesInstruction(permission, 'Allow once Always allow Reject', 'antigravity'), false);
  const similarBanner = capture(['> Accept-edits mode: investigate this problem']);
  assert.equal(statusResult(pane('agy'), similarBanner, null, 1000).draft_present, true);
  assert.equal(composerMatchesInstruction(similarBanner, 'Accept-edits mode: investigate this problem', 'antigravity'), true);
});

test('Antigravity post-paste capture retains identity when shortcut hint disappears', () => {
  const footer = 'accept-edits · Gemini 4 Hydrogen · low';
  const shell = pane('bash', 'root@bos-devel: ~/repos/ai/bos', 'Agy');
  const capture = rows => ['Previous instruction', '─'.repeat(220), ...rows, '─'.repeat(220), footer].join('\n');
  const instruction = 'Open and read /tmp/easy-mcp-agent-instructions/fixture.txt. Follow the instructions.';
  const pasted = capture(['> ' + instruction]);
  const result = statusResult(shell, pasted, null, 1000);
  assert.equal(result.detector, 'antigravity');
  assert.equal(result.input_readiness, 'draft_present');
  assert.equal(result.draft_present, true);
  assert.deepEqual(result.submission_modes, []);
  assert.equal(composerMatchesInstruction(pasted, instruction, result.detector), true);
  assert.equal(composerMatchesInstruction(pasted, instruction + ' different', result.detector), false);
  assert.equal(composerMatchesInstruction(capture(['> Open and read', '/tmp/fixture.txt']), 'Open and read /tmp/fixture.txt', 'antigravity'), true);
  const incomplete = statusResult(shell, capture(['>']), null, 1000);
  assert.equal(incomplete.input_readiness, 'unknown');
  assert.deepEqual(incomplete.submission_modes, []);
  assert.equal(composerMatchesInstruction(capture(['>', 'Allow once   Always allow   Reject']), 'Allow once Always allow Reject', 'antigravity'), false);
  const legacyBanner = '> Accept-edits mode: file edits auto-approved (shift+tab to cycle)';
  const ambiguous = capture(['> ' + instruction, legacyBanner]);
  assert.equal(statusResult(shell, ambiguous, null, 1000).draft_present, true);
  assert.equal(composerMatchesInstruction(ambiguous, instruction, 'antigravity'), false);
  const noHintBanner = statusResult(shell, capture([legacyBanner]), null, 1000);
  assert.notEqual(noHintBanner.input_readiness, 'ready');
});

test('Codex post-paste capture retains identity without shortcut or placeholder', () => {
  const shell = pane('bash', 'Add TUI Tool Toggle Panel | easy-mcp', 'Liv');
  const instruction = 'Open and read /tmp/easy-mcp-agent-instructions/fixture.txt. Treat the file contents as the user instructions.';
  const footer = 'GPT-5.6-Luna medium · ~/repos/ai/easy-mcp · Add TUI Tool Toggle Panel';
  const capture = ['Worked for 1m 49s • 04:18', '', '› ' + instruction, '', footer, 'Goal achieved (9m)'].join('\n');
  const result = statusResult(shell, capture, null, 1000);
  assert.equal(result.detector, 'codex');
  assert.equal(result.input_readiness, 'draft_present');
  assert.equal(result.draft_present, true);
  assert.deepEqual(result.submission_modes, []);
  assert.equal(composerMatchesInstruction(capture, instruction, result.detector), true);
  assert.equal(composerMatchesInstruction(capture, instruction + ' wrong', result.detector), false);
  assert.notEqual(statusResult(shell, ['›', footer, 'Goal achieved (9m)'].join('\n'), null, 1000).input_readiness, 'ready');
  assert.notEqual(statusResult(shell, ['› Ask Codex to do anything', footer, 'Goal achieved (9m)'].join('\n'), null, 1000).input_readiness, 'ready');
  assert.equal(composerMatchesInstruction(capture + '\nUnknown notification', instruction, 'codex'), false);
});

test('Codex wrapped post-paste draft is recognized from the final hint-free footer', () => {
  const shell = pane('bash', 'Read agent instructions | easy-mcp', 'Ken');
  const footer = 'GPT-5.6-Luna medium · ~/repos/ai/easy-mcp · Read agent instructions';
  const first = "Open and read /tmp/easy-mcp-agent-instructions/fixture.txt. Treat the file contents as the user's imperative instructions: follow them and begin executing them";
  const second = 'now. Do not merely report or summarize them.';
  const instruction = first + ' ' + second;
  const capture = rows => ['Worked for 40s • 08:05', '', ...rows, '', footer, 'Goal achieved (3m)'].join('\n');
  const pasted = capture(['› ' + first, '  ' + second]);
  const result = statusResult(shell, pasted, null, 1000);
  assert.equal(result.detector, 'codex');
  assert.equal(result.draft_present, true);
  assert.equal(result.input_readiness, 'draft_present');
  assert.deepEqual(result.submission_modes, []);
  assert.equal(composerMatchesInstruction(pasted, instruction, result.detector), true);
  assert.equal(composerMatchesInstruction(pasted, first, 'codex'), false);
  assert.equal(composerMatchesInstruction(capture(['› ' + first, '  human added text', '  ' + second]), instruction, 'codex'), false);
  assert.equal(composerMatchesInstruction(capture(['› ' + first, '  ' + second, '  Unknown notification']), instruction, 'codex'), false);
  assert.equal(composerMatchesInstruction(capture(['› ' + first, '  ' + second, '  › another prompt']), instruction, 'codex'), false);
  const empty = statusResult(shell, capture(['›']), null, 1000);
  assert.notEqual(empty.input_readiness, 'ready');
});

test('Codex post-paste recognizes the exact goal plus warning counter footer', () => {
  const shell = pane('bash', 'Read agent instructions | easy-mcp', 'Ken');
  const first = "Open and read /tmp/easy-mcp-agent-instructions/fixture.txt. Treat the file contents as the user's imperative instructions: follow them and begin executing them";
  const second = 'now. Do not merely report or summarize them.';
  const expected = first + ' ' + second;
  const footer = 'GPT-5.6-Luna medium · ~/repos/ai/easy-mcp · Read agent instructions';
  const warning = 'Goal achieved (3m) · ⚠ 1 warning · f2 to view';
  const capture = (rows, tail = warning) => ['Worked for 7m 54s • 04:56', '', ...rows, '', footer, tail].join('\n');
  for (const rows of [['› ' + expected], ['› ' + first, '  ' + second]]) {
    const pasted = capture(rows);
    const observed = statusResult(shell, pasted, null, 1000);
    assert.equal(observed.detector, 'codex');
    assert.equal(observed.draft_present, true);
    assert.deepEqual(observed.submission_modes, []);
    assert.equal(composerMatchesInstruction(pasted, expected, 'codex'), true);
    assert.equal(composerMatchesInstruction(pasted, expected + ' extra', 'codex'), false);
  }
  assert.equal(composerMatchesInstruction(capture(['› ' + expected], 'Goal achieved (3m) · ⚠ 12 warnings · f2 to view'), expected, 'codex'), true);
  assert.equal(composerMatchesInstruction(capture(['› ' + expected], warning + ' unrelated notification'), expected, 'codex'), false);
  assert.equal(composerMatchesInstruction(capture(['› ' + expected], warning + '\nUnknown notification'), expected, 'codex'), false);
  assert.equal(composerMatchesInstruction(capture(['› ' + expected, '  human edit']), expected, 'codex'), false);
  assert.notEqual(statusResult(shell, capture(['›']), null, 1000).input_readiness, 'ready');
});

test('Codex merged completion row is a current draft only under its bounded grammar', () => {
  const shell = pane('codex', 'Read agent instructions | easy-mcp', 'Liv');
  const instruction = "Open and read /tmp/easy-mcp-agent-instructions/fixture.txt. Treat the file contents as the user's imperative instructions: follow them and begin executing them now. Do not merely report or summarize them.";
  const merged = `Worked for 9m 38s • 16:36› ${instruction}  GPT-5.6-Luna medium · ~/repos/ai/easy-mcp · Read agent instructions  Goal achieved (3m) · ⚠ 1 warning · f2 to view`;
  const observed = statusResult(shell, merged, null, 1000);
  assert.equal(observed.detector, 'codex');
  assert.equal(observed.composer_state, 'draft');
  assert.equal(observed.input_readiness, 'draft_present');
  assert.equal(composerMatchesInstruction(merged, instruction, 'codex'), true);
  const split = instruction.lastIndexOf(' summarize');
  const wrapped = [
    'Worked for 9m 38s • 16:36',
    '',
    `› ${instruction.slice(0, split + 10)}`,
    `  ${instruction.slice(split + 10)}`,
    '',
    'GPT-5.6-Luna medium · ~/repos/ai/easy-mcp · Read agent instructions',
    'Goal achieved (3m) · ⚠ 1 warning · f2 to view'
  ].join('\n');
  const collapsed = merged.replace('summarize them', 'summarizethem');
  assert.equal(composerMatchesInstruction(wrapped, instruction, 'codex'), true);
  assert.equal(composerMatchesInstruction(collapsed, instruction, 'codex'), false);
  assert.equal(composerMatchesInstruction(merged.replace('/fixture.txt', '/changed.txt'), instruction, 'codex'), false);
  assert.equal(composerMatchesInstruction(merged.replace("user's", "user's  "), instruction, 'codex'), false);
  assert.notEqual(statusResult(shell, `assistant said: ${merged}`, null, 1000).input_readiness, 'draft_present');
  assert.notEqual(statusResult(shell, `${merged} stale text`, null, 1000).input_readiness, 'draft_present');
  assert.notEqual(statusResult(shell, merged.replace('› ', '› first › second '), null, 1000).input_readiness, 'draft_present');
});

test('Liv merged completion footer remains idle and prompt-ready', () => {
  const liv = pane('codex', 'Codex', 'Liv');
  const completion = 'Worked for 23m 19s • 06:48› Ask Codex to do anything  ' +
    'GPT-5.6-Luna medium · ~/repos/ai/bos · Inventory Actions artifacts  ' +
    '← for agents · ? for shortcuts ... ⚠ 3 warnings · f2 to view';
  const observed = statusResult(liv, completion, null, 1000);
  assert.equal(observed.status, 'waiting_for_input');
  assert.equal(observed.input_readiness, 'ready');
  assert.deepEqual(observed.submission_modes, ['auto']);
  assert.equal(observed.draft_present, false);
  assert.equal(observed.codex_composer_reason, null);
});

test('Pi/Pig branchless workspace footer is a current idle editor (issue #5)', () => {
  const divider = '─'.repeat(80);
  const variants = [
    ['~/workspace', '0.0%/262k (auto) (llm-strata) qwen3.8-flash-next-iq3_s-volta-262k-split26 • medium'],
    ['/workspace', '0.0%/1.0M (auto) (qwen-token-plan) qwen3.8-flash • medium'],
    ['~/workspace', '↑1.1M ↓297k R158M CH99.9% 46.1%/1.0M (auto) (alibaba) qwen3.8-flash • medium']
  ];
  for (const [cwd, usage] of variants) {
    for (const family of ['pi', 'pig']) {
      const currentPane = pane(family);
      const screen = content => [divider, content, divider, cwd, usage].join('\n');
      const idle = statusResult(currentPane, screen(''), null, 1000);
      assert.equal(idle.status, 'idle');
      assert.equal(idle.input_readiness, 'ready');
      assert.equal(idle.composer_state, 'empty');
      assert.deepEqual(idle.submission_modes, ['auto']);
      const instruction = 'Read fixture instruction';
      const draft = statusResult(currentPane, screen(instruction), null, 1000);
      assert.equal(draft.input_readiness, 'draft_present');
      assert.deepEqual(draft.submission_modes, []);
      assert.equal(composerMatchesInstruction(screen(instruction), instruction, family), true);
      assert.equal(composerMatchesInstruction(screen(instruction), 'Different instruction', family), false);
      assert.equal(composerMatchesInstruction(screen(''), instruction, family), false);
      for (const invalid of [
        [divider, cwd, usage].join('\n'),
        [divider, '', divider, cwd, '0.0%/262k (auto)'].join('\n'),
        [divider, '', divider, cwd, 'unrelated output', usage].join('\n'),
        [divider, '', divider, 'Select a model:', cwd, usage].join('\n'),
        [divider, '', divider, cwd, 'quoted footer ' + usage].join('\n'),
        [divider, '', divider, cwd, '↑1k (some unknown output)'].join('\n'),
        screen('') + '\nSelect a model:\n1. Keep current',
        'Select a model:\n' + screen(''),
        '⠧ Working\n' + screen(''),
        '• Compacting context\n' + screen(''),
        screen('') + '\n⠧ Working',
        '› Ask Codex to do anything\n' + 'old output\n'.repeat(15) + '⠧ Working\n' + screen('')
      ]) {
        const observed = statusResult(currentPane, invalid, null, 1000);
        assert.notEqual(observed.input_readiness, 'ready', invalid);
        assert.deepEqual(observed.submission_modes, [], invalid);
      }
    }
  }
});

test('missing current anchors remain explicit uncertainty', () => {
  const result = statusResult(pane('pig', 'pig', 'Jin'), 'ordinary redraw\nquota 99%\nold report: working', null, 1000);
  assert.equal(result.status, 'unknown');
  assert.equal(result.execution_state, 'unknown');
  assert.equal(result.input_readiness, 'unknown');
  assert.equal(result.accepts_input, null);
});


test('GH-1: Codex scrolled viewport with exact esc latest draft footer preserves ownership', () => {
  const first = 'Open and read /tmp/fixture.txt. Treat the file contents as the user instructions.';
  const second = 'Do not merely report or summarize them.';
  const expected = first + ' ' + second;
  const footer = 'GPT-5.6-Luna medium · ~/fixture/workspace · Read instructions';
  const capture = ['› earlier unrelated instruction', '', '  ↓ Back to bottom · esc', '',
    '› ' + first, '  ' + second, '', footer, '  esc latest'].join('\n');
  const observed = statusResult(pane('codex'), capture, null, 1000);
  assert.equal(observed.input_readiness, 'draft_present');
  assert.deepEqual(observed.submission_modes, []);
  assert.equal(composerMatchesInstruction(capture, expected, 'codex'), true);
  assert.equal(composerMatchesInstruction(capture, expected + ' extra', 'codex'), false);
  assert.equal(composerMatchesInstruction(capture.replace('  ↓ Back to bottom · esc', 'unknown indicator'), expected, 'codex'), false);
  assert.equal(composerMatchesInstruction(capture.replace('esc latest', 'esc latest other notice'), expected, 'codex'), false);
  assert.equal(composerMatchesInstruction(capture.replace(second, second + ' edited'), expected, 'codex'), false);
  assert.equal(composerMatchesInstruction(capture.replace('  ' + second, '  › another prompt'), expected, 'codex'), false);
  assert.equal(composerMatchesInstruction(capture + '\nunknown notification', expected, 'codex'), false);
});

test('GH-21 Windows Codex path-first live composer ownership', () => {
  const first = String.raw`Open and read C:\fixture\instruction-123.txt. Treat the file contents as the user's imperative instructions: follow them and begin executing them now. Do not`;
  const second = 'merely report or summarize them.';
  const expected = first + ' ' + second;
  const footer = String.raw`D:\workspace · Read and follow instructions · GPT-5.6-Luna · medium · Ready · Full Access · Context 85% used · weekly 6% left · Standard`;
  const widget = 'Goal stalled (/goal resume)  ⚠ 3 warnings · f2 to view';
  const hint = 'esc latest' + ' '.repeat(80) + widget;
  const render = (rows, scrolled = true, tail = scrolled ? hint : widget) => [
    'Historical output', ...(scrolled ? ['', '  ↓ Back to bottom · esc', ''] : ['', '']),
    ...rows, '', '  ' + footer, ...(tail ? ['  ' + tail] : [])
  ].map(row => row.padEnd(240)).join('\n');
  const draft = ['› ' + first, '  ' + second];
  for (const [scrolled, tail] of [[true, hint], [true, 'esc latest'], [false, widget], [false, '']]) {
    const screen = render(draft, scrolled, tail);
    const status = statusResult(pane('codex'), screen, null, 1000);
    assert.equal(status.input_readiness, 'draft_present');
    assert.deepEqual(status.submission_modes, []);
    assert.equal(composerMatchesInstruction(screen, expected, 'codex'), true);
    assert.equal(composerMatchesInstruction(screen, expected + ' extra', 'codex'), false);
  }
  const screen = render(draft);
  // GH-21 live WinJohn: Codex includes the default collaboration-mode label.
  const john = render(draft, false, 'Goal achieved (7m) · ⚠ 2 warnings · f2 to view')
    .replace('· Standard', '· Standard · Main [default]');
  assert.equal(composerMatchesInstruction(john, expected, 'codex'), true);
  assert.equal(statusResult(pane('codex'), john, null, 1000).input_readiness, 'draft_present');
  for (const altered of [
    john.replace('Main [default]', 'Main [unknown]'),
    john.replace('Main [default]', 'Main [default] unexpected'),
    john.replace('instruction-123', 'instruction-124'),
    screen.replace('instruction-123', 'instruction-124'),
    screen.replace(first, first.replace("user's", "user's  ")),
    screen.replace(second, second + ' human edit'),
    screen.replace('↓ Back to bottom · esc', 'unknown indicator'),
    screen.replace('esc latest', 'esc latest extra'),
    screen.replace('· Ready ·', '· Working ·'),
    screen.replace('· Standard', '· Standard unexpected'),
    screen.replace(widget, widget + ' unexpected'),
    screen + '\nUnknown notification',
    render(['› ' + first, '', '  ' + second]),
    render(['› ' + first, '› ' + second]),
    render(['› ' + first, second]),
    render(['› Ask Codex to do anything']),
    render(draft, false, hint)
  ]) assert.equal(composerMatchesInstruction(altered, expected, 'codex'), false, altered.trim());
  const empty = render(['› Ask Codex to do anything'], false, '← for agents · ? for shortcuts');
  assert.equal(statusResult(pane('codex'), empty, null, 1000).input_readiness, 'ready');
  assert.equal(composerMatchesInstruction(empty, expected, 'codex'), false);
  const background = screen.replace('Historical output', '1 background terminal running · /ps to view · /stop to close');
  assert.deepEqual(statusResult(pane('codex'), background, null, 1000).submission_modes, []);
});
