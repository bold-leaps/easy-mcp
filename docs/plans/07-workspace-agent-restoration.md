# Plan 07 — workspace-scoped agent enablement and subscription restoration

Status: proposed extension to existing functionality, 2026-11-30. Related to Plan 02 registration and Plan 05 browser control center. No changes to live settings authorized by this document.

## Existing behavior and gap

The integrated implementation already offers human opt-in remembered agent enablement through rememberEnabledAgents / EASY_MCP_REMEMBER_ENABLED_AGENTS=1. docs/agent-protocol.md describes exact session, agent ID and pane metadata fingerprint matching, and revocation. The running server currently reports agent_enablement_policy=memory_only. This plan extends that mechanism, rather than replacing it, to remember selections and authorized grants separately for multiple project/workspace contexts and expose restoration results in the extension.

The requirement is: when stopping and starting Easy MCP in the same project/workspace, restore the agents that the user previously enabled if their identity and authorization remain valid. Check that they still exist. A name match or recycled pane number alone is not sufficient.

## Distinguish three kinds of state

1. Server authorization: which agent instances may receive supervisor actions. This is authoritative and server-owned. Persist only under explicit human-approved remembered-enablement policy.
2. Workspace preferences: the set of previously enabled/desired agents and presentation labels for a particular workspace, including missing agents. This is not authorization and may be shown for manual reconciliation.
3. Browser monitoring preferences: which authorized agents the extension observes and routes to which ChatGPT conversations. These can persist locally even when agents are offline, but cannot grant server privileges.

No implicit authorization transfer between these layers. Observer credentials remain read-only. User can manage grants via the local TUI/dashboard or other expressly authorized server management surface.

## Stable identities

Use server installation ID (private persistent random ID, not tunnel URL), workspace ID (canonical root and stable server-owned identity, not display name), Zellij session identity/epoch, pane identity, agent instance ID and optional native registration identity. Verify which identity evidence actual Zellij/client versions supply. A browser conversation ID is a routing key only, not a local agent authorization key. Do not equate server restart with Zellij restart. A server may restart while the original agents remain alive.

Persist grants with workspace ID, approved agent binding, session/instance evidence, fingerprint version, approved_at, last_seen_at, revoked_at or revocation tombstone, and source of authorization. Avoid raw prompts, credentials, terminal screen data or mutable title as sole identity. Title changes should not by themselves prove replacement or justify authorization; preserve the current conservative behavior until stronger stable identity evidence has been implemented and tested. If the current adapter cannot distinguish a recycled pane from its predecessor reliably, fail closed and require confirmation. Native registered agent continuity may provide stronger evidence in future.

A workspace move, rename, path alias, cloned repo, separate worktree, different server, recreated Zellij session, or agent process replacement must not silently inherit grants. Offer an explicit human-reviewed migration/rebind where useful. No broadening of folder jail or project access.

## Server restoration algorithm

On start or human-authorized workspace switch:

1. Resolve the current canonical workspace and its authorized remembered-enablement setting. Read bounded, versioned grants/preferences with existing private persistent-store protections. If absent or invalid, start with no restored grants.
2. Fetch a fresh reliable agent inventory. Validate current Zellij session and identity evidence, distinguishing incomplete observation from genuine absence. Never authorize from stale inventory alone. Wait for fresh inventory if Zellij is not ready.
3. For each remembered grant in this workspace, reconcile with exact eligible live instance, current policy and revocation. Restore only if all required identity checks succeed. Preserve desired selection separately for missing/offline/uncertain instances. No automatically restored grants for other workspaces.
4. Record structured result per remembered item: restored, missing, observation_pending, changed_identity, revoked, policy_disabled, workspace_mismatch, unsupported_identity or error. Include reason, source and observation time. Do not erase all preferences due to transient discovery failure.
5. Apply only verified enabled set atomically under authorization lock/revision. Recheck before every actual control action; an agent that disappears or changes after restore cannot receive commands. Do not replay old commands, tasks or recovery actions on restart.
6. On user enable, disable, forget, disable-all or opt-out, persist the authorization decision immediately. A revocation dominates stale remembered state and previous snapshots. Opt-out disables restoration; keep or clear non-authorizing preferences according to explicit user choice. Disable-all revokes all current workspace grants, not just transient visibility.
7. Periodically reconcile existence and validity without re-authorizing changed agents. Temporarily missing instances may become available under the same verified grant if policy allows and identity continuity is proven. Missing agents never silently map to new agents. Concurrent changes and multiple server processes must not overwrite newer grants.

