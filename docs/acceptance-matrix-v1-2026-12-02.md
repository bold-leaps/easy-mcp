# Acceptance matrix v1 — 2026-12-02

This is an evidence ledger, not an acceptance claim. Source review and
disposable fixtures do not authorize live activation. The matrix was refreshed
from `main` at `16d5870` after the reviewed Antigravity, paste-delivery,
supervisor-recovery, and typed browser-wakeup hardening;
unrelated untracked checkpoint files were not included.

## Commands and result set

| Evidence | Command | Result |
|---|---|---|
| Browser worker production wire | `node --test test/test-browser-worker-production.js` | 1/1 passed; disposable server, authenticated worker MCP tools, extension client visibility, review, continuation, restart and revocation. |
| Browser worker scoped lifecycle | `node --test test/test-browser-worker-production.js test/test-browser-worker-http-integration.js test/test-browser-worker-inbox.js test/test-browser-worker-client.js test/test-browser-extension.js` | 37/37 passed; model-facing fetch/ack/result, typed durable assignments, restart/reload, wakeup high-water/replay gaps, uncertain delivery, revocation, role isolation and extension lifecycle. |
| Browser packages | `node integrations/browser/build.js` | Chrome and Firefox packages built successfully from the allowlisted source. |
| Native telemetry and supported lifecycle boundary | `node --test test/test-native-production-dispatch.js test/test-native-goals.js test/test-native-telemetry.js test/test-native-telemetry-http.js test/test-native-telemetry-durable-http.js` | 24/24 passed; native goal capability gating/direct transport fixtures, pairing, A-B-A workspace generation, live binding replacement, replay, expiry, revocation and restart re-pairing. |
| Native adapter capability matrix | `node --test --test-concurrency=1 test/test-native-adapters.js test/test-server.js test/test-zellij.js` | 56/56 passed; versioned Codex/PiG manifests, explicit readiness/command limitations, MCP catalog/schema revision, native telemetry fixtures and terminal delivery regressions. |
| Recovery and restoration controls | `node --test test/test-context-recovery.js test/test-context-recovery-actions.js test/test-workspace-restoration.js test/test-migration-recovery.js` | 22/22 passed; consent-gated compaction/handover/new-session/bootstrap, uncertain receipts, restart observation, exact identity restoration and revocation. |
| Effective authorization regression | `NODE_PATH=/root/repos/ai/review-liv-delivery-inventory/node_modules node --test --test-concurrency=1 test/test-effective-authorization.js test/test-restoration-lifecycle.js` | 4/4 passed; disposable startup, settings mutation, real reconciliation timer, memory-only preservation, external non-opt-in, revocation dominance, unavailable Zellij, incomplete inventory and A-B-A workspace lifecycle. |
| PiG native outbox | `python3 -m unittest discover -s integrations/pig-native-telemetry -p 'test_*.py'` | 17/17 passed; process-safe sequencing, bounded persistence, registration recovery and explicit uncertain delivery. |
| Antigravity observation and delivery | `node --test test/test-agent-observation.js test/test-zellij.js` | 52/52 passed; hint-free draft footer, current-composer matching, mixed permission-banner negatives and mock paste-to-Enter footer transition. |
| Supervisor adapter adversarial suite | `node --test test/test-supervisor-server-adapter.js` | 21/21 passed in the current working tree; canonical generation, active-worker exclusion, priority allocation, stable append/prepare generation, one actual disposable dispatch, exact objective binding and criteria-bound independent review are included. |
| Supervisor service/registry focused suite | `node --test test/test-supervisor-service.js test/test-supervisor-task-registry.js` | 15/15 passed in the current working tree; provenance-before-projection, mutation-time provenance revalidation, target-binding rejection, exact objective binding and strict criteria-bound review projection are included. |
| Integrated suite | `NODE_PATH=/root/repos/ai/review-liv-delivery-inventory/node_modules node --test --test-concurrency=1` | 375/375 passed on the isolated review worktree without installing dependencies; one expected browser fixture subprocess emits its deliberate unsafe-source diagnostic and the test passes. Sequential execution is required because process-global TUI fixtures can interfere under parallel test workers. |
| Package wrapper | `npm test` | Not runnable here: `npm` is unavailable; equivalent Node test command was used. |

