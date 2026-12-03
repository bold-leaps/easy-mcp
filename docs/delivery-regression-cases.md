# Production delivery regression register

This register is for supervisor acceptance of delivery behavior. It records
the observed failures without treating missing telemetry as proof of a
particular intermediate field change.

| Case | Regression | Acceptance criterion |
| --- | --- | --- |
| Liv | Pane reported `cwd=/root` while the server workspace was `/root/repos/ai`; delivery was rejected by shell cwd comparison. | An enabled, human-authorized pane may receive delivery when its shell cwd is unrelated or stale. Workspace authorization comes from the server workspace/grant, not mutable pane cwd. |
| Ken | `command` alternated between `bash` and null, titles changed/spun, and PID was absent. Three real requests (`776d56ec-295b-47d2-b12b-2b6e68f9065f`, `b5b365ee-51f2-40cf-aa36-affc8f3ad232`, `346b5c08-9e3c-41b2-83df-7eb98b1c72c8`) ended prepared-only with target-change errors. | Records remain honest about missing intermediate evidence; mutable metadata does not reject the same authorized pane. A verified process-lifetime change does reject it. |
| Identity | A pane number/title was treated as durable identity. | Session + pane location is a bounded live target under the current human grant; process PID/start-time strengthens continuity when available. No durable remembered restore is claimed without stable evidence. |
| Polling | Fingerprint changes and polling intervals oscillated execution state. | Identical current screens classify identically at every polling interval; fingerprints affect freshness/cache diagnostics only. |
| Readiness | Codex/Pi/PiG/Antigravity footer changes, drafts, menus, and historical reports were conflated. | Execution, readiness, composer, menu, background, and task dimensions remain independent; historical prose never becomes current evidence. |
| Compaction | Liv/Ken reports mentioning compaction or working were classified as active. | Only current adapter anchors detect compaction/work; completed reports remain inactive. |
| Foreground compaction footer | 2026-12-01 11:38:57 UTC: Codex displayed `• Compacting context (14s • esc to interrupt)`, blank/tip rows, a weekly-limit warning, then `› Ask Codex to do anything`; the prior two-meaningful-line window discarded the compaction footer and reported ready/safe-to-prompt. | A current compaction footer remains `compacting_context` and `not_ready` across intervening blank, tip, and quota rows; historical compaction prose outside the bounded current-interface window remains inactive. The capture was sanitized and contained no raw prompt or model output. |
| Unknown readiness | The delivery path treated its own pasted command as a user draft, or accepted a historical prefix match. | The same fresh screen is captured and classified after paste; Enter requires exact entire-composer equality, no menu, no other draft, live authorization, and a fresh target check. |
| Revocation/race | Policy and enabled-agent arrays were captured once, then reused before terminal effects. | Authorization, workspace grant, read-only state, unknown-readiness policy, and target are revalidated before paste and before Enter. |
| Transport | Prepared-only failures were persisted as uncertain because the initial state was `pending`. | No terminal side effect is `not_attempted`; after paste or Enter begins, transport is `uncertain`. Correlation keys remain idempotent and no retry is automatic. |
| TUI API | TUI integration timed out in the local sequential harness. | The API path test must start a fresh no-tunnel server on its selected port, receive a complete JSON response before the deadline, and tear it down. If it times out, capture child stderr/port ownership; do not dismiss it as a delivery failure. |
| Zellij 0.44 pane identity | Installed Zellij omitted `pane_pid`; treating the pane as verified would have made two same-command workers indistinguishable. | Bootstrap may discover a unique process lifetime only from a distinct observed command/cwd, then all authorization uses PID/start-time and session/pane binding. Ambiguous discovery remains unbound and blocks delivery. |
| Supervisor crash lease | A killed supervisor remained as a Linux zombie; `kill(pid, 0)` falsely made replacement wait behind an active lease. | Lease state records owner PID; replacement may reclaim only when `/proc` is absent or reports zombie, and fence generation still advances. A live owner remains busy. |
| Runtime result registry | A worker wrote the durable result file while a replacement process had a stale in-memory task registry. | Replacement refreshes the durable registry before reconciliation; result-file acceptance, independent review, and continuation are separate observable steps. No replay follows a submitted/uncertain transport. |

The three Ken records contain only persisted prepared evidence and final errors;
the available logs do not include intermediate pane snapshots. They are
therefore regression inputs for the outcome and safety semantics, not proof of
which individual metadata field changed.
