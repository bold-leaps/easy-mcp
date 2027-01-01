'use strict';

// Windows Zellij can take over two seconds to enumerate a populated session.
// Keep subprocesses bounded while allowing the display cache to remain fresh
// during a capture. Consequential actions still request their own inventory.
function inventoryPolicy(platform = process.platform) {
  return platform === 'win32'
    ? { timeoutMs: 10000, refreshMs: 5000, maxAgeMs: 15000, tuiMaxAgeMs: 15000, settingsTimeoutMs: 20000 }
    : { timeoutMs: 2000, refreshMs: 1000, maxAgeMs: 2000, tuiMaxAgeMs: 3000, settingsTimeoutMs: 4000 };
}

module.exports = { inventoryPolicy };
