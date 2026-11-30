'use strict';

const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { configure, write, getLoggerSettings, timestampName } = require('../lib/logger');

test('logging: writes bounded metadata to timestamped files with verbosity', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-logs-'));
  try {
    configure({ directory: dir, verbosity: 'info' });
    const file = getLoggerSettings().file;
    assert.match(path.basename(file), /^\d{4}-\d{2}-\d{2}_\d{2}-\d{2}-\d{2}\.log$/);
    write('debug', 'hidden_debug', { tool: 'not-visible-at-info' });
    write('info', 'tool_call', { tool: 'read_file', prompt: 'not logged', authorization: 'not logged' });
    let body = fs.readFileSync(file, 'utf8');
    assert.match(body, /"event":"tool_call"/);
    assert.doesNotMatch(body, /not logged|not-visible-at-info/);

    configure({ directory: dir, verbosity: 'debug' });
    write('debug', 'transport', { route: '/mcp', method: 'POST' });
    body = fs.readFileSync(getLoggerSettings().file, 'utf8');
    assert.match(body, /"event":"transport"/);
    assert.strictEqual(timestampName().endsWith('.log'), true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
