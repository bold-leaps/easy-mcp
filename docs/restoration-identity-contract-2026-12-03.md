# Remembered restoration and onboarding identity contract — 2026-12-03

This records the state contract that the workspace-restoration policy and the
Plan 02 onboarding identity path now actually implement, and the corrections
that brought the implementation into line with Plan 07 and Plan 02. It is a
read-only presentation and policy contract: no field in it grants anything.

## The four layers, named separately

1. Durable workspace record (`rememberedAgentWorkspaces[<workspace id>]`):
   `policy`, `revoked`, `revision`, `grants` (authorizing only when this
   installation minted them and a fresh complete inventory proves the exact
   identity survives) and `pending` (non-authorizing remembered selections,
   each with an explicit `pending_reason` and optional `revoked_at`).
2. Currently present: what one fresh, complete, in-scope observation actually
   saw. A pane can be present without being verifiable, so the layer also names
   the rows whose identity evidence is unusable.
3. Live authorization in this process: restored grants
   (`rememberedAuthorizedAgents`) plus separately authorized current-session
   selections (`ephemeralAuthorizedAgents`).
4. Operator-facing report (`enablementRestore`, `sessionAuthorization`,
   `sessionOnlyAgents`): what is remembered, what is present, what is
   authorized right now, and what needs an explicit rebind.

Browser monitoring and subscription state is a fifth layer owned by the browser
feed. It never appears in, and is never inferred from, any field below. A
remembered server grant says nothing about a monitored subscription and the
other way around.

## Read-only report contract

`GET /api/settings`, `POST /api/settings` and `GET /api/dashboard` expose:

- `enablementRestore.policy|revoked|revision|workspace_id|installation_id|observed_at|generated_at`
- `enablementRestore.enabledAgents|restored|skipped`
- `enablementRestore.details` — one row per remembered item: `agent_id`,
  `state`, `reason`, `source` (`remembered_grant`, `fresh_inventory`,
  `remembered_preference`, `durable_revocation`), `observed_at` when an
  observation or durable fact backs that exact row, `recorded_at` for the
  durable record's own time, `requires_rebind` when only an explicit human
  action can restore authority, and `scope_mismatch` when the remembered item
  belongs to another workspace or installation
- `enablementRestore.preferences` — the non-authorizing rows alone
- `enablementRestore.present` with `agent_ids`, `unsupported_agent_ids`,
  `observed_at`, `complete` and `reason`; flattened as
  `present_agent_ids`, `present_unsupported_agent_ids` and
  `present_observed_at`. `null` means unknown, never "nothing is present"
- `enablementRestore.desired_agent_ids|remembered_grant_agent_ids|pending_agent_ids|authorized_agent_ids|session_authorized_agent_ids|remembered_authorized_agent_ids|restored_agent_ids|requires_rebind_agent_ids`
- `sessionAuthorization.details[]` with `session_verified`, `session_only`,
  `missing`, `changed_identity` or `revoked`, plus `sessionOnlyAgents` and the
  envelope's `evidence` (`fresh_observation`, `fresh_session_observation`,
  `stored_session_grants`, `incomplete_observation`, `no_session_grants`,
  `durable_revocation`)
- `agentOnboarding.registrations[]` — role, agent id, client family/version,
  session id, last contact and `revoked`, for the operator surface

### Timestamps are evidence, never decoration

- `observed_at` on a row is the timestamp of the evidence for that row: the
  inventory item, the inventory, or the durable record itself. A revoked
  preference keeps its `revoked_at`; a restored grant keeps the item's time.
- `recorded_at` is the durable record's own stored time, present even when no
  observation happened.
- `generated_at` on the envelope is when the report was built. It is never
  evidence about an agent, and nothing copies it into `observed_at`.
- When the transport is unreachable or the observation is incomplete,
  `observed_at` and `present_agent_ids` are `null` rather than a fresh stamp or
  an empty list.
- `agentOnboarding.registrations[]` — role, agent id, client family/version,
  session id, last contact and `revoked`, for the operator surface

`sessionAuthorization`, `sessionOnlyAgents` and
`agentOnboarding.registrations` are now present in `/api/dashboard`, which is
the snapshot the TUI renders. A viewer can therefore show remembered versus
desired versus active versus needing rebind without inferring anything.

## Reasons that distinguish real causes

- `workspace_generation_mismatch` — the grant was minted by another
  installation identity or another workspace path (cloned root, path alias,
  copied config). Never auto-restored; explicit rebind only.
- `identity_not_restorable` — the pane is live but the installed transport
  cannot prove a stable process lifetime (for example an ordinary shell pane).
  Honest session-only status; no silent trust, no permanent
  `observation_pending` label.
- `human_deselected` — the human unticked the pane or used disable-all. The
  durable grant is revoked; the preference survives for an explicit rebind.
- `not_currently_observed` — the remembered pane is absent from a complete
  inventory. Absence never erases a preference and never authorizes anything.