## Requirement-by-requirement evidence

Status meanings: **partial** means implementation and bounded evidence exist,
but the full design acceptance or live proof is not complete; **blocked** means
Plan 10 still requires a correction or authorized live evidence.

| ID | Status | Integrated evidence | Residual blocker |
|---|---|---|---|
| p01-detect | partial | Context-recovery fixtures and bounded journal tests in prior main history; reviewed in the Plan 10 audit. | No authorized installed-client/live provider evidence. |
| p01-recover | partial | Recovery reservations, consent, uncertain transport, restart observation and identity tests; targeted recovery suite 22/22. | Live native recovery remains gated and unaccepted. |
| p02-onboard | partial | Scoped pairing, role filtering and revocation tests in main history. | Full Plan 10 re-review and authorized client proof remain. |
| p02-terminal | partial | Durable task registry and terminal-authority tests; supervisor receipt reconciliation now binds exact task objective payload hashes and, for production supervisor projection, exact acceptance criteria revisions; mismatched objective/review evidence is withheld. | Existing Plan 10 concerns about live client registration and lifecycle authority require final review. |
| p03-goals | partial | Capability-gated native goals, direct verified transport fixture, replacement identity and revision tests; included in native targeted suite 24/24. | No verified installed native client activation. |
| p04-capability | engineering complete | Versioned read-only Codex/PiG capability manifests expose verified telemetry fields and explicit unsupported readiness/command surfaces; adapter fixtures and Plan 04 evidence checkpoint cover field-level fallback. | Installed-client activation is unsupported here; terminal fallback remains required and native interfaces stay disabled by default. |
| p04-durable | engineering complete | Native telemetry durable HTTP, expiry, replay, A-B-A generation, live-binding replacement, attribution, revocation and restart re-pairing; PiG outbox persistence/recovery suite. | No live credential/permission change or activation allowed. |
| p04-terminal | engineering complete | Deterministic readiness, menu, draft, background-ambiguity and historical-text negatives in agent observation/Zellij suites. | Live installation acceptance remains a gate. |
| p04-attribution | engineering complete | Scoped installation/workspace/session/epoch binding, field freshness, replacement and revoked-binding fixtures; exact commands in `docs/plans/05-13-04-08-09-engineering-evidence-2026-12-02.md`. | Native/terminal production attribution is not live-accepted. |
| p05-feed | engineering complete | Disposable server observer feed, cursor, retention gap, restart, correction and revocation tests. | Live browser account/tunnel acceptance is not authorized. |
| p05-queue | engineering complete | Actual popup/Control Center source fixtures cover durable multi-conversation queues, edit/reorder/pause/cancel/batch, revision conflicts and reload. | No real browser submission or live account test. |
| p05-manual | engineering complete | Actual content adapter fixture verifies visible composer insertion, draft/busy/modal/target safety and input events; Chrome/Firefox builds pass allowlist checks. | Automatic real-browser submission remains intentionally unsupported. |
| p06-preview | partial | Exact-path Git preview and jail tests. | Plan 10 still flags literal path, hook/config and nested-repository review. |
| p06-transaction | blocked | Safe commit capability remains gated; transaction tests cover refusal paths and bounded stable ref/index/artifact reconciliation. Exact index-byte drift that preserves the same derived tree remains `unknown`; the tree-equality fallback is not accepted as proof, and approved worktree verification is retained for no-effect recovery only. | Exact approved bytes/tree, index reconciliation, crash and external-writer acceptance remain open. |
| p07-restore | partial | Workspace grant identity, revocation, PID/session/workspace-generation reuse rejection, stale/incomplete inventory, disposable timer/startup/mutation coverage, unavailable-Zellij fail-closed behavior and memory-only authorization separation; targeted recovery/restoration suite plus effective-authorization suite 4/4. | Disposable evidence is complete for the reviewed policy boundary; live restoration is not activated. |
| p07-ui | partial | TUI restoration and enablement panel tests. | Final integrated UI review and live policy acceptance remain. |
| p08-preview | engineering complete | TUI Recent Activity argument-preview renderer and formatter; width, grapheme, ANSI/control sanitization, secret-redaction and headless rendering tests. | No live browser claim applies; dashboard reuse is out of scope. |
| p09-refresh | engineering complete | Headless TUI refresh, stale snapshot, polling/mutation races, backpressure, shutdown and stable-identity tests. | Real multi-agent reconnect and visual terminal proof remain live-only. |
| p10-review | partial | This matrix, direct source review, exact commit references, strict objective/criteria-bound supervisor regression and residual classification. | Release remains blocked until all high-risk Plan 10 findings and live-only gates are closed. |
| p11-identity | partial | Scoped identity, target continuity and role-bound task tests. | Multi-supervisor live fencing is not activated. |
| p11-journal | partial | Durable event/outbox/replay and bounded evidence tests. | Independent acceptance of all cross-client lifecycle paths remains. |
| p11-fence | partial | Ledger CAS, reservation, receipt and supervisor occupancy tests; `516ebde` adds external task occupancy. | No live multi-supervisor deployment. |
| p12-backlog | partial | Versioned backlog schema, DAG validation and deterministic projection tests. | Manifest is objectives only, not completion authority. |
| p12-cycle | partial | Default-off supervisor cycle, canonical generation, active-worker exclusion, priority allocation, stable reservation and disposable actual dispatch tests; `516ebde` prevents prior binding occupancy bypass. | Dispatch remains gated and no live cycle is authorized. |
| p12-resume | partial | Durable uncertain/review/continuation paths and receipt provenance checks. | Restart/live supervisor replacement acceptance remains. |

