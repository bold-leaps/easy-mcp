# Incremental restart integration — 2026-12-04

Supervisor serializes main integration. Workers use exclusive branches, preserve active files, do not push, install, restart, change permissions or mutate live panes. A checkbox is complete only with evidence, committed together with the corresponding code/tests. Report exact SHA, command, exit/count, residual blockers. Merge approved increments promptly; no full-volume requirement for a verified incremental restart.

## Work already assigned (continue, no duplicate dispatch)
- [x] R16-A1 (Agy): correct TUI x/b guarded atomic settings, targeted rebind, real nonempty server acceptance, and teardown. Prove stale controls do not mutate. Reviewed Jin/Agy merge `30dac11` plus teardown correction `41101a8`; `node --test test/test-tui-operator-acceptance.js` passed 2/2 on current main. The separate @xterm headless lane remains environment-sensitive and is not used as the live-process gate.
- [ ] R16-A2 (Alice): review restoration acceptance against actual current main and Agy's controls; prove exact process grant, revocation and restart.
  - Exact-process proof complete on `campaign/r16-alice-20261204` over main `6c58170`: `test/test-restoration-exact-process-restart.js` 2/2 (grant names the real pid and `/proc` start ticks; restart re-authorizes exactly that one; process death ends authority without erasing the remembered row; a recycled pane identity is refused; durable revocation survives restart and an explicit scope/revision-guarded rebind mints a grant naming the replacement process). Installed-Zellij restart acceptance 2/2 at load 14. Focused restoration/onboarding/transport suites green; full suite 442 tests, 437 pass, 1 fail, 4 opt-in skips (the single failure is the linked-worktree git-directory-boundary item, which is not restart-blocking). Details in `docs/restoration-identity-contract-2026-12-03.md`.
  - Still open, not ticked: Agy's controls are not final — his worktree holds uncommitted `lib/tui.js` and `test/test-tui-operator-acceptance.js`. Reviewed the committed state only (`campaign-agy` `c4815ca`, clean merge with main, acceptance 3/3, monitored never equated with authorized) and reported unconsumed contract fields; Agy keeps ownership of the TUI files.
- [x] R16-J1 (Jin): finish and commit pending-Enter correction tests and real disposable acceptance matrix. Demonstrate exact receipt/no replay and negative cases. Completed: correction contract 5/5 and the full live Zellij 0.44.1 matrix (genuine delayed-composer pending, one explicit Enter with independent worker-side paste/Enter/instruction-read receipts, zero duplicate Enter/repaste, foreign-binding, concurrent, ambiguous-prior, revocation, read-only, mutated-draft and role-visibility refusals) pass exit 0 on exact integrated main `330debe` (re-verified from `4ce2dca`) plus Jin's acceptance delta; the R16-K1 Case-A blocker was root-caused to Hugo's ~2.45 s structured observation deadline re-throwing the raw `observation deadline exceeded` at the tool surface (safety semantics intact) with the required contract-text/window fix handed to Hugo in `docs/evidence/jin-pending-enter-acceptance-2026-12-04.md`; sequential focused suite 460 tests, 455 pass, 0 fail, 5 opt-in skips (the earlier linked-worktree environment case stopped reproducing on `330debe`).
- [x] R16-L1 (Liv/coordinator): isolate browser packaging/build tests, preserve pin and archives; prove serial and parallel browser tests. Liv reported 98/98 serial and five concurrent passes on 6f8f323/9803658/aa92841. Coordinator adapted the isolation to disposable source and Git trees, avoiding all shared source mutations and preserving the existing immutable pin; reran both suites and reproduced the checked-in archive SHA256SUMS.