- `revocation_tombstone` / `remembered_enablement_revoked` — opt-out or an
  external durable revocation dominates any in-flight or later restoration.
- `zellij_unavailable` / `inventory_unavailable` — transport loss is
  uncertainty: nothing is authorized and nothing is forgotten.
- `inventory_incomplete`, `inventory_stale`, `inventory_item_evidence_stale`,
  `inventory_scope_mismatch`, `inventory_generation_missing`,
  `inventory_observation_time_missing`, `inventory_observed_in_future`,
  `inventory_capacity_exceeded`, `inventory_shape_invalid`,
  `restoration_input_exceeds_capacity` — the observation itself is unusable, so
  every remembered row stays `observation_pending` and the present layer stays
  unknown.
- `ambiguous_current_identity` — two inventory rows name the same agent, so no
  single identity is proven. `duplicate_current_identity` — two remembered
  grants resolve to one current identity. `ambiguous_grant_identity` — two
  remembered grants claim one agent. `invalid_grant_identity` — the stored
  grant identity is unusable. `current_identity_invalid` — the pane is present
  but its observed identity evidence is unusable. None of these authorize, and
  none of them erase a remembered selection.

## Mutation guards on the durable record

A remembered write (`enabledAgents`, `rememberedEnabledAgents`,
`forgetRememberedAgents`) may optionally carry `rememberedWorkspace`,
`rememberedInstallation` and `rememberedRevision` — the exact scope and
revision the control was rendered from. Mismatches are rejected with `409` and
no mutation of any kind, including live enablement:

- `REMEMBERED_SCOPE_INSTALLATION_MISMATCH` / `REMEMBERED_SCOPE_WORKSPACE_MISMATCH`
- `REMEMBERED_AGENT_REVISION_CONFLICT` with `reason: stale_client_revision` and
  the current `revision`, so the control can refresh and retry explicitly
- `400 REMEMBERED_REVISION_INVALID` for a non-integer revision

Server-side compare-and-swap on `revision` still applies even when a client
sends no guard fields, so a concurrent durable write is never silently
overwritten. Disable-all and opt-out remain durable revocations: a later
reconciliation tick that still sees the pane does not re-authorize it.

## Decisions encoded in the implementation

- The active workspace generation is always derived from this installation ID
  and the resolved workspace path. A durable record never supplies its own
  generation, so a copied or migrated record cannot authorize another server.
  This closes the Plan 07 "different server must not silently inherit grants"
  gap that the previous record-adopted generation left open.
- Deselection, opt-out and forget are three different human actions with three
  different durable effects, as described above. Turning off a policy that was
  never on writes no revocation tombstone.
- Restoration requires an explicit workspace identity. The older
  workspace-less restoration path, which compared only pane ids and mutable
  metadata, is removed rather than kept as a fallback.
- A verified process-lifetime replacement of a granted pane invalidates the
  Plan 02 credential bound to that instance: the request-boundary continuity
  check revokes it on the next use, and the reconciliation pass now also marks
  it revoked so the operator is not shown a live registration for a dead
  instance.
- Task-role reporting and native client interfaces stay independently gated:
  enabling task reporting does not advertise native pairing, and native
  pairing stays 503 until separately authorized.

## Evidence

- `test/test-restoration-installation-scope.js` — real disposable fixture
  processes plus a deterministic transport shim: opt-in mints exactly one
  grant; restart restores only the verified survivor; a copied durable record
  on a different installation restores nothing and reports
  `workspace_generation_mismatch` with `requires_rebind`; explicit rebind mints
  a new generation-bound grant; a recycled pane identity is refused; transport
  loss and recovery never authorize or erase.
- `test/test-restoration-preference-retention.js` — deselect, forget, opt-out
  and absent-inventory semantics, including durable-record inspection.
- `test/test-restoration-zellij-restart.js` — installed Zellij 0.44.1
  acceptance with a real disposable session, real shell and real client-style
  panes, real SIGTERM/restart cycles, real A→B→A workspace switch, an external
  durable revocation crossing a live reconciliation tick, explicit rebind,
  disable-all, and a killed granted process. Opt-in:
  `EASY_MCP_RUN_ZELLIJ_ACCEPTANCE=1 node --test test/test-restoration-zellij-restart.js`.
- `test/test-onboarding-identity-lifecycle.js` — the real authenticated HTTP
  surface: capability gating, pairing refused for an unpaired or
  wrong-workspace pane, one-use challenge replay refused, expiry refused,
  exact identity/project scope, role-filtered catalog, observer cannot write
  agent events, explicit revocation kills the credential, and a verified pane
  replacement invalidates and visibly revokes the bound registration.
- `test/test-restoration-inventory-integrity.js` — deterministic policy-layer
  controls for inventory integrity and evidence honesty: duplicate inventory
  rows, a pane present without usable identity evidence, a stored grant with
  unusable identity, foreign-scope rows, stale per-item evidence, incomplete
  and future-dated observations, durable revocation timestamps, and the
  present-versus-unsupported distinction.
