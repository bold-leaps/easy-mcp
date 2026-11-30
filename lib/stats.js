'use strict';

const { write } = require('./logger');

let totalCalls = 0;
let totalErrors = 0;
const recentCalls = []; // { ts, tool, ok, ms }

function recordCall(tool, ok, ms) {
  totalCalls++;
  if (!ok) totalErrors++;
  recentCalls.unshift({ ts: new Date().toISOString(), tool, ok, ms });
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
