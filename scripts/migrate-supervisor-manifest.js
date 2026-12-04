#!/usr/bin/env node
'use strict';

const { prepareOfflineManifestCopy, readBoundedRegularFile } = require('../lib/supervisor-manifest-migration');

const VALUE_FLAGS = new Set([
  '--input',
  '--output',
  '--lease-file',
  '--previous-manifest',
  '--next-manifest',
  '--expected-installation-id',
  '--expected-workspace-id',
  '--expected-supervisor-scope',
  '--expected-revision'
]);

function parseArgs(argv) {
  const seen = new Set();
  const values = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (!VALUE_FLAGS.has(arg)) {
      throw new Error(`unknown_argument:${arg}`);
    }
    if (seen.has(arg)) {
      throw new Error(`duplicate_argument:${arg}`);
    }
    if (i + 1 >= argv.length) {
      throw new Error(`missing_value:${arg}`);
    }
    seen.add(arg);
    values[arg] = argv[++i];
  }
  for (const flag of VALUE_FLAGS) {
    if (!values[flag]) throw new Error(`missing_required_argument:${flag}`);
  }
  const expectedRevision = Number(values['--expected-revision']);
  if (!Number.isSafeInteger(expectedRevision) || expectedRevision < 0) {
    throw new Error('invalid_expected_revision');
  }
  return {
    planFile: values['--input'],
    outputFile: values['--output'],
    leaseFile: values['--lease-file'],
    previousManifestFile: values['--previous-manifest'],
    nextManifestFile: values['--next-manifest'],
    expectedScope: {
      installation_id: values['--expected-installation-id'],
      workspace_id: values['--expected-workspace-id'],
      supervisor_scope: values['--expected-supervisor-scope']
    },
    expectedRevision
  };
}

if (require.main === module) {
  try {
    const opts = parseArgs(process.argv.slice(2));
    const previousManifest = JSON.parse(readBoundedRegularFile(opts.previousManifestFile, 'previous_manifest'));
    const nextManifest = JSON.parse(readBoundedRegularFile(opts.nextManifestFile, 'next_manifest'));
    const result = prepareOfflineManifestCopy({
      planFile: opts.planFile,
      outputFile: opts.outputFile,
      leaseFile: opts.leaseFile,
      expectedScope: opts.expectedScope,
      expectedRevision: opts.expectedRevision,
      previousManifest,
      nextManifest
    });
    console.log(JSON.stringify(result));
  } catch (err) {
    console.error(JSON.stringify({ error: err.message }));
    process.exit(1);
  }
}

module.exports = { parseArgs };
