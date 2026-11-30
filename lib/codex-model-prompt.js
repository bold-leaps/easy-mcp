'use strict';

const ANSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const POLICIES = new Set(['disabled', 'manual', '1', '2', '3']);
const MODEL_PATTERN = 'gpt-[a-z0-9][a-z0-9._-]*';

function normalizeLines(value) {
  return String(value || '')
    .replace(ANSI_RE, '')
    .replace(/\r/g, '')
    .split('\n')
    .map(line => line.replace(/[\t ]+/g, ' ').trim())
    .filter(Boolean);
}

function classifyCodexModelPrompt(value) {
  const lines = normalizeLines(value);
  const unknown = { state: 'unknown', reason: 'incomplete_or_unrecognized' };
  if (lines.length < 6) return unknown;

  // Accept a wrapped footer only when it ends the active capture.
  let footerStart = -1;
  for (let index = Math.max(0, lines.length - 3); index < lines.length; index += 1) {
    const footer = lines.slice(index).join(' ');
    if (/^(?:enter|return)\s+select\s*[·•]\s*esc\s+back$/i.test(footer)) footerStart = index;
  }
  if (footerStart < 0) return unknown;

  // Require one active heading and a compact complete menu body.
  const body = lines.slice(0, footerStart);
  const headingIndices = body.flatMap((line, index) =>
    /^approaching rate limits$/i.test(line) ? [index] : []
  );
  if (headingIndices.length !== 1) return unknown;
  const headingIndex = headingIndices[0];
  if (body.length - headingIndex > 22) return unknown;
  const preceding = body.slice(0, headingIndex);
  if (preceding.some(line => /(?:previous output|quoted|transcript|command output|history)/i.test(line))) return unknown;

  // Match the question even when terminal width wraps its text.
  const optionStart = line => /^[›❯>]?[ ]*[123]\.[ ]/.test(line);
  const firstOption = body.findIndex((line, index) => index > headingIndex && optionStart(line));
  if (firstOption < 0) return unknown;
  const question = body.slice(headingIndex + 1, firstOption).join(' ');
  const questionMatch = question.match(new RegExp(
    `^switch to (${MODEL_PATTERN}) for lower credit usage\\?$`, 'i'
  ));
  if (!questionMatch) return unknown;
  const model = questionMatch[1];

  // Group each numbered choice with harmless wrapped description lines.
  const optionIndices = body.flatMap((line, index) => optionStart(line) ? [index] : []);
  if (optionIndices.length !== 3) return unknown;
  const groups = optionIndices.map((start, index) => body.slice(
    start,
    optionIndices[index + 1] ?? body.length
  ));
  const normalizedOptions = groups.map(group => group.join(' '));
  if (!new RegExp(`^[›❯>]?[ ]*1\\. Switch to ${escapeRegExp(model)} Fast and affordable model for easier tasks\\.$`, 'i').test(normalizedOptions[0])) return unknown;
  if (!/^[›❯>]?[ ]*2\. Keep current model$/i.test(normalizedOptions[1])) return unknown;
  if (!/^[›❯>]?[ ]*3\. Keep current model \(never show again\) Hide future rate limit reminders about switching models$/i.test(normalizedOptions[2])) return unknown;
  if (normalizedOptions.some(line => /(?:permission|approval|sandbox|delete|credential|payment|purchase|consent)/i.test(line))) return unknown;

  const options = groups.map((group, index) => ({
    number: index + 1,
    selected: /^[›❯>]/.test(group[0])
  }));
  const selected = options.filter(option => option.selected);
  if (selected.length !== 1) return unknown;

  // Hash semantic menu content without the moving highlight marker.
  const block = body.slice(headingIndex);
  return {
    state: 'recognized_candidate',
    model,
    selected_option: selected[0].number,
    occurrence_fingerprint: hash([...block, ...lines.slice(footerStart)].map(line =>
      line.replace(/^[›❯>]\s*/, '')
    ).join('\n'))
  };
}

function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function hash(value) {
  return require('crypto').createHash('sha256').update(value).digest('hex');
}

function normalizePolicy(value) {
  return POLICIES.has(String(value)) ? String(value) : '2';
}

module.exports = {
  classifyCodexModelPrompt,
  normalizePolicy,
  POLICIES
};
