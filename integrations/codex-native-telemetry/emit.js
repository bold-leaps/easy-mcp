'use strict';

const { mapCodexHook, MAX_INPUT_BYTES } = require('./mapper');
const { emitTelemetry } = require('./outbox');

let body = '';
let bytes = 0;
process.stdin.setEncoding('utf8');
process.stdin.on('data', chunk => { bytes += Buffer.byteLength(chunk); if (bytes <= MAX_INPUT_BYTES) body += chunk; });
process.stdin.on('end', () => {
  if (bytes > MAX_INPUT_BYTES) return;
  let input; try { input = body.trim() ? JSON.parse(body) : {}; } catch { return; }
  let event; try { event = mapCodexHook(input, bytes); } catch { return; }
  emitTelemetry(event, { dataDir: process.env.PLUGIN_DATA }, () => {});
});
