# Jin independent pending-Enter acceptance — 2026-12-04 (first restart)

Owner directive: temporary independent acceptance while Ken is blocked.
Base: exact main `b0eb44a05328654f141fb9158cdf7f71ee4baca2` (verified
toplevel/branch/HEAD first; `zellij --version` = **0.44.1** installed).
Branch: `acceptance/jin-pending-enter-20261204` (private, dedicated;
NOT merged to main; Bob integrates). Recovery candidate `b46aab86` on
`campaign/final-jin-20261203` preserved unchanged.

## What Bob must integrate (do NOT edit his paths — review only)

Read-only review of the landed feature (`f3bd8ec`) and the currently
UNCOMMITTED direct-main correction diff (lib/zellij.js,
lib/delivery-store.js, test/test-zellij.js) identified four actual
defects at `b0eb44a`, all matching the owner's named correction scope:

1. Requested-agent binding: `submitPending(agent_id, ...)` used the
   caller's agent only for the target lock and tool authorization while
   the effect ran against the stored record's agent. LIVE REPRODUCTION:
   in the real-Zellij acceptance run, a submit naming worker C's agent
   for worker B's pending request returned `delivery_state: submitted`
   and the worker B fixture recorded the Enter (`crCount 1`): a foreign
   caller crossed pane intent.
2. Stale durable view: the controller read its in-memory `deliveries`
   cache first (populated at construction), so an external claim is
   invisible to a long-lived controller. The correction's
   `deliveryStore.getCurrent` + transport/delivery-state requirement
   (`uncertain/unknown/paste_accepted`) is the right contract. The
   store-level `claimEnterAttempt` CAS already prevents the worst
   double-Enter; the cache read is still a contract violation (it can
   approve submits against records no longer pending).
3. Instruction reference privacy/TOCTOU: `b0eb44a` accepted a
   world-readable (0644) instruction file (REPRODUCED: correction
   contract test red at base) and `lstat`+`readFileSync` without
   `O_NOFOLLOW`, size bound, or ownership (uid) checks.
4. Safe composer: the immediate pre-Enter observation did not recheck
   `input_readiness`, nor `held`/`exited` pane state (targetSignature is
   tab/pane-id only — REPRODUCED: Enter dispatched at a pane that became
   held between observations in the contract harness).

## Deliverables in this commit

- `test/test-pending-enter-corrections.js` — deterministic correction
  contract (mocked exec, real durable delivery store, disposable roots).
  At `b0eb44a`: 3 RED (the reproduced defects 1/3/4), 2 green (CAS
  intent-shape + durable-claim regression). On Bob's corrective SHA all
  5 must be green.
- `test/test-pending-enter-zellij-acceptance.js` — gated by
  `EASY_MCP_RUN_PENDING_ENTER_ACCEPTANCE=1`: REAL installed Zellij
  0.44.1 disposable session + ordinary `server.js` HTTP
  (`/call`, `/api/settings`, `/api/agent-status`; admin/token env).
  Five deterministic delayed-composer worker panes (20s deferred
  composer render) genuinely accept the paste; the production send
  durably fails pre-Enter with `transport_state=uncertain`,
  `failed_phase=paste_accepted`, `enter_attempted=false` — VERIFIED
  LIVE. The matrix then asserts: explicit confirmed
  `agent_submit_pending_message` produces exactly ONE Enter with an
  independent worker-side instruction-read receipt and no repaste
  (`taskOccurrences=1`, `crCount=1`, single `enter_attempted`
  reservation evidence); refused repeat adds nothing; unconfirmed
  refused; foreign caller refused (red at base — defect above);
  concurrent submits → exactly one success/Enter; ambiguous prior Enter
  (durable claim seed) never retried — live worker crCount 0;
  revocation dominates; read-only refuses; operator-typed draft
  mutation refuses; agent/observer roles cannot discover the tool. All
  panes/roots/session disposable and removed; no real agent touched.
- At base the live matrix runs Case A+B green and stops red at Case C
  (defect 1). Rerun it after integration: expected fully green.

## Exact runs

- `node test/test-pending-enter-corrections.js` at `b0eb44a` → exit 1;
  `not ok` = binding, privacy, held-target (defects); pass = cache-CAS,
  intent-shape.
- `EASY_MCP_RUN_PENDING_ENTER_ACCEPTANCE=1 node
  test/test-pending-enter-zellij-acceptance.js` at `b0eb44a` → exit 1
  at Case C after live A/B green (evidence above).
- Focused suite `NODE_PATH=/root/repos/ai/easy-mcp/node_modules node
  --test --test-concurrency=1 test/*.js` (excluding the gated live file)
  at `b0eb44a` + acceptance tests → 416 tests, 410 pass, 4 fail =
  exactly the 3 intentional defect reds + the previously reported
  worktree-only `git_log` jail environment case (reproduces at base
  without any acceptance files; 12/12 in a normal checkout).

## Hugo compatibility

Hugo transport branch `campaign/final-hugo-20261203` tip `406abbe`
(observation freshness manager) was merge-tested with this acceptance
branch in a throwaway integration branch; the correction contract suite
runs against the combined tree (see handoff note for the recorded
outcome). No acceptance changes depend on Hugo internals.

## Integration handoff

Bob: `git log acceptance/jin-pending-enter-20261204` → single commit;
run both suites against your corrective SHA + this test commit (apply
via `git cherry-pick` of the tests or merge the acceptance branch into
your integration branch). Gate: all 5 corrections green, live matrix
green, and `test-pending-enter-corrections.js` included in the
sequential CI set. Do not weaken the 20s deterministic delay or the
live-pane crCount/paste assertions.

## Integrated-main rerun — 2026-12-04

On actual main `90fdbef` (after the reviewed S3b and Alice A2 deltas), the
exact command
`EASY_MCP_RUN_PENDING_ENTER_ACCEPTANCE=1 node test/test-pending-enter-zellij-acceptance.js`
exited **1** after **27.48s** at Case A. The ordinary server returned
`observation deadline exceeded` while confirming the delayed composer, before
the matrix's expected pending receipt was established. No successful Enter or
matrix completion is claimed. J1 therefore remains unchecked. The revised
numeric-suffix writes, rendered-length receipt and missing-other-pane receipt
handling were preserved; the remaining gate is coordination of the 20-second
delayed worker with Hugo's current observation deadline.

