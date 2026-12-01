'use strict';

const { write } = require('./logger');

let totalCalls = 0;
let totalErrors = 0;
const recentCalls = []; // { ts, tool, ok, ms, preview?, preview_truncated? }

function recordCall(tool, ok, ms, safePreview = null) {
  totalCalls++;
  if (!ok) totalErrors++;
  const entry = { ts: new Date().toISOString(), tool, ok, ms };
  if (safePreview && typeof safePreview.preview === 'string' && safePreview.preview) {
    entry.preview = safePreview.preview.slice(0, 512);
    entry.preview_truncated = safePreview.truncated === true;
  }
  recentCalls.unshift(entry);
  if (recentCalls.length > 100) recentCalls.length = 100;
  write(ok ? 'info' : 'warn', 'tool_call', { tool, ok, duration_ms: ms });
}

function getStats() {
  return {
    totalCalls,
    totalErrors,
    recentCalls
  };
}

module.exports = {
  recordCall,
  getStats
};
