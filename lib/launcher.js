'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const https = require('https');
const { spawnSync, execFile } = require('child_process');

function checkForUpdate(currentVersion) {
  const configFile = path.join(os.homedir(), '.easy-mcp', 'config.json');
  let cfg = {};
  try { cfg = JSON.parse(fs.readFileSync(configFile, 'utf8')); } catch {}
  const req = https.get('https://api.github.com/repos/mrkaylabs/easy-mcp/releases/latest', {
    headers: { 'User-Agent': 'easy-mcp' },
    timeout: 4000
  }, (res) => {
    let body = '';
    res.on('data', d => { body += d; });
    res.on('end', () => {
      try {
        const rel = JSON.parse(body);
        const latest = String(rel.tag_name || '').replace(/^v/, '');
        const relId = rel.id;
        const seenId = cfg.lastSeenReleaseId;
        if (latest && (latest !== currentVersion || (seenId && relId && relId !== seenId))) {
          console.log(`\nUpdate available: v${latest} (you have v${currentVersion}).`);
          console.log('To update, delete the npx cache folder, then run the same command again:');
          console.log(process.platform === 'win32' ? '  %LocalAppData%\\npm-cache\\_npx' : '  ~/.npm/_npx');
        }
        if (relId && relId !== seenId) {
          cfg.lastSeenReleaseId = relId;
          try {
            fs.mkdirSync(path.dirname(configFile), { recursive: true });
            fs.writeFileSync(configFile, JSON.stringify(cfg, null, 2));
          } catch {}
        }
      } catch {}
    });
  });
  req.on('error', () => {});
  req.on('timeout', () => req.destroy());
}

function openBrowser(url) {
  const cmd = process.platform === 'win32' ? 'cmd' : process.platform === 'darwin' ? 'open' : 'xdg-open';
  const cmdArgs = process.platform === 'win32' ? ['/c', 'start', '', url] : [url];
  execFile(cmd, cmdArgs, () => {});
}

function findFreePort(start) {
  return new Promise((resolve) => {
    const tryPort = (port, left) => {
      const srv = require('net').createServer();
      srv.once('error', () => {
        if (left > 0) tryPort(port + 1, left - 1);
        else resolve(start);
      });
      srv.once('listening', () => srv.close(() => resolve(port)));
      srv.listen(port, '127.0.0.1');
    };
    tryPort(start, 20);
  });
}

function killOldInstances(port, { preserveTunnelPids = [] } = {}) {
  // One Easy MCP at a time: stop any previous server/tunnel from an older run.
  try {
    if (process.platform === 'win32') {
      const preserved = preserveTunnelPids.map(Number).join(',');
      const ps = [
        `Get-CimInstance Win32_Process | Where-Object { (($_.Name -eq 'node.exe' -and $_.CommandLine -like '*easy-mcp*server.js*') -or ($_.Name -eq 'cloudflared.exe' -and $_.CommandLine -like '*tunnel*--url*')) -and $_.ProcessId -notin @(${preserved || '-1'}) } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue }`,
        `Get-NetTCPConnection -LocalPort ${port} -State Listen -ErrorAction SilentlyContinue | ForEach-Object { $p = Get-Process -Id $_.OwningProcess -ErrorAction SilentlyContinue; if ($p -and $p.ProcessName -eq 'node') { Stop-Process -Id $p.Id -Force -ErrorAction SilentlyContinue } }`,
      ].join('; ');
      spawnSync('powershell.exe', ['-NoProfile', '-Command', ps], { windowsHide: true });
    } else {
      spawnSync('pkill', ['-f', '^node .*easy-mcp.*server\\.js']);
      const preserve = new Set(preserveTunnelPids.map(Number));
      const parentOf = (pid) => {
        try {
          const fields = fs.readFileSync(`/proc/${pid}/stat`, 'utf8').match(/^\d+ \([^)]*\)\s+\S\s+(\d+)/);
          return fields ? Number(fields[1]) : 0;
        } catch { return 0; }
      };
      const isPreservedDescendant = (pid) => {
        const seen = new Set();
        let current = Number(pid);
        while (current > 1 && !seen.has(current)) {
          if (preserve.has(current)) return true;
          seen.add(current);
          current = parentOf(current);
        }
        return false;
      };
      const processes = spawnSync('ps', ['-eo', 'pid=,args='], { encoding: 'utf8' }).stdout || '';
      for (const line of processes.split('\n')) {
        const match = line.trim().match(/^(\d+)\s+(.*)$/);
        if (!match || preserve.has(Number(match[1])) || isPreservedDescendant(Number(match[1]))) continue;
        if (!/cloudflared.*tunnel.*--url/.test(match[2])) continue;
        try { process.kill(Number(match[1]), 'SIGTERM'); } catch {}
      }
      // Kill a node process still listening on our port (relative-path launches).
      const out = spawnSync('ss', ['-tlnp'], { encoding: 'utf8' }).stdout || '';
      for (const line of out.split('\n')) {
        if (!line.includes(`:${port} `)) continue;
        const m = line.match(/pid=(\d+)/);
        if (!m) continue;
        try {
          const cmd = fs.readFileSync(`/proc/${m[1]}/cmdline`, 'utf8');
          if (cmd.includes('node')) process.kill(Number(m[1]), 'SIGKILL');
        } catch {}
      }
    }
  } catch {}
}

module.exports = {
  checkForUpdate,
  openBrowser,
  findFreePort,
  killOldInstances
};
