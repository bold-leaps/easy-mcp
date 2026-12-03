# Coherent runtime review

This isolated review candidate is based on `a25eb4b` and does not modify the frozen Liv integration candidate at `72f9567`. It remains unmerged for supervisor review.

## Plan06 recovery result

Git recovery now compares the ordinary index by exact byte digest, byte size, and format. Recovery samples the ref, ordinary index, prepared artifact, and index lock boundary twice using descriptor-bound, no-follow reads with pre/post `fstat` identity and timestamp checks; if the samples are not coherent it records `unknown` with `recovery_observation_unstable` instead of inferring a result. A lock is accepted only when it is the same operation's demonstrably stale lock left by a crashed process. The temporary prepared artifact may be gone after cleanup, so its durable digest evidence remains authoritative; if a surviving artifact is present, it must match exactly. Approved worktree paths are still checked by exact existence, mode, and blob bytes.

Regression coverage includes prepared/ref/index crash boundaries, approved worktree-byte drift, and a deterministic A→B→A index interleaving that must remain unknown. No lock is removed and no replay is attempted during read-only recovery.

## Plan12/11 production result

The production server-adapter replacement test exercises durable reconstruction through `createSupervisorServerAdapter`, preserves a submitted assignment without replay, quarantines a malformed result, advances independent work exactly once, and excludes a target that becomes working/background before delivery. Existing receiver-fence and inventory tests cover stale receipts, target provenance, reservation ownership, and dependency-blocked selection while independent work remains eligible.

## Validation

- Git recovery and supervisor production suites: 64 tests passed sequentially in the combined run.
- Full sequential regression suite: 374 tests passed sequentially.
- No live agents, credentials, Easy MCP processes, remote branches, or Liv worktrees were changed.

## Remaining limitations

The read-only double observation is conservative but cannot prove that an external writer will not begin after the final sample; later state changes are therefore detected by a subsequent status/reconciliation call rather than prevented. This candidate does not activate native integrations or claim successful live supervisor delivery; those require the supervisor's explicit acceptance procedure.
