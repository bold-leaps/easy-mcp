# Native continuity/retention candidate acceptance checkpoint

Candidate implementation baseline: `c80033b08df0a97044487048eddda7c9181225f0`
Liv PiG outbox reviewed/integrated exactly: `be7ea88efa9138622bd4561a9bc27201fb4b5880`

This candidate combines continuity checkpoint `1efb505`, Liv delivery checkpoint `9ee6821`, and the retention files/hunks copied from main. Main was not modified, merged, pushed, restarted, or installed against during this checkpoint.

## Validation

Command:

```text
NODE_PATH=/root/repos/ai/easy-mcp/node_modules node --test --test-concurrency=1
```

Result: **209 passed, 0 failed, 0 skipped, 0 cancelled**.

Focused native/retention/adapter run: 25/25 passed. Native plus delivery/Zellij run: 59/59 passed. The full sequential run included the headless TUI test using the available pinned `@xterm/headless` 6.0.0 dependency path.

The browser build test intentionally emits an unsafe-source diagnostic as part of its negative fixture; the test passed and the diagnostic was not a regression.

## Liv PiG outbox review

The exact Liv commit was integrated into this isolated candidate as `1b610c2`. Its receipt-loss handling, explicit retry/reconciliation path, owner-verified process lock, instance/session/epoch sequence scope, stale-event fencing, and count/serialized-state bounds match the native protocol. No identity, authorization, epoch, or readiness blocker was found.

The existing PiG adapter validation test initially failed because it staged only `main.py` after the outbox was split into `outbox.py`. This candidate's packaging correction stages both required files; the actual extension validator then passed. The correction is required for the adapter to run in PiG's isolated extension environment.

Focused results after the correction: **25/25** Node native/production/retention tests and **6/6** PiG outbox tests passed. Main, Liv's worktree, and live configuration were not modified.

## Protocol compatibility review

- Heartbeat and reconnect use the current session epoch; expired credentials cannot reconnect or resurrect.
- Reconnect resets the event cursor/history for the new epoch. Old-epoch events, heartbeat/replay cursor misuse, and stale session generations are rejected.
- Registration is one-use and pairing/project/family scoped. Pending pairings can be explicitly revoked; pairing ID and code must identify the same record when both are supplied.
- Workspace scope is canonicalized and fenced by a generation counter, so A→B→A does not revive an A registration from the prior generation.
- Bound credentials are revalidated against the current verified Zellij target on every credential route. Replacement or missing continuity revokes the session; unbound telemetry remains unable to override agent status.
- Native telemetry remains default-off and telemetry-only. Terminal observation remains the fallback.
- Server registrations are intentionally non-durable. After restart, old credentials fail closed and the human must pair/register again.

## Operator migration and rollback

This is a review candidate, not an activation instruction. Before adopting it, preserve the current server configuration and keep native telemetry disabled. Pairing is opt-in and project-local; no existing Codex/PiG configuration should be rewritten automatically. Rollback is a normal code/worktree rollback to the prior main revision; revoke any issued telemetry credentials and remove adapter-local outbox/credential state before reverting. Because registrations are in memory, a restart/revert naturally invalidates old native credentials and requires re-pairing.

## Remaining limitations

No live hardware Zellij binding was established here; if process lifetime continuity is unavailable, the native state must remain unbound. Retention is included in this candidate, but native status/readiness still must not be treated as an input-authority grant. The PiG adapter still requires a human-configured loopback endpoint and credentials; no installation, pairing, or live activation was performed.

