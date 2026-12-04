'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFileSync, spawnSync } = require('node:child_process');
const { SupervisorPlanStore } = require('../lib/supervisor-plan-store');
const { SupervisorLeaseStore } = require('../lib/supervisor-lease-store');
const { prepareOfflineManifestCopy } = require('../lib/supervisor-manifest-migration');

test('P15-M3: conservative offline-copy preparation enforces SupervisorLeaseStore release, private parent, and adversarial refusals', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-m3-'));
  const planFile = path.join(dir, 'plan.json');
  const outputFile = path.join(dir, 'plan.migrated.json');
  const leaseFile = path.join(dir, 'lease.json');
  const linkFile = path.join(dir, 'plan.link.json');
  const linkDir = path.join(dir, 'link-dir');
  const publicDir = path.join(dir, 'public-dir');
  const scope = { installation_id: 'fixture-install', workspace_id: '/fixture', supervisor_scope: 'fixture-supervisor' };

  try {
    const planStore = new SupervisorPlanStore({ file: planFile, scope });
    const v1Path = path.join(__dirname, '..', 'docs', 'plans', 'acceptance-backlog-v1.json');
    const v2Path = path.join(__dirname, '..', 'docs', 'plans', 'acceptance-backlog-v2.json');
    const v1Manifest = JSON.parse(fs.readFileSync(v1Path, 'utf8'));
    const nextManifest = JSON.parse(fs.readFileSync(v2Path, 'utf8'));
    planStore.seedManifest(v1Manifest);
    const sourceBefore = fs.readFileSync(planFile, 'utf8');

    const leaseStore = new SupervisorLeaseStore({ file: leaseFile, scope });
    const claimed = leaseStore.claim({ owner_id: 'sup-1', expected_revision: 0, lease_ms: 60000 });

    // Active lease from SupervisorLeaseStore refuses
    assert.throws(() => prepareOfflineManifestCopy({ planFile, outputFile, leaseFile, expectedScope: scope, expectedRevision: 0, previousManifest: v1Manifest, nextManifest }), /active_supervisor_lease/);

    // Release lease via SupervisorLeaseStore
    leaseStore.release({ owner_id: 'sup-1', fence_generation: claimed.lease.fence_generation, expected_revision: claimed.state.revision });

    // Non-private output parent refuses
    fs.mkdirSync(publicDir, { mode: 0o755 });
    fs.chmodSync(publicDir, 0o755);
    assert.throws(() => prepareOfflineManifestCopy({ planFile, outputFile: path.join(publicDir, 'out.json'), leaseFile, expectedScope: scope, expectedRevision: 0, previousManifest: v1Manifest, nextManifest }), /output_parent_not_private/);

    // Symlink parent and symlink input refuse
    fs.symlinkSync(dir, linkDir);
    assert.throws(() => prepareOfflineManifestCopy({ planFile, outputFile: path.join(linkDir, 'out.json'), leaseFile, expectedScope: scope, expectedRevision: 0, previousManifest: v1Manifest, nextManifest }), /output_parent_unsafe/);
    fs.symlinkSync(planFile, linkFile);
    assert.throws(() => prepareOfflineManifestCopy({ planFile: linkFile, outputFile, leaseFile, expectedScope: scope, expectedRevision: 0, previousManifest: v1Manifest, nextManifest }), /plan_file_symlink_refused/);

    // Subprocess CLI: unknown/duplicate/missing args refuse
    const cliPath = path.join(__dirname, '..', 'scripts', 'migrate-supervisor-manifest.js');
    const badUnknown = spawnSync(process.execPath, [cliPath, '--bogus', '1'], { encoding: 'utf8' });
    assert.notEqual(badUnknown.status, 0);
    assert.ok(badUnknown.stderr.includes('unknown_argument:--bogus'));

    const badDup = spawnSync(process.execPath, [cliPath, '--input', planFile, '--input', planFile], { encoding: 'utf8' });
    assert.notEqual(badDup.status, 0);
    assert.ok(badDup.stderr.includes('duplicate_argument:--input'));

    // Subprocess CLI: valid offline-copy preparation succeeds and leaves source untouched
    const cliOut = execFileSync(process.execPath, [
      cliPath,
      '--input', planFile,
      '--output', outputFile,
      '--lease-file', leaseFile,
      '--previous-manifest', v1Path,
      '--next-manifest', v2Path,
      '--expected-installation-id', scope.installation_id,
      '--expected-workspace-id', scope.workspace_id,
      '--expected-supervisor-scope', scope.supervisor_scope,
      '--expected-revision', '0'
    ], { encoding: 'utf8' });
    const res = JSON.parse(cliOut.trim());
    assert.equal(res.status, 'prepared_offline_copy');
    assert.equal(res.sourcePreserved, true);
    assert.equal(res.previousRevision, 0);
    assert.equal(res.nextRevision, 1);
    assert.equal(fs.readFileSync(planFile, 'utf8'), sourceBefore, 'source plan file must remain untouched');
    assert.equal(fs.statSync(outputFile).mode & 0o777, 0o600);
    assert.equal(new SupervisorPlanStore({ file: outputFile, scope }).read().revision, 1);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
