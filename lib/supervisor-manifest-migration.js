'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { SupervisorPlanStore } = require('./supervisor-plan-store');

const MAX_FILE_BYTES = 2 * 1024 * 1024;

function scopeEqual(a, b) {
  return Boolean(
    a && b &&
    a.installation_id === b.installation_id &&
    a.workspace_id === b.workspace_id &&
    a.supervisor_scope === b.supervisor_scope
  );
}

function readBoundedRegularFile(filePath, label) {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0);
  let fd;
  try {
    fd = fs.openSync(filePath, flags);
  } catch (err) {
    if (err?.code === 'ELOOP') throw new Error(`${label}_symlink_refused`);
    if (err?.code === 'ENOENT') throw new Error(`${label}_not_found`);
    throw err;
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw new Error(`${label}_not_regular_file`);
    if (st.size > MAX_FILE_BYTES) throw new Error(`${label}_exceeds_max_bytes`);
    return fs.readFileSync(fd, 'utf8');
  } finally {
    fs.closeSync(fd);
  }
}

function isPidAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid < 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function verifyLeaseQuiescence({ leaseFile, expectedScope, now = Date.now() } = {}) {
  if (!leaseFile || typeof leaseFile !== 'string') {
    throw new Error('lease_file_required_for_quiescence');
  }
  if (!fs.existsSync(leaseFile)) {
    throw new Error('lease_file_missing_quiescence_unproven');
  }
  const raw = readBoundedRegularFile(leaseFile, 'lease_file');
  let lease;
  try {
    lease = JSON.parse(raw);
  } catch {
    throw new Error('invalid_lease_file');
  }
  if (
    !lease || typeof lease !== 'object' ||
    lease.schema_version !== 1 ||
    !Number.isSafeInteger(lease.revision) || lease.revision < 0 ||
    !Number.isSafeInteger(lease.fence_generation) || lease.fence_generation < 0 ||
    !scopeEqual(lease.scope, expectedScope)
  ) {
    throw new Error('invalid_lease_schema_or_scope');
  }
  const hasOwner = typeof lease.owner_id === 'string' && lease.owner_id.length > 0;
  if (hasOwner && (!Number.isSafeInteger(lease.owner_pid) || lease.owner_pid < 1 || !Number.isFinite(lease.expires_at))) {
    throw new Error('incoherent_lease_owner_state');
  }
  if (!hasOwner && (lease.owner_pid != null || lease.expires_at != null)) {
    throw new Error('incoherent_lease_owner_state');
  }
  if (hasOwner && lease.expires_at > now) {
    throw new Error('active_supervisor_lease');
  }
  if (hasOwner && isPidAlive(lease.owner_pid)) {
    throw new Error('owner_process_still_alive');
  }
  return { quiescent: true, revision: lease.revision };
}

// Conservative offline-copy preparation only.
// Prerequisite: operator has stopped the supervisor runtime and verified lease quiescence.
// Never replaces live state automatically.
function prepareOfflineManifestCopy({
  planFile,
  outputFile,
  leaseFile,
  expectedScope,
  expectedRevision,
  previousManifest,
  nextManifest,
  now = Date.now()
} = {}) {
  if (!planFile || typeof planFile !== 'string') throw new Error('plan_file_required');
  if (!outputFile || typeof outputFile !== 'string') throw new Error('output_file_required');
  if (!expectedScope || typeof expectedScope !== 'object') throw new Error('expected_scope_required');
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) throw new Error('expected_revision_required');
  if (!previousManifest || typeof previousManifest !== 'object' || Array.isArray(previousManifest)) throw new Error('previous_manifest_required');
  if (!nextManifest || typeof nextManifest !== 'object' || Array.isArray(nextManifest)) throw new Error('next_manifest_required');

  const resolvedPlan = path.resolve(planFile);
  const resolvedOutput = path.resolve(outputFile);
  const resolvedLease = path.resolve(leaseFile || '');
  if (resolvedPlan === resolvedOutput || resolvedLease === resolvedOutput || resolvedPlan === resolvedLease) {
    throw new Error('alias_path_refused');
  }

  const outputParent = path.dirname(resolvedOutput);
  if (!fs.existsSync(outputParent)) throw new Error('output_parent_not_found');
  const parentStat = fs.lstatSync(outputParent);
  if (parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
    throw new Error('output_parent_unsafe');
  }
  if (typeof process.getuid === 'function' && parentStat.uid !== process.getuid()) {
    throw new Error('output_parent_owner_mismatch');
  }
  if ((parentStat.mode & 0o077) !== 0) {
    throw new Error('output_parent_not_private');
  }
  if (fs.existsSync(resolvedOutput)) {
    if (fs.lstatSync(resolvedOutput).isSymbolicLink()) throw new Error('output_file_symlink_refused');
    throw new Error('output_file_already_exists');
  }

  verifyLeaseQuiescence({ leaseFile: resolvedLease, expectedScope, now });

  // Single bounded read of source; no re-read race between validation and copy.
  const sourceRaw = readBoundedRegularFile(resolvedPlan, 'plan_file');
  let sourceState;
  try {
    sourceState = JSON.parse(sourceRaw);
  } catch {
    throw new Error('invalid_plan_manifest');
  }
  if (!scopeEqual(sourceState.scope, expectedScope)) {
    throw new Error('source_scope_mismatch');
  }
  if (sourceState.revision !== expectedRevision) {
    throw new Error('source_revision_mismatch');
  }

  let createdOutput = false;
  try {
    fs.writeFileSync(resolvedOutput, sourceRaw, { flag: 'wx', mode: 0o600 });
    createdOutput = true;
    const store = new SupervisorPlanStore({ file: resolvedOutput, scope: expectedScope });
    const current = store.read();
    const migrated = store.migrateManifest({
      previous_manifest: previousManifest,
      next_manifest: nextManifest,
      expected_revision: current.revision
    });
    return {
      status: 'prepared_offline_copy',
      sourcePreserved: true,
      outputFile: resolvedOutput,
      previousRevision: current.revision,
      nextRevision: migrated?.state?.revision ?? store.read().revision
    };
  } catch (err) {
    if (createdOutput) {
      try { fs.unlinkSync(resolvedOutput); } catch {}
    }
    throw err;
  }
}

module.exports = { verifyLeaseQuiescence, prepareOfflineManifestCopy, readBoundedRegularFile };
