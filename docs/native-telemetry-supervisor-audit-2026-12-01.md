# Native telemetry supervisor audit — 2026-12-01

Scope: static acceptance review of main `ba87c803ebe2ead12c49166554810802e7ec05bf` against Plans 02, 04, 10 and 11 and `docs/native-adapters-review.md`.

This is source review only. I did not run tests, inspect live credentials, install adapters, restart Easy MCP, or contact agents. The repository’s previously reported result was 192/192 sequential tests; that result is not independent execution for this audit.

## Decision

Release remains blocked for native status attribution. The implementation is a useful telemetry-only checkpoint, but the findings below affect authorization continuity and stale-session safety. Terminal-only fallback should remain the authoritative path wherever these conditions are unresolved.

## Findings

### Blocker — an expired credential can reconnect

Locations: `lib/native-telemetry-http.js:50-53`, `lib/native-telemetry.js:105-115`, `lib/native-telemetry.js:125-136`.

`reconnect()` deliberately calls `_session(token, { allowExpired: true })`. The HTTP handler also calls `assertProject()` with `allowExpired: true` before dispatch. Therefore a credential whose heartbeat is older than `heartbeatTtlMs` can still replace its session ID, increment its epoch, clear history, and become live again before `pruneExpired()` happens to remove it. This violates Plan 04’s stale-registration rule and Plan 10’s requirement that expired registrations cannot reconnect.

Bounded correction: require a current heartbeat for reconnect, or introduce a narrowly defined server-restart recovery proof that cannot revive an expired registration. Add a test that advances the clock beyond TTL and proves reconnect, event, heartbeat, replay, and snapshot all remain rejected.

### Blocker — active project scope is not enforced during native attribution

Locations: `lib/native-telemetry.js:100`, `lib/native-telemetry.js:205-216`, `server.js:88`, `server.js:101-110`, `server.js:348`.

Sessions retain `projectRoot`, but `snapshotForAgent()` never receives or checks the active project. `state.nativeTelemetryForAgent()` calls it with only the agent ID and current pane binding. `activateProject()` revokes terminal coordination grants but does not revoke or fence native sessions. If the same Zellij target remains enabled while switching workspaces, a fresh native session from workspace A can still match the current pane target and be reconciled while workspace B is active.

Bounded correction: pass the canonical active workspace into `snapshotForAgent()` and require exact session project equality; invalidate native bindings on project switch and agent disable. Add an A→B→A fixture with the same pane identity and assert no A telemetry appears in B.

### Major — pending pairing challenges cannot be revoked

Locations: `lib/native-telemetry.js:74-85`, `lib/native-telemetry.js:139-143`, `lib/native-telemetry-http.js:34-41`.

Only registered session tokens can be revoked. A pending one-use pairing remains usable for up to 15 minutes, and there is no pairing ID/code revoke or workspace-wide invalidation. This falls short of Plan 02/10 requirements for pending-pairing revocation and human disable continuity.

Bounded correction: add a server-side pairing revoke operation keyed by pairing ID, scoped to project and family, and invalidate pending pairings when the human disables or replaces the target. Add tests for revoked-before-registration, expired pairing, and replacement.

### Major — PiG outbox has no cross-process lock or crash-recovery protocol

Locations: `integrations/pig-native-telemetry/main.py:52-93`, `integrations/pig-native-telemetry/main.py:115-118`.

PiG performs an unlocked read-modify-write of `outbox.json`; its sequence map is keyed only by `session_id`, unlike the Codex outbox’s instance/session/epoch key. Concurrent extension invocations can allocate duplicate sequences or overwrite pending events. A crash during replacement can also leave ambiguous state without a lock owner or stale-lock recovery. The production test uses a fake SDK `Context` and checks registration/snapshot behavior, but does not reproduce simultaneous PiG writers.

Bounded correction: use an owner-only lock with bounded stale-owner recovery around registration, reconnect, sequence allocation, queue flush and atomic replacement; key sequences by instance/session/epoch; add simultaneous PiG subprocess coverage and receipt-loss coverage.

### Major — restart recovery is intentionally absent

Locations: `lib/native-telemetry.js:64-72`, `docs/native-adapters-review.md` verification/setup sections.

Pairings and registrations are in-memory. A server restart loses all credentials, epochs and replay state, so adapters must pair again. This is documented as a limitation, but it does not satisfy Plan 04’s restart reconnect/replay expectation. It is acceptable only if native integration remains explicitly unavailable across restart and the UI never presents stale native status as current.

Bounded correction: either implement durable, encrypted/scoped registration recovery with explicit epoch fencing, or keep the capability disabled across restart and add an acceptance test proving old credentials cannot reconnect and the UI reports unbound/degraded until human re-pairing.

### Major — retention is bounded by event count, not total bytes

Locations: `lib/native-telemetry.js:7`, `lib/native-telemetry.js:152`, `lib/native-telemetry.js:173-175`.

Each event is capped, but `session.events` retains `maxEvents` entries without a byte budget. A sequence of near-limit events can consume substantially more memory than the stated bounded-storage intent in Plan 04/10. Replay-gap behavior is count/cursor based and has no explicit byte-retention evidence.

Bounded correction: track retained serialized bytes, evict by both count and bytes, and report a precise replay gap when byte eviction removes cursors. Add near-limit retention tests.

## Positive controls observed

- `server.js:80-83,209-218` checks the actual loopback socket address in addition to the request host and keeps native telemetry behind `nativeTelemetryEnabled`, off by default for new installs.
- `lib/native-telemetry.js:146-177` requires protocol version, exact instance/session/epoch, family-specific source, monotonic sequence and bounded fields; prompt/reasoning/tool data are not accepted.
- `lib/native-telemetry.js:205-216` refuses zero or multiple live binding matches rather than selecting an arbitrary session.
- `lib/agent-observation.js:325-357` rejects invalid/future/stale timestamps and does not let native `ready` alone authorize terminal submission; draft/menu/background/closed terminal evidence remains safety-relevant.
- `lib/zellij.js:392-423,500` includes Zellij session, pane and process-lifetime evidence in continuity when available; without verified process lifetime, continuity remains unproven.
- Codex’s outbox uses owner-only state, bounded lock recovery and instance/session/epoch-keyed sequencing. This control is not yet shared by PiG.

## Coverage gaps

The existing native tests cover happy-path pairing, family/scope mismatch, epoch rejection, field expiry, revocation, source filtering and Codex/PiG adapter round trips. Static review found no direct adversarial coverage for expired reconnect, workspace A→B attribution, pending pairing revocation, simultaneous PiG writers, PiG stale queue after reconnect, server restart recovery, or byte-based retention. Those are required before native status can be treated as release-ready.

## Binding and operational limitation

On actual Zellij installations, pane/process continuity is not guaranteed merely by a pane ID or title. If `processIdentity`/process lifetime cannot be verified, native telemetry must remain unbound and must not override terminal status. Server restart currently requires human re-pairing; old credentials must remain rejected.

