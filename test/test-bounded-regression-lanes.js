'use strict';

// Plan 14/16 regression-capacity controls: the bounded release gate must name
// its lanes, cover every test file exactly once, keep budgets tied to measured
// reality, and never write generated output over pinned archive evidence.

const test = require('node:test');
const assert = require('node:assert/strict');
const childProcess = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');

const REPO = path.resolve(__dirname, '..');

// Importing the gate must not start it: a gate that runs on import cannot be
// reasoned about, tested, or composed, and would recurse inside its own suite.
test('importing the bounded gate does not start any lane', () => {
  const realSpawn = childProcess.spawn;
  let spawns = 0;
  childProcess.spawn = (...args) => { spawns += 1; return realSpawn(...args); };
  try {
    const gate = require('../scripts/run-bounded-tests.js');
    assert.equal(typeof gate.planLanes, 'function');
    assert.equal(typeof gate.runLane, 'function');
    assert.equal(spawns, 0, 'no lane may start on import');
  } finally { childProcess.spawn = realSpawn; }
});

// Capacity must never cost coverage: every test file belongs to exactly one
// lane, and no lane may be empty or point at a file that no longer exists.
test('the lanes partition every repository test file exactly once', () => {
  const gate = require('../scripts/run-bounded-tests.js');
  const lanes = gate.planLanes(REPO);
  const onDisk = fs.readdirSync(path.join(REPO, 'test'))
    .filter(file => /^test-.*\.js$/.test(file))
    .map(file => path.join('test', file))
    .sort();
  const assigned = lanes.flatMap(lane => lane.files);
  assert.deepEqual([...assigned].sort(), onDisk, 'every test file runs in exactly one lane');
  assert.equal(new Set(assigned).size, assigned.length, 'no test file is in two lanes');
  for (const lane of lanes) {
    assert.ok(lane.files.length > 0, `lane ${lane.name} is empty`);
    for (const file of lane.files) {
      assert.ok(fs.existsSync(path.join(REPO, file)), `lane ${lane.name} names a missing file`);
    }
  }
  const browser = lanes.find(lane => lane.name === 'browser');
  assert.ok(browser.files.length >= 18, 'the browser lane stays addressable by name');
});

// A budget below measured reality turns a healthy suite into a timeout; a
// budget far above it hides a real slowdown. Both are refused, with a floor so
// a small lane still gets the absolute budget the gate has always allowed.
test('lane budgets stay tied to their recorded measurement', () => {
  const gate = require('../scripts/run-bounded-tests.js');
  for (const lane of gate.planLanes(REPO)) {
    assert.ok(lane.measuredMs > 0, `lane ${lane.name} has no measurement`);
    assert.ok(lane.budgetMs >= 2 * lane.measuredMs,
      `lane ${lane.name} budget ${lane.budgetMs} ms cannot fit its measured ${lane.measuredMs} ms`);
    assert.ok(lane.budgetMs <= Math.max(10 * lane.measuredMs, gate.MIN_LANE_MS),
      `lane ${lane.name} budget ${lane.budgetMs} ms is far above its measured ${lane.measuredMs} ms`);
  }
});

// Running the gate must not overwrite reviewed release evidence.
test('the generated report can never land inside a pinned archive', () => {
  const gate = require('../scripts/run-bounded-tests.js');
  const pins = gate.pinnedArchiveDirs(REPO);
  assert.ok(pins.some(pin => pin.includes('browser-manual')), 'the browser archives stay pinned');
  gate.assertReportOutsidePins(gate.REPORT_PATH, pins);
  assert.throws(() => gate.assertReportOutsidePins(
    'release/browser-manual-v1.3/TEST-RESULTS.md', pins
  ), /pinned archive/);
  assert.ok(gate.REPORT_PATH.startsWith('release/bounded-run/'),
    'generated gate output stays in its own generated directory');
});

// A lane that overruns must name itself, with counts, so the gate stays
// diagnosable instead of reporting one anonymous failure.
test('the report names every lane with counts and its own budget outcome', () => {
  const gate = require('../scripts/run-bounded-tests.js');
  const report = gate.renderReport([
    { name: 'headless-tui', files: 1, code: 1, signal: null, timedOut: false, seconds: 4.1, budgetMs: 120000, tests: 1, pass: 0, fail: 1, skipped: 0 },
    { name: 'browser', files: 18, code: null, signal: 'SIGTERM', timedOut: true, seconds: 60, budgetMs: 60000, tests: null, pass: null, fail: null, skipped: null },
    { name: 'core', files: 77, code: 0, signal: null, timedOut: false, seconds: 67.2, budgetMs: 240000, tests: 506, pass: 505, fail: 1, skipped: 10 }
  ]);
  assert.match(report, /headless-tui: failed \(exit 1\) in 4\.1 s/);
  assert.match(report, /browser: TIMED OUT after 60000 ms/);
  assert.match(report, /core: passed in 67\.2 s \(budget 240000 ms\) - files 77, tests 506/);
  assert.match(report, /tests null|tests \?/, 'missing counts are reported as missing, never invented');
  assert.match(report, /exactly one lane/);
  assert.ok(report.length < 1200, 'the report stays bounded');
});

// The published prerelease notes must describe where the gate report actually
// goes, instead of promising that running the gate rewrites archive evidence.
test('published release notes name the gate report path, not archive evidence', () => {
  const packager = require('../scripts/package-browser-manual.js');
  const text = packager.notes('0'.repeat(40));
  assert.match(text, /release\/bounded-run\/RESULTS\.md/);
  assert.doesNotMatch(text, /bounded test runner writes TEST-RESULTS\.md/);
  assert.match(text, /running the gate never rewrites it/);
});

// Summary extraction reads the runner's own summary and never invents a total.
test('lane counting reads the summary block and refuses to invent totals', () => {
  const gate = require('../scripts/run-bounded-tests.js');
  const sample = ['# Subtest x', 'ok 1 - x', '# Subtests of y', 'ok 2 - y',
    '\nℹ tests 506', 'ℹ pass 505', 'ℹ fail 1', 'ℹ skipped 10', 'ℹ duration_ms 67229'].join('\n');
  assert.equal(gate.countOf(sample, 'tests'), 506);
  assert.equal(gate.countOf(sample, 'pass'), 505);
  assert.equal(gate.countOf(sample, 'fail'), 1);
  assert.equal(gate.countOf(sample, 'skipped'), 10);
  assert.equal(gate.countOf('no summary here', 'tests'), null);
  assert.equal(gate.countOf('ℹ tests 9\nsome log line mentioning tests 400\n', 'tests'), 9);
});
