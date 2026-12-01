'use strict';

// Count actual UTF-8 bytes of the stored JSON array, including its framing.
// This is a serialized-data budget, not an estimate of JavaScript heap use.
const MAX_RETAINED_BYTES = 256 * 1024;

function assertRetentionLimits(maxEvents, maxBytes) {
  if (!Number.isSafeInteger(maxEvents) || maxEvents < 1 ||
      !Number.isSafeInteger(maxBytes) || maxBytes < 2) {
    throw new RangeError('invalid native telemetry retention capacity');
  }
}

function eventBytes(event) {
  return Buffer.byteLength(JSON.stringify(event), 'utf8');
}

function resetRetention(session) {
  session.events = [];
  session.retainedBytes = 2;
}

function retainEvent(session, event, maxEvents, maxBytes) {
  const size = eventBytes(event);
  // Reject before changing history or the caller's sequence/cursor.
  if (size + 2 > maxBytes) throw new Error('telemetry event exceeds retention capacity');

  session.retainedBytes += size + (session.events.length ? 1 : 0);
  session.events.push(event);
  while (session.events.length > maxEvents || session.retainedBytes > maxBytes) {
    const removed = session.events.shift();
    session.retainedBytes -= eventBytes(removed) + (session.events.length ? 1 : 0);
  }
}

module.exports = { MAX_RETAINED_BYTES, assertRetentionLimits, resetRetention, retainEvent };
