'use strict';

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const root = path.resolve(__dirname, '..');
const timeoutMs = 120000;
const allTests = fs.readdirSync(path.join(root, 'test')).filter(file => /^test-.*\.js$/.test(file)).sort().map(file => path.join('test', file));
const headless = path.join('test', 'test-tui-headless.js');
const regular = allTests.filter(file => file !== headless);

function run(files) {
  return new Promise(resolve => {
    const child = spawn(process.execPath, ['--test', ...files], { cwd: root, detached: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    child.stdout.on('data', chunk => { process.stdout.write(chunk); output += chunk; });
    child.stderr.on('data', chunk => { process.stderr.write(chunk); output += chunk; });
    let timedOut = false;
    let forceTimer = null;
    const killGroup = signal => { if (child.pid) { try { process.kill(-child.pid, signal); } catch { child.kill(signal); } } };
    const timer = setTimeout(() => { timedOut = true; killGroup('SIGTERM'); forceTimer = setTimeout(() => killGroup('SIGKILL'), 2000); forceTimer.unref(); }, timeoutMs);
    child.on('close', (code, signal) => { clearTimeout(timer); if (forceTimer) clearTimeout(forceTimer); resolve({ code, signal, timedOut, output }); });
  });
}

(async () => {
  const headlessResult = await run([headless]);
  let unavailable = false;
  if (headlessResult.code !== 0 && /Cannot find module ['"]@xterm\/headless['"]/.test(headlessResult.output)) {
    unavailable = true;
    console.log('UNAVAILABLE: test/test-tui-headless.js requires @xterm/headless, which is not installed; it was not silently omitted.');
  } else if (headlessResult.code !== 0 || headlessResult.timedOut) {
    process.exitCode = 1;
    throw new Error(`headless test failed${headlessResult.timedOut ? ' by timeout' : ''}`);
  }
  const regularResult = await run(regular);
  if (regularResult.code !== 0 || regularResult.timedOut) {
    process.exitCode = 1;
    throw new Error(`bounded regression failed${regularResult.timedOut ? ' by timeout' : ''}`);
  }
  const output = path.join(root, 'release/browser-manual-v1.2/TEST-RESULTS.md');
  fs.mkdirSync(path.dirname(output), { recursive: true });
  fs.writeFileSync(output, `# Packaging test results\n\n- Regular bounded suite: passed\n- Optional headless TUI suite: ${unavailable ? 'unavailable (@xterm/headless is not installed)' : 'passed'}\n- Per-process timeout: ${timeoutMs} ms\n`);
})().catch(error => { console.error(error.message); process.exitCode = 1; });
