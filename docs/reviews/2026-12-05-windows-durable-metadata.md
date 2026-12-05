# Independent review: Windows durable metadata publication

## Verdict

Request changes for release integration. The candidate corrects the observed
native Windows `fsync` failure and preserves fail-closed journal admission, but
the measured PowerShell startup cost is substantial and pending-Enter still
contains a separate Windows incompatibility. No live native terminal delivery
or power-loss test was available in this review.

## Findings

### Required: per-update helper startup exceeds the latency target

`lib/windows-metadata-move.js:35-76` starts Windows PowerShell for every
metadata publication. Ten writes on Node 24.18.0 took 1.14–1.42 seconds each.
Plain `renameSync` is not an equivalent replacement because it omits the
documented write-through request. A native, packaged Win32 helper or another
carefully designed native binding could amortize startup, but this repository's
zero-dependency distribution has no equally safe, already-supported option.
The limitation must remain a release-gate item; do not optimize it by removing
write-through or by replaying uncertain effects.

### Required: pending-Enter is not Windows-compatible

`lib/zellij.js:1505` rejects a valid pending instruction when POSIX permission
bits are unavailable or meaningless on Windows. The related recovery tests
also assume that `chmod` changes those bits. This is outside the metadata
publication fix, but it prevents a claim of full Windows `send_agent_message`
recovery compatibility and needs a separately reviewed ACL-aware change.

### Informational: MoveFileExW durability is bounded by Microsoft's contract

The helper uses same-directory replacement with
`MOVEFILE_REPLACE_EXISTING | MOVEFILE_WRITE_THROUGH` and never sets
`MOVEFILE_COPY_ALLOWED`. Microsoft's documentation says write-through waits
until the move is flushed to disk before return and documents copy-and-delete
behavior for cross-volume moves. Same-directory operation therefore avoids
that cross-volume path. The API documentation does not establish a universal
transactional or power-loss guarantee for every filesystem, storage device,
cache, or failure point; this review makes no stronger claim.

### Informational: failure handling is fail-closed

Helper failure, timeout, termination, and a missing process completion status
raise `WINDOWS_METADATA_PUBLICATION_UNCONFIRMED`. `persistent-store` performs
no fallback rename, and its temporary-file cleanup cannot turn an uncertain
publication into a new journal reservation. The durable journal remains
unresolved for recovery rather than permitting paste or Enter.

## Security review

Paths are passed as environment data to fixed encoded PowerShell code; they are
not interpolated into shell or C# source. The executable path is absolute,
profiles are disabled, `shell` is false, and copy-across-volume behavior is
not enabled. Temporary names use exclusive creation and random material under
the existing locked directory. Existing directory validation and lock fencing
remain in place. Windows ACL ownership/private-mode parity is not established
by Node's POSIX mode argument and remains an explicit limitation.

## Verification

- Original sequence independently reproduced as `EPERM` on native Windows,
  Node 24.18.0.
- Focused Windows metadata plus locking lane: 13/13 passed.
- Unicode replacement and fresh-process readback: passed.
- File-backed delivery and post-paste recovery lanes: passed in the existing
  relevant tests; terminal calls were fixtures, not a live agent acceptance.
- Full `npm test`: not completed; it hung after reporting unrelated existing
  failures, including POSIX permission assumptions and browser/archive lanes.
- GitHub duplicate search found no matching issue. No issue was created because
  the available connector could not verify/set the required native issue type;
  labels-only creation would violate the repository's canonical reporting
  policy.

## Follow-up correction

Issue #18 supplied a native Rust feasibility result. The follow-up replaces
PowerShell with a packaged, SHA-256-pinned Rust executable, adds reproducible
MSVC `/Brepro`, static CRT and no-PDB build settings, validates paths before
replacement, and uses the helper to protect and verify Windows ACLs for
pending-Enter metadata. Two clean builds produced the same hash. The complete
persistence path measured 20/20 writes with a 30.43 ms median and 36.21 ms
p95. Focused metadata, locking, delivery, pending-Enter, and Zellij lanes pass
96 tests with two documented skips.

Independent follow-up review found and prompted correction of permissive
unsupported-ACE handling and the undeclared VC runtime dependency. Residual
open items are the pinned clean-machine SDK/MSVC build environment, pathname
TOCTOU and ancestor-reparse coverage, hostile-ACL regression coverage, live
native delivery, and power-loss testing. Integration and restart remain open.

## Creation and handle-validation correction

The next review found that the previous implementation protected an existing
directory and wrote instruction contents before protecting the newly-created
file. The correction creates new directories and files through native
`SECURITY_ATTRIBUTES` carrying a private DACL, verifies the created file while
its native handle remains open, and rejects unsafe existing directories rather
than changing their permissions. Path ACL checks now open with
`FILE_FLAG_OPEN_REPARSE_POINT`, inspect handle attributes, and obtain security
information through `GetSecurityInfo` on that handle. ACE size, alignment, SID
validity and SID-length bounds are checked; token and descriptor resources are
closed on every failure path.

Bounded lanes were rerun individually: Windows metadata 8/8, locking 9/9,
pending corrections 6/6, agent coordination 8/8, delivery retention 13/13,
and Zellij 54/55 with one Windows `/proc` fixture skip. The opt-in live
pending-Enter matrix remains skipped. Clean-machine, live delivery, race,
crash/power-loss and restart acceptance remain open.

The final independent review also found that pathname-based cleanup after a
failed private write could delete a replacement pathname. That cleanup was
removed; failed files remain private and are left for the existing bounded
instruction cleanup, avoiding an unsafe second pathname operation.

## Bounded threat model and journal privacy

The engineering scope is a controlled, single-user Windows development
installation. The server account, configured durable-storage root, instruction
root, and installed package directory are trusted boundaries; SYSTEM and local
Administrators are trusted principals. Other local users are untrusted and
must not read or modify journal or instruction contents. Same-user interference,
administrator compromise, a writable package directory, and equivalent-user
malware are outside this bounded acceptance and remain production concerns.

`persistent-store` now creates configured storage directories through the
native private-DACL path on Windows, protects newly-created lock files before
writing lock metadata, creates journal temporary files privately before
writing JSON, and rejects an existing journal destination that does not already
have a private ACL. The journal privacy regression passes. POSIX directory
fsync and permission behavior remain unchanged.

The managed-server restart lane was run bounded on both this branch and clean
`main`; both fail the same existing real-server case, but at different
pre-existing assertions. It is recorded as a baseline integration failure,
not a regression from this correction.

The final bounded combined lane reports 100 tests, 99 passed, 0 failed and one
Windows `/proc` fixture skip. The opt-in live matrix was not run. Concurrent
lock writers passed 9/9; retention crash/recovery passed 5/5. The managed
restart lane passed 9/10 on the branch, and the same real-server test failed
on clean main, so it remains a baseline failure rather than a branch
regression.
