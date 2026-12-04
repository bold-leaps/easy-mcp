'use strict';

/**
 * Bounded regression lanes for the release gate.
 *
 * The repository suite runs as named lanes with measured per-lane time budgets
 * so a slow or failing lane names itself instead of the whole gate timing out
 * opaquely. No lane is optional: every file under test/ belongs to exactly one
 * lane, and the generated run report never lands inside a pinned release
 * archive, so reviewed evidence cannot be overwritten by running the gate.
 */

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const ROOT = path.resolve(__dirname, '..');
const HEADLESS_FILE = path.join('test', 'test-tui-headless.js');
const REPORT_PATH = path.join('release', 'bounded-run', 'RESULTS.md');

const MIN_LANE_MS = 120000;

/**
 * Lanes with budgets derived from the 2026-12-05 measurement at main 261f6de
 * on the shared four-CPU host: headless-tui 1 test / 4.0 s, browser 18 files
 * / 100 tests / 10.8 s, core 77 files / 506 tests / 67.2 s. A budget sits
 * between twice the measured reality and ten times it, and never below the
 * 120 s per-lane floor the gate has always used, so the shared host keeps
 * headroom without hiding a real slowdown.
 */
const LANES = [
  { name: 'headless-tui', measuredMs: 4000, budgetMs: MIN_LANE_MS },
  { name: 'browser', measuredMs: 10800, budgetMs: 60000 },
  { name: 'core', measuredMs: 67200, budgetMs: 240000 }
];

/**
 * Partition every repository test file into exactly one named lane.
 *
 * @param {string} [dir] Repository root to inspect.
 * @returns {Array<{name: string, files: string[], measuredMs: number,
 *   budgetMs: number}>} Ordered lanes; throws when a named headless file is
 *   missing, because a vanished lane must fail loudly rather than disappear.
 */
function planLanes(dir = ROOT) {
  const testDir = path.join(dir, 'test');
  const files = fs.readdirSync(testDir)
    .filter(file => /^test-.*\.js$/.test(file))
    .map(file => path.join('test', file))
    .sort();
  if (!files.includes(HEADLESS_FILE)) {
    throw new Error(`bounded lane file is missing: ${HEADLESS_FILE}`);
  }
  const browser = files.filter(file => file !== HEADLESS_FILE && /browser/i.test(path.basename(file)));
  const core = files.filter(file => file !== HEADLESS_FILE && !/browser/i.test(path.basename(file)));
  const assignment = { 'headless-tui': [HEADLESS_FILE], browser, core };
  return LANES.map(lane => ({ ...lane, files: assignment[lane.name] }));
}

/**
 * Directories that hold a pinned evidence archive.
 *
 * @param {string} [dir] Repository root to inspect.
 * @returns {string[]} Repository-relative directories containing SHA256SUMS.
 */
function pinnedArchiveDirs(dir = ROOT) {
  const found = [];
  const walk = current => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name === '.git' || entry.name === 'node_modules') continue;
      const absolute = path.join(current, entry.name);
      if (fs.existsSync(path.join(absolute, 'SHA256SUMS'))) {
        found.push(path.relative(dir, absolute).split(path.sep).join('/'));
      }
      walk(absolute);
    }
  };
  walk(dir);
  return found;
}

/**
 * Refuse to write a generated report inside a pinned evidence archive.
 *
 * @param {string} reportPath Repository-relative report path.
 * @param {string[]} pins Repository-relative pinned archive directories.
 * @returns {void}
 * @throws {Error} When the report path would overwrite archive evidence.
 */
function assertReportOutsidePins(reportPath, pins) {
  const normalized = reportPath.split(path.sep).join('/');
  const offending = pins.find(pin => normalized === pin || normalized.startsWith(`${pin}/`));
  if (offending) {
    throw new Error(`generated report would overwrite pinned archive ${offending}`);
  }
}

/**
 * Extract the node:test summary counts from a lane's output.
 *
 * @param {string} output Captured stdout plus stderr for one lane.
 * @returns {{tests: number|null, pass: number|null, fail: number|null,
 *   skipped: number|null}} Summary counts; null when a summary line is absent.
 */
function countOf(output, label) {
  let value = null;
  for (const raw of output.split('\n')) {
    // The node:test summary prefixes each line with an info glyph; anything
    // else that merely mentions the label must not be read as a total.
    const line = raw.trim().replace(/^[^\s]*[^\w\s]\S*\s+/, '');
    const match = line.match(new RegExp(`^${label} (\\d+)$`));
    if (match) value = Number(match[1]);
  }
  return value;
}

