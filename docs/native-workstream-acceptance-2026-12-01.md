# Native workstream acceptance checkpoint — 2026-12-01

Status: reviewed offline checkpoint; runtime activation remains disabled.

## Integrated evidence

- Main implementation checkpoints: `17e720c07165be6abfbe07efcd097de0a20276d6` (gated contracts) and `4a75fbca3d775a5afb42393f10765e9f9f92ec21` (browser feed bounds) on `main`.
- Native candidate review HEAD: `76f802d6ecf7c8814388ed521b2590de90214868` (`review/native-continuity-candidate`); candidate worktree was clean when reviewed.
- Integrated checkpoints: supervisor reconciliation `0b5c437`, retention `8865427`, native continuity merge `37128ea`, and PiG recovery `4a1a307`.
- The pre-existing browser source/dist edits and supervisor checkpoint documents were not staged or modified by this checkpoint.
- No live pairing, client installation, restart, credential change, permission change, push, or native capability activation was performed.

## Plan matrix

| Plan | Checkpoint now accepted | Still gated or deferred |
| --- | --- | --- |
| 01 context recovery | Bounded, scoped 413 observation and journal; suggest-only mode; bounded handover fixture; restart observation is action-free. Historical/quoted provider text is not treated as an active fault. | Native compaction, automatic handover, `/new`, and bootstrap delivery remain unavailable. A live provider acceptance test is required before any destructive recovery action. |
| 03 native goals | Native interfaces remain explicitly unavailable and absent from the callable catalog. Existing policy gates prevent a goal operation from being exposed as an ordinary prompt or arbitrary terminal command. | Goal set/status/control and native goal capability negotiation are not implemented or enabled. Do not infer goals from idle, prompts, or task results. |
| 04 native adapters | Authenticated telemetry protocol, server-issued identity, project/workspace generation scope, binding checks, expiry, pending-pairing revocation, byte/count retention, replay fencing, Codex/PiG adapters, and durable PiG intent recovery have deterministic coverage. | Native status attribution remains disabled by `nativeAgentInterfacesSupported: false`. Server state is in-memory across restart; old credentials require fresh pairing. Real installed-client lifecycle/readiness acceptance is still required. |
| 09 TUI refresh | Sequential full Node suite passes `226/226`; headless TUI coverage runs with `@xterm/headless`. Normal frames avoid full clears, resize/recovery clears the tail, stale snapshots block consequential mutations, and status polling remains separate. | Parallel `node --test` is not an acceptance command for TUI because process-global signal/listener fixtures can interfere; use `node --test --test-concurrency=1`. |
| 10 supervisor gates | Source review was performed after merge; malformed intents, ambiguous receipts, stale epochs, target replacement, scope changes, and native server boundaries have regression tests. | Live activation is not approved. Remaining blockers are durable server-owned restart recovery, authoritative lifecycle/task integration, native client acceptance, and review of unrelated dirty supervisor/browser changes. |

## Additional offline milestones

- Plan 03 now has `lib/native-goals.js`: explicit capability negotiation, bounded literal single-line goal input, revisioned set/status/control, explicit replacement identity, and a mock lifecycle. Disabled controllers fail closed and never fall back to terminal commands. The MCP catalog remains unchanged because native interfaces are still gated off.
- Plan 01 now has durable action receipts and bound handover persistence in the existing scoped journal, plus `lib/context-recovery-actions.js`. Compaction, new-session and bootstrap actions require capability and explicit consent; lost responses become `uncertain` and the same idempotency key is reconciled without a second transport side effect.
- Plan 13 now has typed, scope-checked browser envelopes and a mock worker inbox/ack/result bridge. Assignment role, task identity and worker metadata are immutable in the fixture; supervisor escalation and cross-scope envelopes are rejected.
- Plan 07 now has a read-only exact-identity restoration reconciler. Policy-off, incomplete inventory, missing, replacement, revoked and workspace-mismatch outcomes remain distinct; it never mutates live grants.

## Test evidence

- `PYTHONDONTWRITEBYTECODE=1 python3 -m unittest -v integrations/pig-native-telemetry/test_outbox.py`: **17/17 passed**.
- `node --test test/test-native-telemetry.js test/test-native-telemetry-http.js test/test-native-telemetry-retention.js test/test-native-adapters.js test/test-context-recovery.js`: **32/32 passed**.
- `node --test --test-concurrency=1`: **226/226 passed**.
- Focused new contracts plus feed bounds: **23/23 passed**.
- Focused browser feed, delivery, handler, packaging and extension tests: **49/49 passed**.
- A parallel `node --test` run was interrupted after a process-global TUI fixture interaction; its isolated assertion failure did not reproduce under the required sequential command. The intentional browser negative-fixture subprocess prints an unsafe-source stack trace while its enclosing test passes.

## Safety disposition

The accepted result is an offline/default-off implementation checkpoint, not a release or activation decision. Terminal observation remains the fallback. Native telemetry may provide only explicitly authenticated, fresh, scoped dimensions after a future human-approved enablement review; it must not override unavailable, replaced, stale, draft, menu, or contradictory terminal evidence.
