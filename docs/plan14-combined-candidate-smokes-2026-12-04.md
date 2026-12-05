# Plan 14 combined-candidate smokes — 2026-12-04

Measurement candidate: Hugo commit `8e912440a28e3676487a769e232a4a5e6331370b`
plus Ken harness commits, in detached worktree `/tmp/easy-mcp-ken-combined-measurement`.
The temporary integration was not applied to main or either owner worktree.
Hugo observation tests passed 7/7; combined harness tests passed 10/10.

Strict ten-attempt smokes used installed unmodified Zellij 0.44.1:

| workers | eligible/submitted | receipts | latency | disposition |
| ---: | ---: | :---: | --- | --- |
| 1 | 10/10 | exact 10/10 | p95/p99 456/456 ms | exit 10, gate failed only count/negative criteria |
| 2 | 10/10 | exact 10/10 | p95/p99 1,268/1,268 ms | exit 10, latency/count/negative criteria |
| 4 | incomplete, 5 attempts | partial checkpoint | receipt-1 timeout | exit 11, incomplete |
| 7 | incomplete, 10 attempts | partial checkpoint | receipt-4 timeout | exit 11, interrupted during private cleanup |

The 4/7 runs were not replayed unchanged. Their result and checkpoint files
were retained under `/tmp/easy-mcp-ken-combined-smoke-{4,7}-20261204.*` and
classify the missing receipt boundary explicitly.

