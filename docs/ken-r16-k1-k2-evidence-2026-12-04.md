# Ken R16-K1/K2 evidence — 2026-12-04

Main integration HEAD: `d1cbf0b`.

The selected continuation fix is `846d9bcb2dbfc4d0ab5a4580b804df834094bfb3`, cherry-picked onto main as `d1cbf0b`. `SupervisorPilotTransport.sendAsync()` now awaits the composed server adapter's asynchronous `freshContext` before receiver-fence admission. The regression test uses an async context provider through the composed pilot.

The prior real failure was reproduced on a disposable installed-Zellij target: initial workers could be observed and independently reviewed, while the dependent attempt remained durably `prepared` with `task_id: null`; projection reported `reconcile/unresolved_attempt`. No duplicate effect or replay was observed. The exact cause was the unresolved context Promise crossing the async transport boundary. After the fix, the worker fixture also clears its completed command from the disposable screen before presenting its empty prompt, and pane enrollment waits for exactly two discovered worker panes; neither change weakens readiness or effect authorization.

Validation:

- `node --test test/test-supervisor-pilot.js test/test-supervisor-reconciliation.js test/test-supervisor-server-adapter.js test/test-supervisor-runtime-zellij.js` — 26 tests, 25 passed, 0 failed, 1 opt-in skip, exit 0.
- `EASY_MCP_RUN_ZELLIJ_ACCEPTANCE=1 node --test test/test-supervisor-runtime-zellij.js` — 1/1 passed, 0 failed, exit 0, approximately 102 seconds. The acceptance verified two initial task result files, independent review, one dependent continuation, replacement after process death, zero submitted decisions during replacement/no-replay, and exactly three worker artifacts.

This is incremental restart evidence only. It does not claim `RESTART READY`: Jin's real pending-Enter matrix, Agy's final TUI controls, and the strict 1000-attempt Plan 14 gate remain separate open criteria. No push, install, production restart, permission change or live-pane mutation was performed.
