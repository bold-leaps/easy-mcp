'use strict';

const EVENTS = new Set(['SessionStart', 'UserPromptSubmit', 'PreToolUse', 'PostToolUse', 'Stop', 'SessionEnd']);
const MAX_INPUT_BYTES = 16 * 1024;
const MAX_ID = 160;

function bounded(value, max = MAX_ID) { return typeof value === 'string' ? value.slice(0, max) : null; }

function mapCodexHook(input, rawBytes = 0) {
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new Error('Codex hook input must be an object');
  if (rawBytes > MAX_INPUT_BYTES) throw new Error('Codex hook input exceeds bounded size');
  const event = bounded(input.hook_event_name, 40);
  const sessionId = bounded(input.session_id);
  if (!EVENTS.has(event)) throw new Error('unsupported Codex hook event');
  if (!sessionId) throw new Error('Codex hook session_id is required');
  const turnId = bounded(input.turn_id);
  const fields = { execution: event === 'Stop' || event === 'SessionEnd' ? 'unknown' : event === 'SessionStart' ? 'unknown' : 'working', settlement: 'unknown', readiness: 'unknown', source: 'codex-hook' };
  if (event === 'SessionStart') fields.session_state = 'working';
  if (event === 'SessionEnd') fields.session_state = 'closed';
  return { event_type: 'codex.' + event, session_id: sessionId, turn_id: turnId, fields, idempotency_key: [sessionId, turnId || '-', event].join(':'), source: 'codex-hook' };
}

module.exports = { EVENTS, MAX_INPUT_BYTES, mapCodexHook };
