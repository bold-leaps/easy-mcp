# Replaceable supervisor continuation review

This candidate is based on frozen Liv-review commit `4e619e18f15f39f136366fdabb640dbc1620ba13` and remains isolated on `review/codex-supervisor-continuation`.

The production supervisor task registry now verifies the exact objective payload hash before importing terminal evidence. Strict supervisor review binding also requires the independent review to carry the current `criteria_revision`; mismatched objective text or criteria revision produces no authoritative result/review projection. The generic task-verification path remains backward compatible unless the production supervisor requests strict binding.

The disposable production-adapter test creates a real supervisor assignment, writes a terminal result for the exact task ID, records an independent criteria-bound review, constructs a replacement adapter, and verifies durable result/review reconstruction without replay. Existing replacement tests cover malformed results, uncertain/lost transport, receiver fencing, fresh readiness, target replacement, dependency blocking, and independent work.

Validation: the focused supervisor/server/task-authority suite passed 57 tests sequentially. The full sequential regression suite passed 377 tests on the integrated `main` worktree.

Remaining blockers are unchanged: no live activation or multi-supervisor deployment was authorized, and an external supervisor must perform live acceptance. Uncertain transport remains reconciliation-only and is never automatically replayed.
