# Ken R16-K1/K2 evidence — 2026-12-04

Main integration HEAD under review: `488ea2d`.

The selected continuation fix is `846d9bcb2dbfc4d0ab5a4580b804df834094bfb3`, cherry-picked onto main as `d1cbf0b`. `SupervisorPilotTransport.sendAsync()` now awaits the composed server adapter's asynchronous `freshContext` before receiver-fence admission. The regression test uses an async context provider through the composed pilot.

The prior real failure was reproduced on a disposable installed-Zellij target: initial workers could be observed and independently reviewed, while the dependent attempt remained durably `prepared` with `task_id: null`; projection reported `reconcile/unresolved_attempt`. No duplicate effect or replay was observed. The exact cause was the unresolved context Promise crossing the async transport boundary. After the fix, the worker fixture also clears its completed command from the disposable screen before presenting its empty prompt, and pane enrollment waits for exactly two discovered worker panes; neither change weakens readiness or effect authorization.

Validation before the lease-boundary increment:

- `node --test test/test-supervisor-pilot.js test/test-supervisor-reconciliation.js test/test-supervisor-server-adapter.js test/test-supervisor-runtime-zellij.js` — 26 tests, 25 passed, 0 failed, 1 opt-in skip, exit 0.
- `EASY_MCP_RUN_ZELLIJ_ACCEPTANCE=1 node --test test/test-supervisor-runtime-zellij.js` — 1/1 passed, 0 failed, exit 0, approximately 102 seconds. The acceptance verified two initial task result files, independent review, one dependent continuation, replacement after process death, zero submitted decisions during replacement/no-replay, and exactly three worker artifacts.

Integrated lease-boundary validation:

- Commit `3e4ed8f` was independently reviewed and cherry-picked as `9d67437`. Its focused supervisor set passed 32/32, 0 failed, exit 0, including lease/runtime revocation and incomplete-context rejection before receiver persistence.
- An earlier real Zellij continuation at `9d67437` did not pass: initial workers completed and were independently reviewed, but the dependent attempt remained durably `prepared` with `task_id: null`; no dependent effect was created and no replay was attempted. This was a safe transient refusal/diagnostic, not a basis for weakening the gate.
- Re-run at integrated HEAD `488ea2d`: `EASY_MCP_RUN_ZELLIJ_ACCEPTANCE=1 node --test test/test-supervisor-runtime-zellij.js` — 1/1 passed, exit 0, approximately 83 seconds. It verified the dependent continuation, replacement takeover, no replay, and exactly three worker artifacts.

This is incremental restart evidence. It does not claim `RESTART READY`: Agy's final TUI controls and the strict 1000-attempt Plan 14 gate remain open. Jin's pending-Enter matrix is separate and green. No push, install, production restart, permission change or live-pane mutation was performed.

Additional current-main evidence: Hugo lock-cleanup commit `89bf548` passed
9/9 persistent-store lock tests and preserves `c59a52e` inode ownership
checks; Jin/Agy TUI source/test merge `a5f52f3` passed the two live-process
acceptance tests 2/2. The optional `test/test-tui-headless.js` lane timed out
on help-overlay rendering and is not treated as a restart gate.

Follow-on Plan 15 integration: Bob `8c7178c` → `e5d81c0`, runtime `ef1a184`
→ `a2a147e`, wire `f75c1b3` → `af4ec24`, Hugo metadata correction `1a2b088`
→ `5093d61`, and Agy offline-copy review `a3e0347` → `04f3cde`. The exact
selected current-main regression at `04f3cde` passed 106 tests, 1 opt-in skip,
0 failures, exit 0; the affected migration/reporting/server/TUI set passed
26/26. This supports a separate incremental restart recommendation, not a
global `RESTART READY` claim: strict Plan 14 volume, the optional xterm lane,
and the final owner restart decision remain separate.