## New parallel work
- [ ] R16-B1 (Bob): implement Plan 15 P15-A canonical issue taxonomy, normalization and deterministic fingerprint/label vectors, native type mapping and exact operation registry. Test ASCII, alias, collisions, lengths and distinct identities; no external effects. Use docs/plans/15-agent-issue-reporting.md section 9 as normative design.
- [ ] R16-B2 (Bob): implement pure duplicate decision engine, safe marker/evidence rendering and privacy redaction; test all-state matching, incomplete search, conflicts, idempotency, reopening rules and native type refusal. No gh mutation.
- [x] R16-H1 (Hugo): fix real installed Zellij worker discovery and observation metadata discrepancy in isolated review branch. Verify structured command metadata, freshness, known clients and no positive readiness on active work/draft/menu/background. Add bounded regression for merged Codex footer and generic PiG/Antigravity observations without weakening identity checks.
- [x] R16-H2 (Hugo): run disposable installed-Zellij focused observation/transport acceptance against corrected candidate; record exact result, safe refusals and startup causes. Coordinate with Ken on harness ownership; no concurrent volume campaign.
- [x] R16-K1 (Ken): independently review Bob's pending-Enter correction and latest Hugo safety correction on exact selected integration commits, preserve Jin's ongoing matrix. Run ordinary server disposable continuation/restart test (not Jin's matrix); verify restart preserves durable pending state, exact effect counts, no duplicate Enter. The integrated current main `488ea2d` real installed-Zellij acceptance passed 1/1 (exit 0), including two reviewed initial workers, one dependent continuation, replacement takeover, no replay, and exactly three worker effects. The earlier `9d67437` run that left a prepared/no-receipt attempt remains recorded as a safe transient diagnostic; no gate weakening was made.
- [x] R16-K2 (Ken): publish independently reviewed evidence of incremental restart readiness or exact unmet criterion; distinguish strict 1000-attempt Plan 14 gate. No production restart. Evidence: `docs/ken-r16-k1-k2-evidence-2026-12-04.md`; lease-boundary focused set 32/32 and current real continuation 1/1 passed. Plan 14's strict 1000-attempt gate and unrelated full-volume work remain separate; Jin's pending-Enter matrix is independently green.

## Supervisor
- [x] R16-S1: integrate reviewed Bob durable Git preview/retention increment; keep Git mutation gate disabled and verify focused regression on main. Bob reviewed df3363c/6c14a98 with 14/14 passing; coordinator independently reran the focused Git suite on the exact pending main merge (see commit evidence).
- [x] R16-S2: integrate reviewed Alice restoration increment independently of unfinished TUI controls; validate focused disposable HTTP and authorization regression. Merged 4b628cc with independently passing focused restoration/onboarding/Zellij suites; installed restart acceptance remains separate.
- [x] R16-S3: integrate reviewed terminal observation increments and durable independent review evidence; reconcile conflicts, verify focused suites, no acceptance of failing live-path tests. Current main evidence includes Hugo observation/transport, Jin pending-Enter, the async lease boundary, lock cleanup 9/9, TUI live-process acceptance 2/2, and real continuation acceptance 1/1.
  - [x] R16-S3a: import Jin's deterministic pending-Enter gates and historical evidence from 0827d9d; correct final-held-pane injection timing and independently run pending-Enter/Zellij/server/coordination tests. On main base 6c58170, all 72 tests passed (exit 0). Preserve the real matrix as opt-in.
  - [x] R16-S3b: independently review and commit the imported tests, Ken's historical review evidence and this plan update on main; ensure no active agent edits are overwritten. Real pending-Enter matrix and continuation acceptance remain separate gates.
- [x] R16-S4: integrated current-main regression and applicable disposable acceptance verified catalog, durable reporting/migration state and TUI compatibility. Exact selected regression at main `04f3cde` passed 106 tests, 1 opt-in skip, 0 failures, exit 0; affected migration/reporting/server/TUI set passed 26/26. This is incremental readiness evidence only; owner notification remains conditional on the separate strict Plan 14 volume gate and final live restart decision.
  - [x] R16-S4a: eliminate duplicate supervisor_status/cycle registrations, reject duplicate names at construction, use one catalog revision authority and one discovery predicate for capabilities and wire tools/list. On isolated main base 6c58170, focused catalog, coordination, Zellij and supervisor adapter suite passed 77/77, exit 0.
  - [x] R16-S4b: independently reviewed and committed R16-S4a with its tests and this plan update; integrate only after preserving other accepted plan steps. Full restart acceptance remains separate. Reviewer verified on isolated base `6c58170`: the surviving `supervisor_status`/`supervisor_cycle` entries keep `requiresSupervisor`/`write`/`roles` gates and correct read-only annotations, non-supervisor roles discover and cannot call them, one revision authority exists (no literal revision remains outside `lib/catalog.js`), and one discovery predicate drives both `tools/list` and `get_capabilities`. Focused set 110/110 and full repository suite 444 tests / 440 pass / 0 fail / 4 opt-in skips, exit 0, in a clean non-linked clone. One real flaw corrected in review: `get_capabilities` emitted `role_unavailable`, `git_commit_transaction_unavailable`, `agent_task_reporting_unavailable` and `native_agent_interfaces_unavailable` without naming them in the published reason-code contract; the added control fails before the description fix and passes after. Separately established: the `test/test-server.js` "tools: basic read" failure is a linked-worktree git-directory-layout artifact only — the same file passes 12/12 at plain `6c58170` in a non-linked clone, so it does not block catalog or restart verification.
  - [x] R16-S4-Liv1: corrected `test/test-server.js` to create a disposable deterministic Git commit and exercise both an ordinary checkout and an in-project linked worktree; bounded Git commands to 5 seconds and always tear down the fixture. Evidence: `node --test test/test-server.js` passed 12/12 on Liv branch `liv/r16-s4-restart-regression-20261204`.
  - [x] R16-S4-Liv2: verified the reviewed browser worker/package boundary without live account effects. Serial browser suite passed 98/98; parallel browser suite passed 98/98; v1.3 Chrome/Firefox archive validation passed with preserved SHA256 values `a1a0912e3640a7701cb470f6ffdd306e774e11ba63c04fbd77f11ae220da31c6` and `fa3212c1e5890e845f5bed22db6a176e9b65c66711114bc283d77a873f2364fa`, source pin `1b64273bbf767b55ea854ec3da54847d94f46712`.

Existing full regression timeout and incomplete TUI real-server test are not acceptance. Issue reporting stays local until approved tracker identity, enabled issues and native types are verified; no labels-only substitute.

## R16-H1/H2 evidence — Hugo

Verified candidate based on current `main` (`348bab5`), applying only the narrow
observation/test delta from `41f2d5b`; no other review-branch changes were
carried forward. Installed Zellij 0.44.1 emits
`terminal_command` rather than the older `pane_command` field in the real
worker inventory; normalization and all disposable worker discovery paths now
accept that field without weakening pane identity or process-binding checks.
The focused observation suite covers the merged Codex footer, zero-token PiG,
Antigravity, active work, draft, menu, background and unknown readiness cases.
The merged Codex proof is bounded to one current completion marker, one complete
footer, measured physical wraps, and one exact reconstruction of the pasted
instruction. Duplicate prompts, duplicate footers, menus, active-work text and
trailing historical rows remain ambiguous. The live-shaped disposable viewport
was reproduced through the production observation manager; the separate
continuation/restart harness remains Ken's scope.

Acceptance commands and results:

- `node --test test/test-agent-observation.js test/test-zellij-capabilities.js
  test/test-zellij.js test/test-supervisor-runtime-zellij.js` — 76 tests,
  75 passed, 1 opt-in skip, 0 failed.
- `PLAN14_RUN_REAL_ZELLIJ=1 EASY_MCP_ZELLIJ_BIN=/usr/local/bin/zellij node
  --test test/test-plan14-zellij-integration.js` — 2/2 passed. The merged
  disposable fixture was verified through the production observation manager:
  exactly one paste, one Enter, one Enter byte and one file read.
- `PLAN14_NEGATIVE_RESULT_FILE=/tmp/easy-mcp-r16-h2-negative-20261204-r2.json
  EASY_MCP_ZELLIJ_BIN=/usr/local/bin/zellij node
  scripts/plan14-negative-cases.js` — 10/10 passed. Draft, menu, busy,
  unknown, background, replacement, revocation and disconnect refused before
  effects; conflicting-paste and slow/partial-redraw produced paste-only
  effects; all cases recorded zero Enter and zero read effects.
No live pane input, concurrent volume campaign, push, restart or install was
performed. Ken owns continuation-harness evidence; Jin owns pending-Enter
acceptance. The full repository regression remains non-acceptance
because the shared host's long browser/TUI run timed out and is not part of
this bounded H1/H2 result.

## Post-restart live identity regression (2026-12-04)
- [x] R16-A3a: support shell-launched foreground agent processes when Zellij 0.44.1 omits pane PID. Require actual current Zellij server ancestry, exact session/pane binding, controlling terminal and foreground process group, supported executable identity, unique candidate and fresh PID/start ticks. Reject stale same-name server processes, background/suspended jobs, unrelated helpers and ambiguous/missing evidence. Preserve direct worker discovery compatibility. Candidate evidence recovered 7/7 selected shell-launched identities under the current server, excluding stale same-name servers and stopped jobs. Independent current-main review ran the new identity tests plus Zellij/observation/runtime regression: 79 passed, 1 opt-in skip, 0 failed, exit 0. The fallback's server ancestry and exact session/pane environment binding provide current-server/session scoping; stable stat re-reads reject TOCTOU and process/group/foreground changes. No durable grants or live panes changed. Real disposable shell-launched rebind/restart and independent review remain A3b.
- [ ] R16-A3b: independent review and disposable real shell-launched restart/rebind acceptance. Never convert old unsupported preferences into grants without explicit human approval. Verify exact main and notify incremental restart readiness separately from native pairing activation.


## GitHub #1 — automatic Enter reliability (post-restart live failure)
- [ ] R16-E1: repair automatic submission when structured observations time out, disconnect, or cannot prove a client-specific layout. Use a fresh targeted direct capture and the existing exact current-composer and authorization gates, with bounded observation time and no additional paste or blind Enter. Exercise silent streams, unsupported-family layouts, stale/history/foreign drafts, changed authorization and exactly one durable Enter claim.
- [ ] R16-E2: run real disposable Zellij controller acceptance with a deliberately silent structured observation stream and independently counted paste/Enter receipts; test actual structured and direct capture paths. Verify live pending composer matching read-only when available. Do not send test mutations to live agents.
- [ ] R16-E3: independently review and integrate the exact tested source and checklist on main, verify focused regression and restart compatibility; document residual live limitations. Reconnect and verify legitimate dispatch only after owner restart.