## Reconciled K-package evidence — 2026-12-03

The original rows above are retained as historical revision evidence. The
following additive disposition records the current integrated main rather than
silently rewriting the earlier matrix.

| Criterion | Current disposition | Evidence and remaining boundary |
| --- | --- | --- |
| p02-onboard | engineering complete for disposable scoped authority | Pairing, registration, expiry, revocation, replacement and role/scope tests pass in `test/test-agent-coordination.js`, native telemetry tests and HTTP server tests. Live client installation/configuration remains live-only. |
| p02-terminal | engineering complete for bounded terminal authority | `test/test-agent-coordination.js`, `test/test-task-authority-store.js`, `test/test-supervisor-task-registry.js` and the 35-test K lane cover own-task binding, result/review separation and cross-process review retention. Native client reporting remains capability-gated. |
| p06-preview | engineering complete for the conservative preview contract | Exact-path, nested-repository, literal-name, symlink, lock, hook/config and jail tests pass in `test/test-git-commit.js`. Commit permission remains off by default. |
| p06-transaction | supported only as reviewed opt-in transaction path; otherwise disabled | Crash boundaries, external writers, index/ref CAS, approved-byte drift and read-only recovery pass in `test/test-git-commit.js`. `gitCommitSupported` remains false by default; no live rollout or broad atomicity claim is made. |
| p10-review | engineering complete for the K-owned review gates | Current main has objective/criteria/review-bound evidence, bounded uncertainty, explicit unsupported/live-only classifications, and the full sequential suite passes 392/394 with 2 intentional skips. |
| p11-identity | engineering complete for disposable scoped identity | Pairing, instance/session/epoch, process lifetime and role-bound task tests pass; live multi-supervisor deployment remains disabled. |
| p11-journal | engineering complete for durable bounded evidence | Event/outbox/replay-gap, retention, restart and conflict tests pass; no native lifecycle event API is required on Zellij 0.44.1. |
| p11-fence | engineering complete for local disposable operation | Reservation, receiver, lease, runtime stop-at-terminal-effect, replacement and no-replay tests pass; live activation remains disabled. |
| p12-backlog | engineering complete for versioned scoped DAG planning | Manifest, dependency, criteria revision, malformed evidence and independent-work projection tests pass. A manifest is never completion authority. |
| p12-cycle | engineering complete for disposable supervisor operation | Real installed-Zellij acceptance passes 1/1 with two PTY workers, independent review, dependent continuation, process replacement and no replay; default-off dispatch remains the policy boundary. |
| p12-resume | engineering complete for reviewed replacement/recovery | Durable reconstruction, uncertain transport, stop/takeover and repeated no-work cycles pass; live service restart/activation is intentionally not performed. |

Current integrated HEAD for this reconciliation: `16d5870` (with the
concurrent receipt and boundary clarifications immediately preceding it).

