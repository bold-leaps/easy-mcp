# Ken restart transport review — 2026-12-04

Reviewed integrated candidate `ae7c3f9e6f0233ab5c6dab6e26215299b362449f` in
isolated branch `review/ken-restart-20261204`. No source correction was needed.
The candidate includes Hugo's observation manager, Jin's committed pending-Enter
implementation, Ken's Plan 14 work, and the main compatibility corrections.

Evidence:

- `node --test test/test-zellij.js test/test-zellij-process-association.js test/test-zellij-capabilities.js`: **55/55 passed**. This covered pending Enter's one-write/no-repaste path, durable CAS, changed durable reference, expiry/private-file gates, timeout uncertainty, authorization revocation, replacement, conflicting draft, and observation epoch/freshness.
- `PLAN14_RUN_REAL_ZELLIJ=1 node --test test/test-plan14-zellij-integration.js`: **1/1 passed** against installed unmodified Zellij 0.44.1. The disposable receiver recorded exact Unicode payload, one paste, one Enter, and observer reconnect produced a fresh JSON frame.

Independent source review found the pending path requires the exact bound agent,
current durable record, `transport_state=uncertain`, `failed_phase=paste_accepted`,
active private instruction reference/digest, fresh exact composer, current
authorization, and a CAS reservation before the single targeted Enter. A prior
Enter/reservation, changed identity, unsafe file, changed durable record,
revocation, replacement, or uncertain observation refuses without an effect.

Jin's active uncommitted real pending-Enter matrix was preserved and not rerun.
Hugo's active work was preserved; this review used the committed integrated
candidate only. No live pane, restart, install, push, or permission change was
performed.

Incremental restart gate:

- `node --test test/test-supervisor-runtime-production.js test/test-supervisor-reconciliation.js test/test-supervisor-server-adapter.js`: **25/25 passed**. This covered the ordinary production composition, durable replacement reconstruction, reviewed continuation, and no-replay behavior with an injected worker boundary.
- `EASY_MCP_RUN_ZELLIJ_ACCEPTANCE=1 node --test test/test-supervisor-runtime-zellij.js`: **0/1 passed; exit 1** after 76.7s. The disposable installed-Zellij run failed closed before the first worker dispatch with `supervisor inventory, target grant, or readiness changed before receiver authorization`; no task effect or Enter was accepted, and harness teardown removed the disposable session.

Therefore R16-K1 remains incomplete. The exact remaining gate is to correct or explain the real disposable supervisor harness/observation freshness mismatch and rerun the ordinary-server continuation/replacement acceptance, including durable pending state and exact effect counts. This is separate from Jin's active pending-Enter matrix and from the strict Plan 14 1000-attempt gate; neither was duplicated here.

Reconciliation addendum on `review/r16-s3b-20261204`:

- Hugo's reviewed observation stack (`8e912440`, `406abbe`, `f843557`) and the relevant `213c788` terminal metadata normalization were integrated without the unrelated Plan 14/TUI/server changes.
- The continuation harness received only a bounded retry for transient `registry.json` contention while the live disposable supervisor writes review state; production code was unchanged.
- `EASY_MCP_RUN_ZELLIJ_ACCEPTANCE=1 node --test test/test-supervisor-runtime-zellij.js`: **1/1 passed**, exit 0, 99.3s. The real disposable run verified continuation, supervisor replacement, exact three worker artifacts, and zero replay.
- `node --test test/test-pending-enter-corrections.js test/test-agent-observation.js test/test-zellij.js test/test-zellij-capabilities.js`: **79/79 passed**, exit 0, 6.71s.


