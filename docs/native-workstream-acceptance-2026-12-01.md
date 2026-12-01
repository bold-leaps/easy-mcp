# Native workstream acceptance checkpoint — 2026-12-01

Status: reviewed offline checkpoint; runtime activation remains disabled.

## Integrated evidence

- Main implementation checkpoints: `17e720c07165be6abfbe07efcd097de0a20276d6` (gated contracts) and `4a75fbca3d775a5afb42393f10765e9f9f92ec21` (browser feed bounds) on `main`.
- Follow-up checkpoints: `4769fd4f30d29c57092ff0387cc47d2e66ff2b08` (pure supervisor ledger), `50ec2e32c4d4f4db2b2d77ec11ad0c7ee2a82148` (goal/restoration production gates), `05953a47eba3a7f757d7c063d784195afad2e94a` (default-off browser worker route), `53814df` (reviewed storage/terminal-authority prerequisite), `bdc9bc9` (gated durable authority and reconciliation), `fa269b4` (durable ledger/lease adapters), `039ee4c` (exact Git preview snapshots), `c9b1ec2` (browser worker consumer), `6e8f642` (explicit native-goal capability reporting), `b76e4f8` (durable fenced dispatch reservations), `29e234d` (manual worker control center), `3a9bf3b` (immutable conversation targets), `45234bc` (scoped supervisor backlog projection), and `2e9bfa7` (scoped durable supervisor plan/service surface).
- Native candidate review HEAD: `76f802d6ecf7c8814388ed521b2590de90214868` (`review/native-continuity-candidate`); candidate worktree was clean when reviewed.
- Integrated checkpoints: supervisor reconciliation `0b5c437`, retention `8865427`, native continuity merge `37128ea`, and PiG recovery `4a1a307`.
- The pre-existing browser source/dist edits and supervisor checkpoint documents were not staged or modified by this checkpoint.
- No live pairing, client installation, restart, credential change, permission change, push, or native capability activation was performed.

## Plan matrix

| Plan | Checkpoint now accepted | Still gated or deferred |
| --- | --- | --- |
| 01 context recovery | Bounded, scoped 413 observation and journal; suggest-only mode; bounded handover fixture; restart observation is action-free. Historical/quoted provider text is not treated as an active fault. | Native compaction, automatic handover, `/new`, and bootstrap delivery remain unavailable. A live provider acceptance test is required before any destructive recovery action. |
| 03 native goals | `lib/native-goals.js` implements bounded, revisioned set/status/control with explicit replacement identity, agent-scoped lookup, correlation idempotency, terminal retention limits and a disabled-by-default controller. | Native goal capability negotiation and live client acceptance remain disabled; no terminal fallback is permitted. |
| 04 native adapters | Authenticated telemetry protocol, server-issued identity, project/workspace generation scope, binding checks, expiry, pending-pairing revocation, byte/count retention, replay fencing, Codex/PiG adapters, and durable PiG intent recovery have deterministic coverage. | Native status attribution remains disabled by `nativeAgentInterfacesSupported: false`. Server state is in-memory across restart; old credentials require fresh pairing. Real installed-client lifecycle/readiness acceptance is still required. |
| 05/08 browser and delivery | Scoped queue/manual delivery, bounded browser response streaming, generated Chrome/Firefox artifacts, immutable task identity, default-off persistent worker inbox route, separately stored worker credentials, scoped extension polling, immutable exact conversation targets, manual control-center review and explicit ack/result transport are covered by focused and full-suite tests. | Live automatic browser submission, private APIs and extension installation remain out of scope; worker configuration and assignment handling remain explicit and control-center initiated. |
| 07 restoration | Read-only exact-identity restoration requires complete inventory, generation, PID lifetime and process identity; missing, replacement, revoked and workspace-mismatch outcomes remain distinct. | No live grant mutation or automatic restoration is enabled. |
| 09 TUI refresh | Sequential full Node suite passes `292/292`; headless TUI coverage runs with `@xterm/headless`. Normal frames avoid full clears, resize/recovery clears the tail, stale snapshots block consequential mutations, and status polling remains separate. | Parallel `node --test` is not an acceptance command for TUI because process-global signal/listener fixtures can interfere; use `node --test --test-concurrency=1`. |
| 10 supervisor gates | Source review was performed after merge; malformed intents, ambiguous receipts, stale epochs, target replacement, scope changes, exact Git snapshot drift, durable dispatch reservation/fence matching, bounded backlog projection and native server boundaries have regression tests. | Live activation is not approved. Remaining blockers are atomic coordination between lease and ledger files, crash-safe Git ref/index transactions, durable server-owned native restart recovery, authoritative lifecycle/task integration, native client acceptance, and live browser policy acceptance. |

## Additional offline milestones

