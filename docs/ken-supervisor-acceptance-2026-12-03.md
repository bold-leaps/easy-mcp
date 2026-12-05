# Ken supervisor and transport acceptance — 2026-12-03

This checkpoint was executed from branch `campaign/final-ken-20261203` in
`/root/repos/ai/easy-mcp-campaign-ken`, based on `d990cf8a2fd6c16903d1e8f17a597f20db49ed01`.
It used disposable local storage, private Zellij sockets, inert PTY workers, and
no provider requests, live sessions, permission changes, restarts, or pushes.

## Code change

`scripts/plan14-production-volume.js` now:

- uses a configurable bounded pane/receipt startup timeout
  (`PLAN14_STARTUP_TIMEOUT_MS`, default 30 seconds, maximum 120 seconds);
- reports the exact timed-out worker-pane or receipt boundary;
- starts and waits for only `min(PLAN14_VOLUME_WORKERS, PLAN14_VOLUME_COUNT)`
  active workers, so a small smoke campaign does not wait for receipts from
  intentionally idle panes.

## Evidence

- `node --test test/test-supervisor-runtime-control.js test/test-supervisor-server-adapter.js test/test-supervisor-receiver-fence.js test/test-task-authority-store.js test/test-task-terminal-authority.js`: **42 passed**.
- `node --test test/test-supervisor-runtime-production.js test/test-supervisor-reconciliation.js test/test-supervisor-reconcile.js test/test-supervisor-task-registry.js`: **19 passed**.
- `node --test test/test-server-task-reporting.js test/test-supervisor-server-adapter.js test/test-supervisor-ledger.js test/test-supervisor-backlog.js test/test-supervisor-service.js`: **62 passed**.
- `EASY_MCP_RUN_ZELLIJ_ACCEPTANCE=1 node --test test/test-supervisor-runtime-zellij.js`: **1 passed** in 101.9 seconds. The real disposable supervisor assigned workers, survived replacement, and completed continuation work without replay.
- Strict disposable Plan 14 profile, 10 attempts: 1 worker **10/10** exact receipts, 2 workers **10/10**, 4 workers **10/10**; no safety negatives. Latency p95 was respectively 491 ms, 1,749 ms, and 4,359 ms, so the 2/4-worker latency target is not met.
- Strict 7-worker smoke after the active-worker fix: **1/1** exact receipt, no safety negatives, p95 342 ms.

The strict 7-worker/10-attempt run remains unresolved: pane discovery succeeded,
but `receipt-1.json` did not arrive before the bounded receipt timeout. This is
recorded as an actual fixture/concurrency failure, not converted to a pass.
The prior 1,000-attempt baseline was also not a valid pass because it was
terminated at 300 attempts. No 1,000-attempt acceptance claim is made here.

The optional real-Zellij transport test remains skipped unless its explicit
environment gate is enabled; the installed unmodified binary is Zellij 0.44.1,
so no 0.46.1 capability is inferred.

## Rigorous harness follow-up — 2026-12-04

Commit `ed01e15` was extended in the working candidate to retain atomic result
and checkpoint files outside the disposable session root. Results now include
the source SHA, binary/version, configuration, typed disposition, per-attempt
records, receipt missing/duplicate/foreign classification, and a separate
release gate. Exit 10 means execution completed but the release gate failed;
exit 11 means execution was incomplete or interrupted. Smoke runs therefore
cannot be mistaken for release acceptance.

The changed candidate's strict 10-attempt smokes were:

| workers | eligible/submitted | exact receipts | p95 / p99 | disposition |
| ---: | ---: | :---: | ---: | :--- |
| 1 | 10 / 10 | yes | 371 / 371 ms | complete, gate failed (smoke count/negative scenarios) |
| 2 | 10 / 10 | yes | 1,117 / 1,117 ms | complete, gate failed (count/latency/negative scenarios) |
| 4 | 10 / 10 | yes | 2,717 / 2,717 ms | complete, gate failed (count/latency/negative scenarios) |
| 7 | 10 / 10 | yes | 6,733 / 6,733 ms | complete, gate failed (count/latency/negative scenarios) |

The strict 1,000-attempt, one-worker run completed without process loss but
recorded only 13 eligible and 11 submitted attempts; 989 attempts were safely
refused while the inert worker was in draft or unknown readiness. Its accepted
sample p95/p99 was 324/324 ms, but the release gate failed for insufficient
eligible/submitted samples and missing independent negative scenarios. This is
not a 1,000-eligible acceptance result.
