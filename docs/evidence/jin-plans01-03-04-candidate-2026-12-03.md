> **Recovery note (2026-12-05, `task/plan14-harness-recovery-20261205`):** This
> candidate evidence document is restored verbatim from `campaign/final-jin-20261203`
> (`b46aab8`) as a historical record only. The candidate's context-recovery service
> wiring is **rejected** for main and **not wired into any active tool surface** on
> current main. Rejected specifically because the candidate's delivery journal bound
> storage at import time and was **unscoped** (module-load `deliveryStore` FILE/
> LEGACY_FILE resolution could point at live storage before disposable isolation),
> and because it lacked **verified command binding** between the admitted instruction
> path and the exact pasted command bytes. Current main carries the integrated
> context-recovery lineage (`lib/context-recovery.js`, `lib/context-recovery-actions.js`,
> restoration layers) instead. No claims in this document are re-asserted here.

# Jin candidate — Plans 01/03/04 native context recovery wiring — 2026-12-03

Owner: Jin. Branch: `campaign/final-jin-20261203`. Reconciled base
(committed main at integration time): `b0eb44a05328654f141fb9158cdf7f71ee4baca2`
(includes Bob's landed `f0d2364`/`f3bd8ec` and the owner-authorized
Plan 15 documentation commit; earlier reconciliation bases: `caf73f2…`,
original `d990cf8a…`;
`rev-parse --show-toplevel` = `/root/repos/ai/easy-mcp`, common dir `.git`).
Worktree: `/root/repos/ai/easy-mcp-campaign-jin`. No other repository was
touched.

## What was actually missing and is now implemented

