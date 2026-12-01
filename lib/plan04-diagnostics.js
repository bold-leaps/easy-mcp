'use strict';

const crypto = require('crypto');

const DEFAULT_MODEL_PROMPT_POLICY = '2';
const DIAGNOSTIC_MESSAGE = 'Codex reports a background terminal is still running. Please inspect your own background processes and report whether it is part of unfinished work, an unrelated intentionally persistent service, or a leftover from a completed task. Do not stop or change anything; report the purpose/status and whether accepting new work is safe.';
const MODEL_POLICIES = new Set(['disabled', 'manual', '1', '2', '3']);
const ANSI_RE = /\u001b\[[0-?]*[ -/]*[@-~]/g;

function digest(value) { return crypto.createHash('sha256').update(JSON.stringify(value)).digest('hex'); }
function clean(value) { return String(value || '').replace(ANSI_RE, '').replace(/\r/g, ''); }

function observeBackground({ backgroundWorking, foregroundInputReady, activeForeground = false, targetIdentity, generation }) {
  if (!backgroundWorking) return { state: 'not_needed', reason: 'no_background_observation' };
  if (!targetIdentity || !generation) return { state: 'blocked', reason: 'target_continuity_unknown' };
  if (activeForeground || foregroundInputReady !== true) return { state: 'blocked', reason: 'foreground_not_verified_safe' };
  return { state: 'diagnostic_candidate', target_identity: String(targetIdentity), generation: String(generation), reason: 'background_only_with_fresh_empty_foreground' };
}

function prepareBackgroundDiagnostic({ observation, authorizedDelivery = false }) {
  if (observation?.state !== 'diagnostic_candidate') throw new Error('background_diagnostic_not_ready');
  if (authorizedDelivery !== true) throw new Error('explicit_diagnostic_authorization_required');
  const key = digest({ target_identity: observation.target_identity, generation: observation.generation, kind: 'background_terminal_diagnostic' });
  return { kind: 'background_terminal_diagnostic', message: DIAGNOSTIC_MESSAGE, dedupe_key: key, target_identity: observation.target_identity, generation: observation.generation, delivery: 'authorized_fixture_plan', mutates_background_processes: false };
}

function evaluateBackgroundReply({ observation, reply, targetIdentity, generation, foregroundInputReady, disposition }) {
  const allowed = new Set(['unfinished_work', 'unrelated_persistent_service', 'leftover_completed_task', 'unknown']);
  if (observation?.state !== 'diagnostic_candidate' || String(targetIdentity) !== observation.target_identity || String(generation) !== observation.generation) return { state: 'blocked', reason: 'diagnostic_observation_stale' };
  if (foregroundInputReady !== true || !allowed.has(disposition)) return { state: 'blocked', reason: 'fresh_foreground_or_explicit_disposition_required' };
  return { state: disposition === 'unrelated_persistent_service' || disposition === 'leftover_completed_task' ? 'assignment_reviewable' : 'assignment_blocked', disposition, reply: String(reply || '').slice(0, 1000), requires_supervisor_assignment: true, mutates_background_processes: false };
}

function classifyModelPrompt(screen) {
  const lines = clean(screen).split('\n');
  const meaningful = lines.map((line, index) => ({ line: line.trim(), index })).filter(item => item.line);
  const tail = meaningful.slice(-14);
  const heading = tail.findIndex(item => /^approaching rate limits$/i.test(item.line));
  const switchLine = tail.find((item, index) => index > heading && /^switch to [\w.-]+ for lower credit usage\?$/i.test(item.line));
  const options = tail.filter(item => /^\s*[›>]??\s*[123]\.\s+\S/.test(item.line)).map(item => ({ selected: /^[›>]\s*/.test(item.line), line: item.line.replace(/^[›>]\s*/, '') }));
  const footer = tail.some(item => /^enter select\s*[·.]\s*esc back$/i.test(item.line));
  const footerAtBottom = footer && /^enter select\s*[·.]\s*esc back$/i.test(tail.at(-1)?.line || '');
  if (heading < 0 || !switchLine || options.length !== 3 || !footerAtBottom) return { state: 'unknown', reason: 'incomplete_active_menu' };
  const parsed = options.map(item => item.line.match(/^([123])\.\s+(.+)$/));
  if (parsed.some(match => !match) || parsed.map(match => match[1]).join('') !== '123' || options.filter(item => item.selected).length !== 1) return { state: 'unknown', reason: 'ambiguous_menu_options' };
  const model = switchLine.line.match(/^switch to ([\w.-]+)/i)[1];
  const selected = Number(options.find(item => item.selected).line[0]);
  const occurrence = digest({ model, options: parsed.map(match => match[2]), selected, footer: true });
  return { state: 'recognized_candidate', model, selected_option: selected, options: parsed.map(match => match[2]), occurrence_fingerprint: occurrence };
}

function prepareModelSelection({ screen, policy = DEFAULT_MODEL_PROMPT_POLICY, authorizedDelivery = false, seenOccurrences = [] }) {
  const effective = String(policy || DEFAULT_MODEL_PROMPT_POLICY);
  if (!MODEL_POLICIES.has(effective)) throw new Error('invalid_model_prompt_policy');
  if (effective === 'disabled' || effective === 'manual') return { state: 'manual_required', policy: effective };
  const menu = classifyModelPrompt(screen);
  if (menu.state !== 'recognized_candidate') return { state: 'blocked', reason: menu.reason };
  if (authorizedDelivery !== true) return { state: 'blocked', reason: 'explicit_model_prompt_authorization_required', occurrence_fingerprint: menu.occurrence_fingerprint };
  if (seenOccurrences.includes(menu.occurrence_fingerprint)) return { state: 'already_attempted', occurrence_fingerprint: menu.occurrence_fingerprint };
  return { state: 'authorized_fixture_plan', policy: effective, selected_option: effective, occurrence_fingerprint: menu.occurrence_fingerprint, model: menu.model, requires_verified_menu_action: true, arbitrary_keys_allowed: false, live_delivery_enabled: false };
}

module.exports = { DEFAULT_MODEL_PROMPT_POLICY, DIAGNOSTIC_MESSAGE, observeBackground, prepareBackgroundDiagnostic, evaluateBackgroundReply, classifyModelPrompt, prepareModelSelection };
