'use strict';

// Windows does not support fsync on the read-only directory handle used by
// the POSIX metadata publication path. Use the documented Win32 write-through
// move instead. Keep the helper fixed: paths are data in the child environment,
// never interpolated into PowerShell/C# code, and no shell or profile is loaded.
const path = require('node:path');
const { spawnSync } = require('node:child_process');

const SCRIPT = `
$ErrorActionPreference = 'Stop'
try {
  Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class EasyMcpMetadataMove {
  [DllImport("kernel32.dll", EntryPoint="MoveFileExW", CharSet=CharSet.Unicode, ExactSpelling=true, SetLastError=true)]
  [return: MarshalAs(UnmanagedType.Bool)]
  public static extern bool MoveFileEx(string source, string destination, uint flags);
}
'@
  if (-not [EasyMcpMetadataMove]::MoveFileEx($env:EASY_MCP_MOVE_SOURCE, $env:EASY_MCP_MOVE_DESTINATION, 9)) {
    $code = [Runtime.InteropServices.Marshal]::GetLastWin32Error()
    [Console]::Error.WriteLine("MoveFileExW failed: " + $code)
    exit 1
  }
  exit 0
} catch {
  [Console]::Error.WriteLine("Win32 metadata publication helper failed")
  exit 2
}
`;
const ENCODED = Buffer.from(SCRIPT, 'utf16le').toString('base64');

function replaceWindowsMetadata(source, destination, dependencies = {}) {
  const from = path.resolve(source);
  const to = path.resolve(destination);
  const platform = dependencies.platform || process.platform;
  if (platform !== 'win32' || from === to ||
      path.dirname(from) !== path.dirname(to)) {
    throw new Error('Windows metadata publication requires distinct same-directory paths');
  }
  const environment = dependencies.env || process.env;
  const systemRoot = environment.SystemRoot;
  if (!systemRoot || !path.isAbsolute(systemRoot)) {
    throw new Error('Windows metadata publication requires SystemRoot');
  }
  const powershell = path.join(systemRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
  // MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH; never COPY_ALLOWED.
  // The caller has already fsynced the temporary file under its existing lock.
  const run = dependencies.spawnSync || spawnSync;
  const result = run(powershell, [
    '-NoLogo', '-NoProfile', '-NonInteractive', '-EncodedCommand', ENCODED
  ], {
    windowsHide: true,
    shell: false,
    timeout: 15000,
    maxBuffer: 64 * 1024,
    encoding: 'utf8',
    env: { ...environment,
      EASY_MCP_MOVE_SOURCE: path.toNamespacedPath(from),
      EASY_MCP_MOVE_DESTINATION: path.toNamespacedPath(to)
    }
  });
  if (result.error || result.status !== 0 || result.signal) {
    // No fallback rename or automatic replay: timeout/termination may have
    // occurred after publication, so the caller must reconcile actual state.
    const reason = result.error?.code || (result.signal ? 'terminated' : 'native_failure');
    const error = new Error(`Windows write-through metadata publication not confirmed (${reason})`);
    error.code = 'WINDOWS_METADATA_PUBLICATION_UNCONFIRMED';
    throw error;
  }
}

module.exports = { replaceWindowsMetadata };