1. **Plan 01 supervisor surface was absent.** The recovery journal and
   action controller existed (`lib/context-recovery*.js`) but no durable
   production path could advance a recovery record: there were no MCP
   tools, no service orchestration, and no server wiring. Added:
   - `lib/context-recovery-service.js` — journal-bound orchestration for
     compact / handover / new_session / bootstrap / cancel / reconcile /
     status. Enforces the exact consent token, per-action idempotency,
     canonical stage ordering, and the capability gate. Commands dispatch
     only through an injected, human-reviewed transport for an identity
     whose manifest or operator-reviewed `verified_commands` surface says
     the command exists. Production ships `identityForScope: null` and
     `transports: null`, so every command action fails closed with
     `compaction_unavailable` / `new_session_unavailable` /
     `bootstrap_unavailable` plus bounded advisory guidance; journal-only
     `cancel`/`reconcile` remain available.
   - `lib/agent-protocol.js` — `RECOVERY_STAGES`, `RECOVERY_ACTION_SCHEMA`,
     `RECOVERY_STATUS_SCHEMA`.
   - `lib/tools.js` — gated `agent_recover_context` (write, supervisor,
     command actions additionally require
     `nativeAgentInterfacesSupported === true`) and read-only
     `agent_recovery_status` (supervisor). Both refuse outside their role,
     refuse under server read-only mode for the write tool, and never
     return raw provider bodies.
   - `server.js` — durable store under `storageRoot()/context-recovery`,
     service attached as `state.contextRecoveryService`,
     `/api/context-recovery` now includes the bounded journal projection
     (additive for Agy's dashboard contract), and agent-authorization
     removal cancels that agent's active recovery records alongside the
     existing coordination/native-telemetry revocation (history is
     preserved, never deleted).
2. **Plan 01 new-session precondition blocked the plan's own failure
   path.** `requestNewSession` required an *acknowledged* compaction
   receipt, making "compaction fails → handover → new session"
   unreachable. A receipt in a terminal state (`acknowledged`, `failed`,
   or `uncertain`) now qualifies; an unfinished (`prepared`) dispatch still
   refuses with `verified_compaction_required`.
3. **Deterministic fake-provider 413 integration evidence was absent.**
   Added `test/test-context-recovery-fake-provider.js`: a real disposable
   loopback HTTP provider process (separate OS process; no live provider,
   client, pane, or model contact) producing the exact nginx 413 body.

## Service review corrections (this revision)

Review finding: `prepareHandover` advanced the record to
`handover_required` BEFORE validation, so invalid size/digest/task/session
input stranded the durable record with no retry path. Full state-change
audit performed across every service entry point:

- **handover** — all inputs (session, task identity/format, summary and
  next-action type/emptiness/byte bounds, total 64 KiB budget) are now
  validated against the durable record BEFORE any mutation; the handover
  is then persisted digest-first and stages advance last. Rejections
  return typed `refused` with `mutated:false`; a lost mid-transition is
  re-driven idempotently by a repeat call (same digest-keyed receipt).
  A persisted-but-invalid digest can never advance stages.
- **compact** — pre-dispatch capability and transport checks were already
  mutation-free; a controller throw AFTER dispatch (for example a
  malformed acknowledgement missing its receipt, or a revocation racing
  the acknowledgement) no longer strands `compacting`: the pending
  receipt is durably normalized to `uncertain`, the stage moves to
  `compact_unknown` (or stays `cancelled` when revocation dominated),
  and the result is a typed honest `uncertain` with `reconcile_required`
  — never an automatic re-dispatch.
- **new_session / bootstrap** — pre-dispatch validation errors
  (`validated_handover_required`, `persisted_handover_required`,
  `verified_compaction_required`, …) return typed `pre_dispatch_*`
  refusals with the stage intact and retryable; post-dispatch ambiguity
  (lost response, wrong pane/workspace/session binding, lost receipt)
  returns typed `uncertain` with `reconcile_required`, keeping the
  failed/uncertain receipt as the durable no-replay gate.
- **reconcile** — now also advances `compact_requested`, completes a
  lost `new_session_requested -> new_session_confirmed` transition from
  the acknowledged receipt plus recorded binding, closes
  `bootstrap_requested -> bootstrap_acknowledged -> recovered` when the
  ack is durable, and returns typed `manual_review_required` when an
  ambiguous stage has no forward evidence. Reconcile performs zero wire
  dispatches.
- **status/tool projections** — `project()` exposes only recovery_id,
  stage, revision, scope identity, fault id/diagnosis, action receipt
  kind/state, and `handover_ready` + SHA-256 digest. Handover summary,
  next action, task text, and raw evidence never surface through
  `agent_recovery_status` or `agent_recover_context` results (asserted
  with seeded secret markers; the private 0600 journal legitimately
  holds the handover text and is not an MCP/dashboard projection).

New regression suite `test/test-context-recovery-negative-controls.js`
(9 tests, real loopback fake-provider process, per-route call counts):
invalid-input zero-mutation + retry path; malformed compaction
acknowledgement normalization; duplicate/idempotent requests at every
stage; revocation racing dispatch; stale/mismatched pane and workspace
bindings; interrupted bootstrap receipt; reconcile-completed late
new-session acknowledgement; capability-unsupported zero-wire refusal;
secret non-exposure through service and MCP tool projections.

## Integration rebase onto `b0eb44a` (current main after Bob landed)

- Bob's `f3bd8ec` pending-message feature and `f0d2364` Git-review
  hardening landed on main before this candidate's merge. The candidate
  was rebased onto `b0eb44a`; the only conflicts were the adjacent
  `CATALOG_REVISION` constants, resolved to `2026-12-04.2` in both
  `lib/tools.js` and `lib/mcp.js` (above Bob's `2026-12-04.1`, since
  this candidate adds two supervisor tools). Bob's
  `agent_submit_pending_message` entry is preserved intact.
- Known environment interaction (pre-existing at base `b0eb44a`, NOT
  introduced by this candidate): `test/test-server.js`
  `tools: basic read, list, and mcp toolList work` fails ONLY in a
  LINKED git worktree — Bob's hardened repository-path checks make
  `git_log` resolve the worktree's `gitdir:` target
  (`.git/worktrees/<name>` outside the project root) and the folder
  jail refuses it. The identical test passes 12/12 in the primary
  checkout at `b0eb44a` and here at this candidate. Flag for
  Liv/Bob: either CI runs only from normal checkouts (current campaign
  reality) or the git tool needs explicit linked-worktree support.

## Rebase reconciliation against `caf73f2`

- `lib/tools.js` conflict resolved by keeping the shipped `require` of the
  new recovery constants with main's `CATALOG_REVISION` line, then bumping
  the catalog to `2026-12-04.2` in both `lib/tools.js` and `lib/mcp.js`
  (two supervisor tools are added; the same module pair already keeps
  this value identical).
- `test/test-server.js` pinned the literal `'2026-12-02.2'` twice while
  committed main already ships `2026-12-03.1`: the full suite fails on
  `caf73f2` itself, before this candidate. Those two stale literals now
  reference the `CATALOG_REVISION` constant the same file already
  imports, removing the recurring update footgun with no assertion
  weakening.

## Verified behavior (all asserted by tests)

- Active 413 → one verified native compaction → provider resumes the
  continuation; replay of a completed compaction is refused; raw nginx
  body never enters the durable journal or tool output.
- Compaction failure → bounded (≤64 KiB) deterministic handover →
  consented new session with strict old/new binding → exact bootstrap
  ack → `recovered`; each wire command dispatched exactly once; bootstrap
  after recovery refused.
- Lost (connection-destroyed) new-session response → durable `uncertain`,
  `reconcile_required`; retry with the same idempotency key never
  re-dispatches (provider call count proven over the real wire).
- Corrupt handover digest → new-session refused before any wire call.
- Same-session "confirmed" new-session receipt → rejected
  `new_session_binding_mismatch`, receipt recorded `failed`, no bootstrap.
- Cancel mid-flow and `cancelForAgent` revocation domination: cancelled
  records dispatch nothing further; stage `cancelled` preserved.
- Restart reconciliation: an interrupted `prepared` dispatch becomes
  `uncertain` / `compact_unknown` with `action_taken` evidence and zero
  retries.
- Production defaults fail closed at service, capability, manifest,
  consent, and tool-gate levels; no stage change or receipt is written by
  a refused command.
- Native telemetry precedence and revocation over a real disposable HTTP
  wire: fresh authenticated `pig-extension` events replace the terminal
  `unknown` (reconciled `status: working`, settled evidence, per-field
  source), and after admin revocation later events are 401, the
  agent-scoped snapshot is unbound, and reconciliation falls back to the
  terminal observation without stale native claims.
- Installed-version boundaries remain as previously verified: PiG
  `0.5.1+1.3.0.1402973a` (no verified compact/new/bootstrap command →
  suggest + manual), Codex `0.172.0` hooks telemetry-only, `pi` not
  installed. No goal or recovery command is claimed supported for any
  installed client; no arbitrary slash-command forwarding exists.

## Test runs

- `node test/test-context-recovery-negative-controls.js` → exit 0
  (9 pass, 0 fail).
- `node test/test-context-recovery-fake-provider.js` → exit 0
  (7 pass, 0 fail; two assertions updated to the corrected honest typed
  results for corrupt-digest pre-dispatch refusal and wrong-binding
  post-dispatch ambiguity, with the same no-replay wire-count proofs).
- `node test/test-context-recovery.js` → exit 0 (13 pass, incl. the new
  terminal-failed-compaction regression).
- `NODE_PATH=/root/repos/ai/easy-mcp/node_modules node --test
  --test-concurrency=1 test/*.js` (post-rebase tree, linked worktree)
  → 428 tests, 425 pass, 2 pre-existing environment-guarded skips,
  1 failure: the worktree-only `git_log` jail interaction documented
  above, reproduced identically at base `b0eb44a` without this
  candidate; all recovery/native suites pass standalone with exit 0.
  On a normal checkout the same suite is fully green (`test-server.js`
  12/12 verified on `b0eb44a`). The `@xterm/headless` suites require
  the campaign's documented NODE_PATH.
- `python3 -m unittest integrations/pig-native-telemetry/test_outbox.py`
  → 17 pass (unchanged by this candidate).
- `test/test-native-production-dispatch.js` spawns the real patched
  `server.js` and passes, proving the new server wiring boots and
  dispatches exactly once.

## Boundaries kept

- Per the campaign correction: the primary worktree's uncommitted
  five-file supervisor direct-main patch (README.md, lib/mcp.js,
  lib/tools.js, test/test-git-review.js, test/test-server.js) was not
  read-modified, copied, or duplicated; overlapping catalog/tools
  resolution is deferred to integration after Bob's commit. This branch
  only carries the Jin files listed above.
- Alice shared-scope coordination: the `server.js` change set is
  confined to the context-recovery imports, service construction,
  `/api/context-recovery` journal field, and the agent-selection
  revocation line already owned by coordination/native-telemetry
  invalidation — no restoration, grant, or identity logic was touched;
  Alice's workspace-restoration edits elsewhere in `server.js` will not
  semantically collide, and Liv resolves any textual overlap at merge.
- No edits to `lib/zellij.js`, delivery/store transport, TUI, dashboard
  JS, or browser code (Hugo/Agy/Liv/Ken areas). Coordination interfaces:
  Hugo's terminal effects remain the only pane-mutating path; this
  candidate never sends keys. Alice's binding identity feeds
  `bindingForAgent` unchanged. Ken's role endpoints own pairing
  authorization; the telemetry wire here reuses those documented routes.
- `integrations/pig-native-telemetry/__pycache__/` left untracked.
- No live commands, no provider calls, no installs, no config changes.

## Unresolved for acceptance

- Independent review by Liv (required; not self-certified).
- Live installed-client smoke (PiG disposable session, manual suggested
  commands only) remains operator-side; automated evidence here is
  deterministic fixtures/wire only.
- Matrix p01 wording update is Liv/Ken-owned integration.
