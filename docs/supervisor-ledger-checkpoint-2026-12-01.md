# Supervisor coordination checkpoint — 2026-12-01

Branch: `review/ken-supervisor-ledger`  
Base: `1676febc776196610d4c58261fb6d8cb4fa7016b`  
Checkpoint commits: `886911a`, `505a599`, `898741c`, and `caa53ce`.

## Acceptance matrix

| Area | Evidence | Status | Remaining limitation / next action |
| --- | --- | --- | --- |
| Authoritative supervisor ledger | Bounded state, immutable intent identity, explicit transport/result/review lifecycle, replay and corruption tests in `test/test-supervisor-ledger.js` | Accepted | No runtime dispatch is enabled; integrate only after supervisor review. |
| Durable storage and recovery | Scope-bound CAS adapter, bounded JSON state, restart recovery and unresolved-intent tests in `test/test-supervisor-ledger-store.js` | Accepted for pilot | No automatic replay; reconciliation remains an explicit human/supervisor action. |
| Supervisor ownership | Scope-bound lease with expiry, monotonic fencing, replacement and stale-fence tests in `test/test-supervisor-lease-store.js` | Accepted for single-supervisor pilot | No multi-supervisor runtime activation. |
| Persistent locking | Automatic stale reclamation is disabled; bounded fd reads, fd cleanup, symlink/ancestor rejection, and deterministic pathname-TOCTOU refusal are tested in `test/test-persistent-store-locks.js` | Accepted fail-closed boundary | An operator must inspect and remove a stale lock offline before retrying. No server-side pathname unlink is safe here. |
| Exact agent binding | Immutable principal, instance and session-generation binding required for bound results | Accepted | The live agent-task/reporting paths remain gated and are not changed by this branch. |
| Plan 02 task authority | `lib/task-terminal-authority.js`, `lib/task-authority-store.js`, and the feature-gated `agent-tasks` report path enforce exact principal/instance/session/generation, task scope, CAS revision, one immutable terminal result, restart recovery, and replay reconciliation | Partial, review-gated | Existing task/reporting tools remain disabled by default; only explicitly initialized tasks may enter the authority path. |
| Plan 06 safe Git gate | Existing `git_commit_transaction_unavailable` refusal and reconciliation tests remain intact | Explicitly unavailable | Do not activate until external ref/index concurrency and crash recovery are proven. Next independent audit: transaction recovery under external writers. |
| Production coordination | Full suite includes HTTP dispatch, native telemetry, browser, delivery, and headless TUI regressions | Verified by tests | Live supervisor acceptance is still required; no restart, push, install, or permission change performed. |
| Plan 11/12 reconciliation | `lib/supervisor-reconciliation.js` reserves prepared work by ledger CAS before injected transport, requires receipt attempt/fence, persists uncertainty, skips reservations after restart, and tests competing owners | Partial, default-off | Separate lease and ledger files are not an atomic receiver-side fence; live auto-dispatch remains disabled pending that proof. |
| Plan 11/12 service surface | `lib/supervisor-plan-store.js`, `lib/supervisor-service.js`, and `lib/supervisor-cli.js` provide scoped durable objectives/work items/dependencies/acceptance records, bounded inventory-driven status, injectable selection, and read-only CLI output | Partial, default-off | Backlog selection remains injectable for independent integration; no live dispatch or automatic goal advancement. |
| Project backlog integration | Service now requires complete integer-generation scoped inventory with explicit `items`/`attempts`, passes the projectBacklog contract through an injected projector, and separates selected projections from durable plan state | Reviewed adapter boundary | `lib/supervisor-backlog.js` remains owned by the controller/Liv integration; this branch does not edit it. |

## Validation

```text
NODE_PATH=/root/repos/ai/easy-mcp/node_modules node --test --test-concurrency=1
287 passed, 0 failed, 0 skipped, 0 cancelled
```

The negative browser-source fixture intentionally prints an error while its
enclosing rejection test passes. No active agent worktree was modified.

## Permanent production regressions

The repository regression register records delivery uncertainty, mutable target
identity, native epoch replay, HTTP fallthrough, browser late responses, and
the observation failures that motivated this work. New ledger tests make stale
revisions, cross-scope writes, invalid lifecycle order, corrupt state, replay,
and exact principal/session binding permanent cases as well. The lock fixture
permanently reproduces the competing-reclaimer pathname race and verifies the
only supported behavior is refusal plus explicit offline recovery.

## Next action

Perform the independent Plan 06 transaction audit in this isolated branch:
prove or explicitly refuse recovery for external ref/index writers and
process-death points, then request supervisor review. Do not enable runtime
dispatch, Git mutation, task reporting, or native authorization as a result of
this checkpoint alone.