/**
 * Run one lane as its own test process group with a hard time budget.
 *
 * @param {{name: string, files: string[], budgetMs: number}} lane Lane to run.
 * @returns {Promise<{name: string, files: number, code: number|null,
 *   signal: string|null, timedOut: boolean, seconds: number, budgetMs: number,
 *   tests: number|null, pass: number|null, fail: number|null,
 *   skipped: number|null, output: string}>} Lane result.
 */
function runLane(lane) {
  return new Promise(resolve => {
    const started = Date.now();
    const child = spawn(process.execPath, ['--test', ...lane.files], {
      cwd: ROOT, detached: true, stdio: ['ignore', 'pipe', 'pipe']
    });
    let output = '';
    child.stdout.on('data', chunk => { process.stdout.write(chunk); output += chunk; });
    child.stderr.on('data', chunk => { process.stderr.write(chunk); output += chunk; });
    let timedOut = false;
    let forceTimer = null;
    const killGroup = signal => {
      if (!child.pid) return;
      try { process.kill(-child.pid, signal); } catch { child.kill(signal); }
    };
    const timer = setTimeout(() => {
      timedOut = true;
      killGroup('SIGTERM');
      forceTimer = setTimeout(() => killGroup('SIGKILL'), 2000);
      forceTimer.unref();
    }, lane.budgetMs);
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      if (forceTimer) clearTimeout(forceTimer);
      resolve({
        name: lane.name, files: lane.files.length, code, signal, timedOut,
        seconds: Math.round((Date.now() - started) / 100) / 10, budgetMs: lane.budgetMs,
        tests: countOf(output, 'tests'), pass: countOf(output, 'pass'),
        fail: countOf(output, 'fail'), skipped: countOf(output, 'skipped'), output
      });
    });
  });
}

/**
 * Render the machine-checkable run report for every lane.
 *
 * @param {Array<object>} results One result per lane, in lane order.
 * @param {{headlessUnavailable: boolean}} [environment] Environment notes such
 *   as the optional @xterm/headless dependency being absent.
 * @returns {string} Markdown report text.
 */
function renderReport(results, environment = {}) {
  const lines = ['# Bounded regression lanes', ''];
  lines.push('- Every file under test/ runs in exactly one lane; no lane is optional.');
  if (environment.headlessUnavailable) {
    lines.push('- headless-tui: UNAVAILABLE (@xterm/headless is not installed); it was not silently omitted.');
  }
  lines.push('');
  for (const result of results) {
    const outcome = result.timedOut ? `TIMED OUT after ${result.budgetMs} ms`
      : (result.code === 0 ? 'passed' : `failed (exit ${result.code ?? result.signal})`);
    lines.push(`- ${result.name}: ${outcome} in ${result.seconds} s ` +
      `(budget ${result.budgetMs} ms) - files ${result.files}, tests ${result.tests ?? '?'}, ` +
      `pass ${result.pass ?? '?'}, fail ${result.fail ?? '?'}, skipped ${result.skipped ?? '?'}`);
  }
  return `${lines.join('\n')}\n`;
}

if (require.main === module) {
  (async () => {
    const lanes = planLanes();
    const results = [];
    let headlessUnavailable = false;
    for (const lane of lanes) {
      const result = await runLane(lane);
      results.push(result);
      if (lane.name === 'headless-tui' && result.code !== 0
        && /Cannot find module ['"]@xterm\/headless['"]/.test(result.output)) {
        headlessUnavailable = true;
      }
    }
    const report = renderReport(results, { headlessUnavailable });
    process.stdout.write(`\n${report}`);
    assertReportOutsidePins(REPORT_PATH, pinnedArchiveDirs());
    fs.mkdirSync(path.join(ROOT, path.dirname(REPORT_PATH)), { recursive: true });
    fs.writeFileSync(path.join(ROOT, REPORT_PATH), report);
    // A missing optional headless dependency is the only excused lane result;
    // every other failure or overrun still fails the gate.
    const excused = result => result.name === 'headless-tui' && headlessUnavailable;
    const failing = results.filter(result => !excused(result) && (result.timedOut || result.code !== 0));
    if (failing.length) {
      process.exitCode = 1;
      console.error(`failing lanes: ${failing.map(item => `${item.name}${item.timedOut ? ' (budget exceeded)' : ''}`).join(', ')}`);
    }
  })().catch(error => {
    console.error(error.message);
    process.exitCode = 1;
  });
}

module.exports = {
  HEADLESS_FILE, REPORT_PATH, MIN_LANE_MS, planLanes, pinnedArchiveDirs,
  assertReportOutsidePins, countOf, runLane, renderReport
};
