#!/usr/bin/env node
/*
 * Easy MCP — Terminal User Interface (TUI)
 *
 * Provides a rich, interactive terminal dashboard to monitor and configure
 * the Easy MCP server without needing a web browser.
 *
 * Usage:
 *   node tui.js [--port 9494] [--token <token>] [--admin-secret <secret>]
 */
'use strict';

const { startTui } = require('./lib/tui');

const args = process.argv.slice(2);
function argValue(name, fallback) {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] ? args[i + 1] : fallback;
}

const port = Number(process.env.EASY_MCP_PORT || argValue('--port', '9494'));
const token = argValue('--token', process.env.EASY_MCP_TOKEN || '');
const adminSecret = argValue('--admin-secret', process.env.EASY_MCP_ADMIN_SECRET || '');

startTui({ port, adminSecret, token });
