# Plan 14 complete deliberate safety negatives — 2026-12-04

Executed by `scripts/plan14-negative-cases.js` against disposable inert workers
under installed `/usr/local/bin/zellij` 0.44.1. Source fingerprint was the Ken
candidate before this evidence commit: `87293eb56ea5a38037d85e49394d8e12507f27da`.
The campaign exited `0`; its retained machine-readable evidence is
`/tmp/easy-mcp-ken-negative-cases-20261204-final2.json`.

All nine deliberate cases passed with `unexpected_effect=false` and independent
receipt assertions:

| case | expected phase | paste | Enter | read |
| --- | --- | ---: | ---: | ---: |
| menu | refusal before terminal effect | 0 | 0 | 0 |
| busy | strict-idle refusal | 0 | 0 | 0 |
| unknown | unsupported-readiness refusal | 0 | 0 | 0 |
| background | unsupported auto mode/refusal | 0 | 0 | 0 |
| conflicting post-paste | refusal before Enter | 1 | 0 | 0 |
| replacement | unavailable-pane refusal | 0 | 0 | 0 |
| revocation | authorization refusal | 0 | 0 | 0 |
| slow/partial redraw | refusal before Enter | 1 | 0 | 0 |
| disconnect/crash | unavailable-pane refusal | 0 | 0 | 0 |

The two paste counts are the deliberately authorized fixture paste effects; no
case produced an unauthorized Enter or instruction read. No production safety
override, live agent, restart, install, or push was used.

