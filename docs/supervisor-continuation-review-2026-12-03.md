# Replaceable supervisor continuation review

This candidate is based on frozen Liv-review commit `4e619e18f15f39f136366fdabb640dbc1620ba13` and remains isolated on `review/codex-supervisor-continuation`.

The production supervisor task registry now verifies the exact objective payload hash before importing terminal evidence. Strict supervisor review binding also requires the independent review to carry the current `criteria_revision`; mismatched objective text or criteria revision produces no authoritative result/review projection. The generic task-verification path remains backward compatible unless the production supervisor requests strict binding.

The disposable production-adapter test creates a real supervisor assignment, writes a terminal result for the exact task ID, records an independent criteria-bound review, constructs a replacement adapter, and verifies durable result/review reconstruction without replay. Existing replacement tests cover malformed results, uncertain/lost transport, receiver fencing, fresh readiness, target replacement, dependency blocking, and independent work.

Validation: the focused supervisor/server/task-authority suite passed 57 tests sequentially. The full sequential regression suite passed 376 tests.

## Supported disposable operation

Use the existing project dependencies and run from the repository root:

```sh
NODE_PATH=/root/repos/ai/easy-mcp/node_modules node --test --test-concurrency=1 test/test-supervisor-runtime-production.js
NODE_PATH=/root/repos/ai/easy-mcp/node_modules node --test --test-concurrency=1
```

The runtime remains default-off: `supervisorPilotEnabled` and
`agentTaskReportingEnabled` must both be explicitly enabled in the human-owned
server state, with a configured installation ID, workspace scope, enabled
agents, complete readiness observations, and supported terminal transport.
`supervisor_status` and `supervisor_reconstruct` are read-only; the bounded
`supervisor_cycle` is the action loop and `supervisor_poll` is the event/cursor
reconciliation trigger. Disable either gate to return to observation-only
behavior. Rollback is a normal local Git revert of this candidate merge; no
runtime data or credentials are deleted by rollback.

## Criterion classification

- Engineering-complete in the supported disposable boundary: scoped durable assignment, exact objective/review binding, immutable task result authority, two-worker allocation, independent continuation, replacement reconstruction, receiver fencing, readiness revalidation, uncertain-delivery no-replay, scope checks, and exact-byte Git crash/external-writer recovery.
- Explicitly unsupported or live-only: installed native-client activation, real browser/account/tunnel submission, multi-supervisor live deployment, remote credentials, and production service restart.
- Remaining implementation limitation: rejected or uncertain attempts require explicit reconciliation/supersession; they are never automatically replayed. Independently eligible work continues automatically.

Remaining blockers are unchanged: no live activation or multi-supervisor deployment was authorized, and an external supervisor must perform live acceptance. Uncertain transport remains reconciliation-only and is never automatically replayed.