- `test/test-restoration-cross-layer-http.js` — the same layers over the real
  authenticated HTTP control plane: the dashboard contract Agy consumes
  (remembered versus present versus authorized versus session-only, with no
  monitoring inference in either direction), exact-scope and revision-guarded
  remembered mutations with a concurrent durable write in flight, and a
  disable-all followed by a real reconciliation tick and an unreachable
  transport. This is the operator-contract pin; a browser subscription is not
  represented here at all.
- `test/disposable-agent-harness.js` — shared disposable fixture process,
  deterministic transport shim, private-session Zellij helpers and server
  driver. Ambient `ZELLIJ*` environment identities are stripped so a test can
  never address the operator's live session.

Run against the pre-correction baseline `d990cf8` in a scratch worktree, eight
of the nine original new cases fail (only the pairing/role-scope case, which was
already correct, passes), and the installation-scope file also exceeded its
baseline run timeout. They are regression tests for the corrections above, not a
restatement of existing coverage.

Measured counts, not aspirational ones.

- On this branch at `1552453` (base main `caf73f2`): 418 tests, 413 pass, 1
  fail, 4 opt-in skips. The failure was in `test/test-server.js`: authoritative
  `main` then carried a stale `catalog_revision` expectation while `lib/mcp.js`
  had advanced to `2026-12-03.1`. It reproduced on plain `main` before any
  change here and has since been corrected on `main`.
- On the follow-up layer commit (this change) at branch tip: `node --test
  --test-concurrency=4` → 432 tests, 427 pass, 4 skipped, and the single
  remaining failure is still that stale catalog assertion inherited from the
  branch base. The branch was not rebased, because the reviewed commit
  `1552453` is preserved exactly.
- Merged with current `main` `b0eb44a` in a scratch worktree (merge commit
  `b4797d3`, clean apart from an auto-merge in `lib/zellij.js`): 436 tests,
  431 pass, 1 fail, 4 skipped in 106 s at `--test-concurrency=2`. The catalog
  assertion passes there. The one failure in that state is
  `test/test-server.js` → "tools: basic read, list, and mcp toolList work":
  `Error: Path escapes project folder: <primary>/.git/worktrees/<name>`, raised
  by the repository-review boundary for a linked worktree whose git directory
  sits outside its own project root. It reproduces on plain `b0eb44a` with none
  of these changes present, so it is a worktree/CI parity item, not a defect in
  restoration code.
- `EASY_MCP_RUN_ZELLIJ_ACCEPTANCE=1 node --test test/test-restoration-zellij-restart.js`:
  2 tests, 2 pass, 0 fail, in about 39 seconds, with no leftover disposable
  session or temporary root.
- `node --test test/test-restoration-inventory-integrity.js`: 11 tests, 0 fail.
- `node --test test/test-restoration-cross-layer-http.js`: 3 tests, 0 fail.
- An isolated `node --test test/test-tui.js` run passes 17/17 both on this
  branch and at `caf73f2`. Under heavy concurrent load on this host (load
  average 7-13, four cores) full-suite runs at `--test-concurrency=4`
  intermittently fail a timing-sensitive frame assertion in that file and once
  left the file pending until the suite timeout. The same merged tree is green
  at `--test-concurrency=2`. Treat it as load-sensitive timing in that file,
  worth its own hardening item, not a restoration regression.

## Cross-owner coordination

- Agy: the report fields above are the whole contract, pinned by
  `test/test-restoration-cross-layer-http.js` against a real server fixture.
  `authorized_agent_ids` is the live set, so an operator count built from it
  matches what can actually act; `session_authorized_agent_ids` and
  `remembered_authorized_agent_ids` explain where each came from.
- Jin: `invalidateReplacedRegistrations` in `server.js` is now the single place
  that reacts to a verified pane replacement (coordination credential revoked,
  native telemetry invalidated, registration shown revoked). Jin's
  `contextRecoveryService.cancelForAgent(agentId)` hook must be added at that
  same point, not only in the `selectionChanged` branch, or context recovery
  keeps live state for an instance that no longer exists. The two edits touch
  adjacent lines in `POST /api/settings`, so they will conflict trivially at
  merge time; keep both.
- Liv: browser monitoring/subscription remains entirely in the browser feed.
  No field here implies a subscription and no subscription implies a grant.

## Still excluded

- Live remembered-grant migration for the operator's own session stays a human
  decision; the feature remains default-off and nothing here activates it.
- Browser monitoring subscriptions remain separate (Plan 05/13 scope); this
  change does not touch them and does not classify "monitored" state.
- An ordinary shell-launched agent has no family-detectable process lifetime
  under the installed transport, so it stays session-only with an explicit
  reason and requires rebind. That is a documented transport limit, not a
  permission to relink by name or pane number.
