# Effective agent authorization decision

## Decision

Remembered enablement is a durable preference, not the live authorization
set. Easy MCP now tracks three separate facts:

- the durable workspace preference and its grants;
- this process's explicit remembered-enablement opt-in;
- live authorization sources: remembered grants versus ephemeral/manual grants.

The reconciliation timer may refresh durable preferences and evidence, but it
cannot opt a memory-only process into remembered authorization. It removes
remembered authorization when the durable record is revoked, replaced, or
cannot be proven by a complete scoped inventory. It preserves separately
authorized ephemeral agents during that reconciliation.

Startup and an explicit workspace switch may adopt that workspace's existing
remembered opt-in. An external record appearing later cannot. This prevents a
second process from silently granting agents in the first process, while
preserving immediate revocation dominance.

## Evidence

`test/test-effective-authorization.js` uses disposable Easy MCP servers and a
fake Zellij executable to exercise startup, settings mutation, the real
five-second reconciliation timer, external policy changes, revocation, and an
incomplete inventory. `test/test-restoration-lifecycle.js` covers revocation
and A-to-B-to-A workspace lifecycle behavior. The pure restoration tests retain
the exact-identity, scope, freshness, and incomplete-inventory cases.

`docs/restoration-identity-contract-2026-12-03.md` records the follow-up
corrections and the read-only report contract: the workspace generation is now
always derived from this installation and workspace path (a migrated or copied
record cannot authorize another server), deselection and forget and opt-out are
distinct durable actions, non-restorable remembered selections report their real
reason instead of staying observation-pending, and a verified pane replacement
revokes the onboarding credential bound to the previous instance. The follow-up
pass adds the remaining Plan 07 cross-layer guarantees: remembered, currently
present, currently authorized and session-authorized are separate reported
layers with browser monitoring kept entirely outside them, every reported
timestamp names the evidence behind that exact row rather than the report time,
unusable inventory evidence fails closed per row without erasing a remembered
selection, and a durable remembered write must present the exact installation,
workspace and revision its control was rendered from. Evidence is in
`test/test-restoration-installation-scope.js`,
`test/test-restoration-preference-retention.js`,
`test/test-restoration-inventory-integrity.js`,
`test/test-restoration-cross-layer-http.js`,
`test/test-restoration-zellij-restart.js` (installed Zellij, opt-in) and
`test/test-onboarding-identity-lifecycle.js`.

## Boundaries

The TUI and MCP APIs continue to expose the existing remembered preference for
compatibility; the settings response additionally reports the process-local
remembered opt-in. Terminal authorization remains subject to fresh Zellij
identity checks. Native telemetry and browser control remain independently
scoped and are not activated by this change.
