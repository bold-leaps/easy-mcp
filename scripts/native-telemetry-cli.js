#!/usr/bin/env node
'use strict';

const http = require('node:http');

const args = process.argv.slice(2);
const command = args.shift();
function value(name, required = true) {
  const index = args.indexOf(name);
  const result = index >= 0 ? args[index + 1] : process.env[`EASY_MCP_NATIVE_${name.slice(2).replaceAll('-', '_').toUpperCase()}`];
  if (required && !result) throw new Error(`missing ${name}`);
  return result || '';
}
function request(method, route, body, headers = {}) {
  const base = new URL(value('--url'));
  if (base.hostname !== '127.0.0.1' && base.hostname !== 'localhost' && base.hostname !== '::1') throw new Error('URL must be loopback');
  const data = body == null ? '' : JSON.stringify(body);
  return new Promise((resolve, reject) => {
    const req = http.request({ hostname: base.hostname, port: base.port || 80, method, path: route, headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data), ...headers } }, res => {
      let text = ''; res.on('data', chunk => { text += chunk; });
      res.on('end', () => { const parsed = text ? JSON.parse(text) : {}; if (res.statusCode < 200 || res.statusCode >= 300) reject(new Error(`${res.statusCode}: ${parsed.error || 'request failed'}`)); else resolve(parsed); });
    });
    req.on('error', reject); req.end(data);
  });
}

(async () => {
  if (!['pair', 'register', 'revoke'].includes(command)) throw new Error('usage: native-telemetry-cli.js pair|register|revoke --url http://127.0.0.1:PORT ...');
  if (command === 'pair') console.log(JSON.stringify(await request('POST', '/api/native-telemetry/pairing', { client_family: value('--family'), agent_id: value('--agent-id', false) }, { 'x-easy-mcp-admin': value('--admin-secret') }), null, 2));
  if (command === 'register') console.log(JSON.stringify(await request('POST', '/native-telemetry/v1/register', { pairing_code: value('--pairing-code'), project_root: value('--project'), client_family: value('--family'), client_version: value('--version', false), agent_id: value('--agent-id', false), client_session_id: value('--session-id') }), null, 2));
  if (command === 'revoke') console.log(JSON.stringify(await request('POST', '/api/native-telemetry/revoke', { token: value('--token') }, { 'x-easy-mcp-admin': value('--admin-secret') }), null, 2));
})().catch(error => { console.error(error.message); process.exitCode = 1; });
