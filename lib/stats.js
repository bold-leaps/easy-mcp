'use strict';

let totalCalls = 0;
let totalErrors = 0;
const recentCalls = []; // { ts, tool, ok, ms }

function recordCall(tool, ok, ms) {
  totalCalls++;
  if (!ok) totalErrors++;
  recentCalls.unshift({ ts: new Date().toISOString(), tool, ok, ms });
  if (recentCalls.length > 100) recentCalls.length = 100;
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
