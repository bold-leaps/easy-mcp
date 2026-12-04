# Campaign checkpoint — 2026-12-03 17:06 UTC

> Historical point-in-time record. The "untested"/"remaining issues"
> browser items here were subsequently landed and reviewed in
> `60643db`/`9f7275c`/`a4bb3a8` and later commits; see the 18:10Z
> checkpoint and git history for successor state.

Main d990cf8a2fd6c16903d1e8f17a597f20db49ed01, ahead 274, initially clean. Ten new commits include browser 0.1.3 artifacts/scoping, remembered authorization fix, runtime integration and flattened Codex delivery correction. Both agents re-enabled but fresh observations show working on BOS assignments, no supported submission modes; Liv background work running. Do not interrupt or duplicate assignments. Ken f123cb3a-f8e3-4197-af82-cc204e2c286a explicit completed durable result; no new Easy MCP task assigned. Earlier uncertain transport not replayed.

Read campaign, roadmap, Plans12/13, browser final plan, transport regression plan, release matrix and actual background source/tests. docs/evidence/zellij-live-delivery-2026-12-03.md records passing real disposable supervisor replacement/dependent continuation, strict 1/2 worker 10/10, 4/7 worker safe refusal on merged token, 1000 attempt run terminated at 300. Evidence recorded by agents, not independently rerun. Plan12 milestone, not full acceptance.

Direct correction: background.js worker configuration and poll now use existing serializeBindingWork shared with ack/result/forget. Previously poll read credentials and merged assignments outside lock, allowing stale fetch to resurrect forgotten assignment or lose concurrent writes. Added concurrent alarm/forget regression exercise in test-browser-background-worker.js. Exact edits applied via edit_file; not tested because shell disabled. Liv must review, run focused/full tests, rebuild distributions and review immutable packaging pin before any new release; do not silently change approved pin or publish existing artifacts as corrected. Existing 0.1.3 artifacts unchanged. Remaining issues: assignment retention silently slices last 256, revocation polling catch does not mark unavailable, manual-only draft exclusion, strict multi-pane volume acceptance, Git mutation/native control unavailable. No live activation, push, install, restart or permission changes. Liv sole integration owner per current user direction. No full plan acceptance or campaign stop.