- Plan 03 now has `lib/native-goals.js`: explicit capability negotiation, bounded literal single-line goal input, revisioned set/status/control, agent-scoped lookup, explicit replacement identity, correlation idempotency, bounded retention and a mock lifecycle. Disabled controllers fail closed and never fall back to terminal commands. The MCP catalog remains unchanged because native interfaces are still gated off.
- Plan 01 now has durable action receipts and bound handover persistence in the existing scoped journal, plus `lib/context-recovery-actions.js`. Compaction, new-session and bootstrap actions require capability and explicit consent; lost responses become `uncertain` and the same idempotency key is reconciled without a second transport side effect.
- Plan 13 now has typed, scope-checked browser envelopes and a mock worker inbox/ack/result bridge. Assignment role, task identity and worker metadata are immutable in the fixture; supervisor escalation and cross-scope envelopes are rejected.
- Plan 07 now has a read-only exact-identity restoration reconciler. Policy-off, incomplete inventory, missing, replacement, revoked and workspace-mismatch outcomes remain distinct; it never mutates live grants.
- Plan 13 now has a persistent worker inbox route contract behind `EASY_MCP_ENABLE_BROWSER_WORKER_BRIDGE=1`: separately provisioned worker credentials, exact server/workspace scope, immutable worker assignment metadata, revisioned acknowledgement/result transitions, bounded payloads and durable storage. The existing observer completion feed remains read-only and isolated.
- Plan 05/08/09 audit: bounded browser response streaming, generated Chrome/Firefox artifacts, queue/manual delivery, argument-preview safety, stale-snapshot mutation gates, resize clearing and headless TUI coverage are integrated. Live browser automatic submission, private API use, native activation and extension installation remain explicitly out of scope.
- Plan 06 checkpoint review: exact regular-file bytes, mode, inode and size are captured during Git preview; branch advancement before mutation is rejected. The mutation route remains unavailable because ordinary index/ref transaction recovery and crash-point proofs are not complete.
- Supervisor reservation increment: prepared work is durably reserved by ledger CAS before injected transport, receipts must match attempt and fence, failures become explicit uncertainty, and reservations are not replayed after restart. Lease/ledger atomicity remains intentionally unproven.
- Supervisor backlog increment: `lib/supervisor-backlog.js` projects complete scoped inventories into deterministic pending/actionable/reconcile/accepted states, requires independently bound review evidence, blocks unresolved or changed criteria, and never dispatches work itself.
- Supervisor plan/service increment: `lib/supervisor-plan-store.js`, `lib/supervisor-service.js`, and `lib/supervisor-cli.js` provide scoped durable objective/work-item/dependency/acceptance records, manifest seeding, bounded complete-inventory projection, injectable selection, and status-only CLI behavior. Runtime dispatch and automatic goal advancement remain disabled.
- Browser worker production increment: `integrations/browser/src/core.js` validates worker protocol, role, scope, revision, bounded payload and immutable binding/conversation target; `background.js` stores worker credentials separately from observer credentials, polls assignments, persists them locally, and requires explicit control-surface acknowledgement/result operations. No assignment is auto-submitted to a browser conversation.
- Native goal/reporting increment: `/api/native-goals/capabilities` and dashboard data now expose structured support, operation and dispatch-policy state. Unsupported native goals report `terminal_fallback: false`; no terminal prompt is presented as native dispatch.
- Ken checkpoint review: `ca4250ed` was not cherry-picked blindly because it diverged from current `main`; its authority and lock changes were reconciled into `53814df`, retaining fail-closed stale-lock recovery. `d2b6f96` was independently integrated as `bdc9bc9`, with its missing durable store prerequisites added in `fa269b4`. All paths remain feature-gated/default-off.

## Test evidence

- `PYTHONDONTWRITEBYTECODE=1 python3 -m unittest -v integrations/pig-native-telemetry/test_outbox.py`: **17/17 passed**.
- `node --test test/test-native-telemetry.js test/test-native-telemetry-http.js test/test-native-telemetry-retention.js test/test-native-adapters.js test/test-context-recovery.js`: **32/32 passed**.
- `node --test --test-concurrency=1`: **292/292 passed**.
- Ken authority/reconciliation/storage focused tests: **32/32 passed**; storage/terminal-authority prerequisite tests: **9/9 passed**.
- Focused new contracts plus feed bounds: **23/23 passed**.
- Focused browser feed, delivery, handler, packaging and extension tests: **49/49 passed**.
- Focused server, browser worker inbox, typed bridge and agent capability tests: **20/20 passed**.
- A parallel `node --test` run was interrupted after a process-global TUI fixture interaction; its isolated assertion failure did not reproduce under the required sequential command. The intentional browser negative-fixture subprocess prints an unsafe-source stack trace while its enclosing test passes.

## Safety disposition

The accepted result is an offline/default-off implementation checkpoint, not a release or activation decision. Terminal observation remains the fallback. Native telemetry may provide only explicitly authenticated, fresh, scoped dimensions after a future human-approved enablement review; it must not override unavailable, replaced, stale, draft, menu, or contradictory terminal evidence.
