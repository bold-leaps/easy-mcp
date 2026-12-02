'use strict';

const { mapCodexHook } = require('../integrations/codex-native-telemetry/mapper');

const CODEX_SUPPORTED_VERSION = '0.172.0';

const NATIVE_ADAPTER_MANIFEST_VERSION = 1;

// These manifests describe only the surfaces verified by the checked-in
// adapters. They are capability evidence, not an activation switch: native
// interfaces remain disabled until a human explicitly enables a reviewed,
// authenticated integration for the exact client instance.
const NATIVE_ADAPTER_MANIFESTS = Object.freeze([
  Object.freeze({
    manifest_version: NATIVE_ADAPTER_MANIFEST_VERSION,
    family: 'codex',
    version: CODEX_SUPPORTED_VERSION,
    source: 'codex-hook',
    activation: 'manual_opt_in',
    telemetry: Object.freeze({ execution: true, settlement: true, session_state: true, readiness: false, draft: false, compaction: false, goals: false }),
    commands: Object.freeze({ compaction: false, new_session: false, bootstrap: false, goals: false }),
    limitations: Object.freeze(['Hooks do not prove readiness or the current TUI composer state.', 'Stop is settlement evidence, not proof of idle input readiness.'])
  }),
  Object.freeze({
    manifest_version: NATIVE_ADAPTER_MANIFEST_VERSION,
    family: 'pig',
    version: '0.5.1+1.3.0.1402973a',
    source: 'pig-extension',
    activation: 'manual_opt_in',
    telemetry: Object.freeze({ execution: true, settlement: true, session_state: true, readiness: true, draft: false, compaction: true, goals: false }),
    commands: Object.freeze({ compaction: false, new_session: false, bootstrap: false, goals: false }),
    limitations: Object.freeze(['The extension reports its explicit idle signal but does not expose composer draft state.', 'Recovery and goal commands remain unavailable until a verified native command surface exists.'])
  })
]);

function nativeCapabilityManifests() {
  return JSON.parse(JSON.stringify(NATIVE_ADAPTER_MANIFESTS));
}

function nativeCapabilityManifest(family, version) {
  const found = NATIVE_ADAPTER_MANIFESTS.find(item => item.family === family && item.version === version);
  return found ? JSON.parse(JSON.stringify(found)) : {
    manifest_version: NATIVE_ADAPTER_MANIFEST_VERSION,
    family: typeof family === 'string' ? family.slice(0, 40) : null,
    version: typeof version === 'string' ? version.slice(0, 80) : null,
    supported: false,
    reason: 'unsupported_client_version'
  };
}

function codexHookToTelemetry(input = {}) {
  return mapCodexHook(input, Buffer.byteLength(JSON.stringify(input)));
}

function pigSupport({ executablePresent = false, extensionApiVerified = false } = {}) {
  return { supported: Boolean(executablePresent && extensionApiVerified), installed_client: executablePresent ? 'PiG' : null, readiness_signal: Boolean(executablePresent && extensionApiVerified), reason: executablePresent && !extensionApiVerified ? 'PiG is installed, but its extension ABI has not been verified in this environment.' : executablePresent ? null : 'No PiG executable was found.' };
}

module.exports = { CODEX_SUPPORTED_VERSION, NATIVE_ADAPTER_MANIFEST_VERSION, nativeCapabilityManifests, nativeCapabilityManifest, codexHookToTelemetry, pigSupport };
