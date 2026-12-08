'use strict';

const http = require('node:http');
const fs = require('node:fs');

// The authenticated local dashboard is not sufficient by itself: another
// launcher may own the requested port. Require the exact spawned child's
// PID in the existing server-generation field. Never log the body or keys.
function waitForLocalServer(port, token, adminSecret, child, timeoutMs = 10000) {
  return new Promise((resolve, reject) => {
    let settled = false, active = null, retry = null;
    const finish = (error, data) => {
      if (settled) return;
      settled = true;
      clearTimeout(deadline);
      clearTimeout(retry);
      active?.destroy();
      error ? reject(error) : resolve(data);
    };
    const deadline = setTimeout(() => finish(new Error('Easy MCP server did not become ready')), timeoutMs);
    const alive = () => Number.isSafeInteger(child?.pid) && child.pid > 0 &&
      child.exitCode == null && !child.signalCode;
    const schedule = () => {
      if (!settled && !retry) retry = setTimeout(() => { retry = null; probe(); }, 100);
    };
    function probe() {
      if (settled) return;
      if (!alive()) return finish(new Error('Easy MCP server exited before becoming ready'));
      let done = false;
      const again = () => { if (!done) { done = true; schedule(); } };
      const request = http.get({ host: '127.0.0.1', port, path: '/api/dashboard',
        headers: { Authorization: `Bearer ${token}`, 'X-Easy-Mcp-Admin': adminSecret },
        timeout: 1000, agent: false }, response => {
        let body = '';
        response.setEncoding('utf8');
        response.on('data', chunk => {
          body += chunk;
          if (Buffer.byteLength(body) > 2 * 1024 * 1024) { response.destroy(); again(); }
        });
        response.on('error', again);
        response.on('aborted', again);
        response.on('end', () => {
          if (done || settled) return;
          let data;
          try { data = JSON.parse(body); } catch {}
          if (response.statusCode === 200 && data?.status === 'online' &&
              typeof data.serverGeneration === 'string' &&
              data.serverGeneration.startsWith(`${child.pid}-`) && alive()) {
            done = true;
            finish(null, data);
          } else again();
        });
      });
      active = request;
      request.on('error', again);
      request.on('timeout', () => request.destroy(new Error('readiness probe timed out')));
    }
    probe();
  });
}

// A failed contender must not unlink metadata belonging to another server.
// This is best-effort cleanup, not a process-lifetime or lock authority.
function cleanupOwnedServerMetadata(file, pid) {
  try {
    const current = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (Number(current.pid) !== pid) return false;
    fs.unlinkSync(file);
    return true;
  } catch { return false; }
}

module.exports = { waitForLocalServer, cleanupOwnedServerMetadata };
