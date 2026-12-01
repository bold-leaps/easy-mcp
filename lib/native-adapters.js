'use strict';

const { mapCodexHook } = require('../integrations/codex-native-telemetry/mapper');

const CODEX_SUPPORTED_VERSION = '0.172.0';

function codexHookToTelemetry(input = {}) {
  return mapCodexHook(input, Buffer.byteLength(JSON.stringify(input)));
}

function pigSupport({ executablePresent = false, extensionApiVerified = false } = {}) {
  return { supported: Boolean(executablePresent && extensionApiVerified), installed_client: executablePresent ? 'PiG' : null, readiness_signal: Boolean(executablePresent && extensionApiVerified), reason: executablePresent && !extensionApiVerified ? 'PiG is installed, but its extension ABI has not been verified in this environment.' : executablePresent ? null : 'No PiG executable was found.' };
}

module.exports = { CODEX_SUPPORTED_VERSION, codexHookToTelemetry, pigSupport };