Do not change default behavior without explicit human choice. Expose a clear setting in TUI/dashboard: Remember enabled agents for this workspace. Once opted in, same-workspace restoration works automatically for verified surviving instances. Also provide remember monitored selections in the browser independently, default on after a subscription has been approved.

## API and UI

Extend existing capability/state endpoints with stable server/workspace identity, effective remembered-enablement policy, restoration revision, restoration summary and safe reasons. Provide read-only scoped agent inventory and restoration status to observers (no other workspace metadata). Reuse Plan 02 role boundaries. API must distinguish desired/remembered, currently present, currently authorized/enabled, and monitored/subscribed. Return last observed time and source. Mark disabled or uncertain agents clearly; a remembered checkbox must not imply authorization.

Server TUI/dashboard: workspace-specific remember toggle, restoration report, missing/changed agents, confirm rebind, forget item, disable-all, revoke and clear remembered grants. Show why a grant was not restored. Confirm reauthorization using fresh target identity, not a stale row. Keep settings stable across server restart. Document how to disable feature, revoke credentials and migrate legacy single-session grants safely.

Browser extension: per-workspace list of previously monitored agents; load server state after reconnect and retain matching monitoring subscriptions only within their approved scope. Display restored, offline, disabled, replaced, pending confirmation and revoked status. If server lacks the capability, show remembered selection only and offer manual server configuration guidance. Browser never edits local config, sends terminal commands or invokes enablement through observer credentials. If user opens a different workspace, retain old subscriptions separately rather than carry their agents into the new workspace. Queued historical messages keep original source/destination.

## Migration and storage

Version current remembered-enabled record format. Migrate trusted existing records only if workspace and identity provenance can be established; otherwise preserve as non-authorizing preferences requiring review. Use existing atomic transaction/lock/ownership checks, bounded retention, explicit corruption and capacity errors; fail closed on invalid authorization records. Scope writes to workspace and server instance. Keep revocation evidence long enough to defeat stale data replay. Avoid persisting secrets in browser preferences. Tunnel rotation requires authenticated same-server identity or explicit rebind; it is not evidence that agents changed.

## Test matrix

- Restart Easy MCP with same workspace and still-running same Zellij agents: exact previously approved grants restore after opt-in.
- No opt-in: no automatic enablement, remembered non-authorizing selection still visible if configured.
- Different workspace, nested repo/worktree, canonical path alias, cloned root or different server: no cross-scope grant.
- Missing, replaced, recycled, renamed or newly created pane; changed session; same label but different agent; transient incomplete inventory; native identity mismatch: safe reconciliation, no unapproved actions.
- Revocation/disable-all followed by restart, stale registry, concurrent UI change, corrupted store and crash: revocation wins, no accidental restore.
- Workspace A -> B -> A: independent valid grants/preferences, accurate status, no command replay.
- Browser restart, server restart, new tunnel with pinned server identity, two servers with identical agent IDs, multiple ChatGPT conversations: correct monitoring list and destination, no cross-server notification.
- Observer attempts enable/rebind or inspect unauthorized workspace: denied. Browser cancellation/queue pause does not revoke agent authorization or cancel tasks.
- Isolated full Node tests and browser mock integration; disposable same-session restart acceptance, then explicitly authorized live test.
- [x] P07-UNAVAILABLE-01: disposable server without Zellij reports the specific zellij_unavailable reason, no restored or authorized agents, unknown presence/no observation timestamp, and retains remembered preferences. The focused startup control passed 1/1 after correcting the obsolete aggregate reason assertion; no live grants or production settings changed.

Acceptance: after the human enables remembered grants for a workspace, stopping and starting Easy MCP in that workspace restores only verified surviving approved agents, reports missing/replaced/uncertain ones, and the extension resumes matching monitoring subscriptions without broadening permissions or rerouting queued input.
