'use strict';
// Same launcher lifecycle used by easy-mcp.js and tui.js, without their
// initial machine-wide old-instance cleanup or interactive terminal UI.
// Only tests with private HOME/storage and a disposable port use this file.
const path = require('node:path');
const { startManagedServer } = require('../lib/managed-server');
const managed = startManagedServer({
  args: [path.join(__dirname, '..', 'server.js')],
  env: process.env,
  enabled: process.env.TEST_MANAGED_RESTART === '1',
  stdio: ['ignore', 'ignore', 'ignore'],
  onExit: code => process.exit(code)
});
process.on('SIGTERM', () => managed.stop());
process.on('SIGINT', () => managed.stop());
