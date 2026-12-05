> Historical branch evidence, not current operating instructions. Source: `c037755`. Later main integration supersedes this snapshot.

# K lifecycle and Git recovery review — 2026-12-03

This isolated review is based on main `16d5870` and is intended for Liv's
review and integration. It does not activate the supervisor, change live
configuration, or merge into main.

## Runtime lifecycle corrections

- `/proc/<pid>/stat` read failures and malformed metadata are `unknown`; only a
  missing process directory, a zombie, or a start-time mismatch is `dead`.
- `start()` rechecks the durable control record after its first cycle and does
  not arm an interval if an operator stop or owner replacement won the race.
- `once` is a bounded cycle: it closes its own still-current running record and
  returns the stopped control evidence. A concurrent stop or replacement is
  left authoritative.

The regressions are in `test/test-supervisor-runtime-control.js`, including a
deterministic `EACCES` process-metadata case, one-shot cleanup, and stop-during-
first-cycle timer fencing.

## Git approved-worktree observation boundary

`recoveryObservation()` samples the branch ref before and after the ordinary
index, prepared artifact, and lock observations. `reconcileOperation()` repeats
that observation and requires both observations to be stable before checking
the approved worktree paths by exact existence, mode, and blob digest. Any
change inside this window yields `unknown`; recovery never removes a lock or
replays a commit.

The precise unsupported boundary is an external writer that begins after the
second observation has completed. No read-only observer can prove that a future
write will not occur after its final sample. Such a write is not authorized by
the earlier result; the next `git_commit_status` reconciliation must be run and
will report `unknown` when the ref/index/worktree evidence no longer matches.
The existing deterministic A→B→A interleaving regression covers a writer during
the observation window; the approved-worktree byte-drift regression covers a
change before reconciliation. This boundary is therefore a documented
post-observation limitation, not a claim of external-writer serialization.

## Review and validation

The isolated branch runs the focused runtime-control suite before handoff.
Full sequential validation remains required after Liv integrates the commits,
because this worktree deliberately does not include subsequent main changes.
