# Remembered restoration and onboarding identity contract — 2026-12-03

This records the state contract that the workspace-restoration policy and the
Plan 02 onboarding identity path now actually implement, and the corrections
that brought the implementation into line with Plan 07 and Plan 02. It is a
read-only presentation and policy contract: no field in it grants anything.

## The three layers, named separately

1. Durable workspace record (`rememberedAgentWorkspaces[<workspace id>]`):
   `policy`, `revoked`, `revision`, `grants` (authorizing only when this
   installation minted them and a fresh complete inventory proves the exact
   identity survives) and `pending` (non-authorizing remembered selections,
   each with an explicit `pending_reason` and optional `revoked_at`).
2. Live authorization in this process: restored grants
   (`rememberedAuthorizedAgents`) plus separately authorized current-session
   selections (`ephemeralAuthorizedAgents`).
3. Operator-facing report (`enablementRestore`, `sessionAuthorization`,
   `sessionOnlyAgents`): what is remembered, what is authorized right now, and
   what needs an explicit rebind.

## Read-only report contract

`GET /api/settings`, `POST /api/settings` and `GET /api/dashboard` expose:

- `enablementRestore.policy|revoked|revision|workspace_id|installation_id|observed_at`
- `enablementRestore.enabledAgents|restored|skipped`
- `enablementRestore.details` — one row per remembered item: `agent_id`,
  `state`, `reason`, `source` (`remembered_grant`, `fresh_inventory`,
  `remembered_preference`, `durable_revocation`, `current_session`),
  `observed_at` when an observation backs the row, `requires_rebind` when only
  an explicit human action can restore authority, and `scope_mismatch` when
  the remembered item belongs to another workspace or installation
- `enablementRestore.preferences` — the non-authorizing rows alone
- `enablementRestore.desired_agent_ids|remembered_grant_agent_ids|pending_agent_ids|authorized_agent_ids|restored_agent_ids|requires_rebind_agent_ids`
- `sessionAuthorization.details[]` with `session_verified`, `session_only`,
  `missing`, `changed_identity` or `revoked`, plus `sessionOnlyAgents`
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
- `test/disposable-agent-harness.js` — shared disposable fixture process,
  deterministic transport shim, private-session Zellij helpers and server
  driver. Ambient `ZELLIJ*` environment identities are stripped so a test can
  never address the operator's live session.

Run against the pre-correction baseline `d990cf8` in a scratch worktree, eight
of the nine new cases fail (only the pairing/role-scope case, which was
already correct, passes), and the installation-scope file also exceeded its
baseline run timeout. They are regression tests for the corrections above, not
a restatement of existing coverage. At current main all four files pass, and
the full repository suite is 412 tests with 0 failures and 4 opt-in skips.

## Still excluded

- Live remembered-grant migration for the operator's own session stays a human
  decision; the feature remains default-off and nothing here activates it.
- Browser monitoring subscriptions remain separate (Plan 05/13 scope); this
  change does not touch them and does not classify "monitored" state.
- An ordinary shell-launched agent has no family-detectable process lifetime
  under the installed transport, so it stays session-only with an explicit
  reason and requires rebind. That is a documented transport limit, not a
  permission to relink by name or pane number.