## Reconciled L-package dispositions — 2026-12-03

These additive rows close the previously missing Plan 01, 03 and 07
dispositions without converting fixture evidence into live activation approval.

| Criterion | Current disposition | Evidence and exact boundary |
| --- | --- | --- |
| p01-detect | engineering complete for bounded advisory detection | Sanitized active-413, historical/quoted/stale/draft/menu and identity fixtures in `test/test-context-recovery.js`; current evidence is scoped, redacted and does not infer context exhaustion from arbitrary transcript text. |
| p01-recover | supported as consent-gated suggest-only recovery | `test/test-context-recovery-actions.js` covers reservations, uncertain outcomes, restart observation, handover binding and no retry. Automatic compact/new-session/bootstrap remains unsupported because installed PiG exposes no verified authenticated control/success contract. |
| p03-capability | engineering complete for explicit capability gating | `lib/native-goals.js` and `test/test-native-goals.js` require verified native capability, session binding, bounded literal text and explicit operations; disabled/unverified clients fail closed. |
| p03-goal-lifecycle | disposable verified/mock lifecycle only; native installed-client action unsupported | Goal set/status/control, revision conflicts, replacement identity, correlation idempotence and no-terminal-fallback tests pass. No installed Codex/PiG native goal activation or inferred achievement is claimed. |
| p07-restore | engineering complete for the reviewed disposable restoration policy | `test/test-workspace-restoration.js`, `test/test-restoration-lifecycle.js` and effective-authorization tests cover stable workspace generations, exact process/session identity, revocation dominance, incomplete inventory, unavailable Zellij, A→B→A isolation and atomic remembered writes. |
| p07-live | live-only and intentionally unperformed | No live service restart, real user grant migration or browser-account restoration was activated; arbitrary existing panes without verified process binding remain unavailable. |

Current L-package source/test review is on integrated main `16d5870` plus the
subsequent local runtime/harness corrections. These rows distinguish supported
disposable behavior, unsupported installed-client capabilities and live-only
acceptance rather than marking all three plans simply complete.

## Reconciled L-F1 through L-F4 execution evidence — 2026-12-03

Plan14 now has a strict normal-mode profile that does not pass
`allow_unknown_readiness` or `unknown_readiness_policy`; the older fallback
campaign remains available only as a labelled comparison. The receiver checks
the actual controller transaction against a per-pane map of instruction path,
payload digest, worker and pane identity, and independently counts Enter.

| Deliverable | Current disposition | Evidence and boundary |
| --- | --- | --- |
| L-F1 strict transport | 1/2/4-pane calibration passed; all 1000-attempt profiles were blocked by disposable-session/action failures before completion | `scripts/plan14-production-volume.js`, `fixtures/plan14-codex-worker.js`, `test/test-plan14-production-volume.js`; no 1000-attempt pass is claimed. No paid calls or live panes. |
| L-F2 enrollment/retention | supported for verified pane/process/session identity and durable uncertain delivery references | Existing association, replacement/revocation and instruction-retention tests; arbitrary panes without verified binding remain unavailable. |
| L-F3 operator/restoration/manual browser | supported as default-off advisory/manual workflow | Operator guide, restoration/TUI/server role surfaces, deterministic DOM/VM and disposable HTTP/browser-worker lifecycle. Live ChatGPT submission and native goal/compact controls remain unsupported/live-only. |
| L-F4 artifacts/guide | built locally; release packaging remains source-SHA gated | `node integrations/browser/build.js` rebuilt Chrome/Firefox distributions; manual package creation requires the approved source tree SHA and is not a live release. |

### Plan14 bounded execution record

