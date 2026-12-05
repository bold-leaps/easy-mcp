# Windows metadata helper

This directory contains the Rust source for the packaged
`native/windows-metadata-move.exe`. The executable is intentionally committed
because Easy MCP distributions must not require Rust on end-user systems.

Rebuild on native Windows with the pinned Rust toolchain family installed:

```powershell
cargo build --manifest-path native/windows-metadata-move/Cargo.toml --release
Copy-Item native/windows-metadata-move/target/release/easy-mcp-windows-metadata-move.exe native/windows-metadata-move.exe
Get-FileHash -Algorithm SHA256 native/windows-metadata-move.exe
```

The runtime accepts only the package-relative executable and verifies this
SHA-256 before every invocation:

`acee552c5beefa59b495a96f47923c6192d8925d12a64609de98ce65860a9484`

The repository root `.cargo/config.toml` selects the MSVC target, enables
static CRT linking, and passes `/Brepro` while disabling PDB emission.
`rust-toolchain.toml` pins the Rust toolchain and target. Two clean release
builds from the same source must produce this identical hash before the
executable is updated. Static CRT linking avoids requiring a separately
installed Microsoft Visual C++ runtime on end-user systems; the Windows SDK
and MSVC linker remain part of the maintainer's pinned build environment.

The helper performs same-directory `MoveFileExW` replacement with
`MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH`. Its ACL mode protects or
verifies an app-owned metadata path using the current user, SYSTEM, and local
Administrators SIDs. No shell, PowerShell, PATH lookup, cross-volume copy, or
automatic fallback is used.