| Profile | Result | Evidence |
| --- | --- | --- |
| strict, 1 pane, 10 eligible | **10/10 passed** | exact receipts, 10 pasted, 10 independently counted Enters, 10 reads; p50/p95/p99/max 484/551/551/551 ms; zero safety negatives. |
| strict, 2 panes, 10 eligible | **10/10 passed** | exact per-pane receipts and independent Enters; p50/p95/p99/max 1444/2315/2315/2315 ms; zero safety negatives. |
| strict, 4 panes, 10 eligible | **10/10 passed** | exact per-pane receipts and independent Enters; p50/p95/p99/max 2630/3188/3188/3188 ms; zero safety negatives. |
| strict, 7 panes, 10 eligible | **blocked before workload** | installed Zellij 0.44.1 did not publish all seven disposable panes before the bounded setup timeout; no attempts were counted. |
| strict, 1 pane, 1000 eligible | **blocked at 300/1000** | the disposable Zellij session disappeared while the worker process remained alive; the bounded job was terminated and no 1000-attempt claim is made. |
| strict, 2 panes, 1000 eligible | **blocked before first counted attempt** | the two-pane job reached a Zellij action/list-panes failure before progress was published; it was terminated with no claim. |
| strict, 4 panes, 1000 eligible | **blocked before workload** | the installed Zellij server reported `There is no active session` during disposable setup; it was terminated with no claim. |

The 1000-attempt interruption is a harness/session-lifetime blocker, not a
transport success. The release remains limited to the exact completed
calibration evidence until the 1000-pane jobs finish without session loss.
| p13-envelope | engineering complete | Browser worker scoped envelopes and immutable assignment fields; actual source/UI and disposable server harness in the Plan 05/13 evidence checkpoint. | No arbitrary browser text injection; manual composer boundary remains. |
| p13-lifecycle | engineering complete | Worker-role MCP `fetch`, `ack`, `result`, fresh auth, role-filtered catalog, actual background-service-worker VM harness with fake IndexedDB persistence, restart/reload and revocation; disposable production/server lifecycle evidence. Service-worker startup now reconciles persisted active/prepared manual leases to paused `uncertain` before snapshots or polling, with no silent replay. Supervisor assignment, wakeup, review, and continuation are exercised through the real MCP tools in the production fixture. | No live browser worker activation. |
| p13-wakeup | engineering complete | Durable wakeups, high-water/replay-gap handling, typed result references, cross-conversation denial, uncertain delivery, restart/reload, independent review and supervisor continuation; actual background-service-worker and disposable HTTP/production fixtures. | Live tunnel/account, real progress attribution and external supervisor acceptance remain. |
| p-release-evidence | blocked | Focused evidence above and final sequential integrated suite: 375/375 passed on the isolated review worktree. | Plan 10 corrections, authorized live acceptance, and release approval are outstanding. |

## Selective Ken integration review

Reviewed isolated candidate checkpoints `f41dfc1` and `4944b33` on
`review/ken-supervisor-ledger` (task `501597b9-e862-49f9-b5c3-4dbb6f72c10d`),
including predecessor occupancy checkpoint `837583f`. Integrated only the
reviewed behavior across `516ebde`, `ec8dfe7` and the current working tree:

- nonterminal tasks from another authorized path occupy their enabled agent;
- a prior binding cannot bypass an unresolved competing owner;
- a ledger receipt must match task project, correlation, agent, session and
  process identity.
- authoritative task result/review evidence must match the ledger digest;
- global inventory generation remains stable across unrelated attempt writes,
  while each selected intent carries a stable reservation generation checked
  again before delivery.

The candidate's replacement of semantic generation with a plan-only digest,
weak target-signature comparison and unrelated adapter/test rewrites were not
imported. Main retains semantic observation generation and existing API shape;
reservation generation is now stable for the selected in-flight attempt while
remaining sensitive to dependencies, competing occupancy and target identity.

## Explicit live blockers

No live browser submission, tunnel/account test, native extension installation,
credential or permission change, server restart, push or release was performed.
Those are residual acceptance gates, not evidence that the bounded fixtures
are production-approved.

## Exact-byte candidate review

Ken candidate `72f956728338f411915df4dbf9e4718979787dde` was reviewed in
`review/codex-exact-bytes-continuation`. Its digest/size/format correction was
useful, but the candidate reads ref, index, and artifact surfaces at separate
instants and removes the approved-worktree verification needed for a safe
`not_applied` conclusion. It was therefore not integrated wholesale. The
current mainline follow-up retains approved-worktree verification and adds a
bounded stable-observation requirement; this is evidence toward Plan 06, not
full acceptance.

The focused regression now mutates only the installed index flags after an
`index_installed` crash boundary. Git still derives the original prepared tree,
but the current index digest differs, so reconciliation remains `unknown`.
This explicitly guards the controller boundary against treating a separately
observed tree as proof of coherent exact-index recovery.
