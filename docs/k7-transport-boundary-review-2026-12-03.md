# K7 transport-boundary review — 2026-12-03

This is the K-owned review of Liv's integrated transport and volume boundary.
It records source-level findings, not a claim of live browser or provider
activation.

## Reviewed boundaries

- `lib/zellij.js:75-87` binds a discovered process to the actual
  `ZELLIJ_PANE_ID` and `ZELLIJ_SESSION_NAME` from `/proc/<pid>/environ`.
  Missing, duplicate, stale or mismatched evidence remains unavailable; the
  implementation does not trust titles, tab names, cwd or model labels as
  immutable identity.
- `lib/zellij.js:760-844` revalidates authorization, pane continuity, client
  family, composer contents and readiness after paste and immediately before
  Enter. A changed target, revoked scope, draft, menu, background work or
  uncertain capture prevents the next terminal effect.
- `lib/zellij.js:486-515` retains unresolved delivery references through a
  bounded window and writes an expiry/reclaim tombstone before removing the
  instruction file. A submitted transport receipt is not treated as agent
  consumption.
- `scripts/plan14-production-volume.js` and
  `docs/plan14-production-volume-evidence-2026-12-03.md` now retain per-request
  IDs and instruction references and compare the complete receiver set. The
  recorded 10-trial two-pane run is exact 10/10; the 1000-trial statistical
  run intentionally remains a one-pane, explicitly authorized unknown-
  readiness baseline and is not presented as strict multi-pane proof.
- Browser worker, HTTP, queue, restart, revocation, packaging and DOM/VM
  evidence passes. The repository has no real ChatGPT composer/Send automation
  path, so live browser-account and automatic-prompt behavior remain live-only
  rather than being inferred from fixtures.

## Findings and disposition

No unsafe identity, secret-logging, or terminal-effect bypass was found in the
reviewed integrated boundary. The remaining limitations are explicit:

1. Arbitrary pre-existing panes without verified process-environment binding
   are unavailable for dispatch.
2. Zellij 0.44.1 lifecycle events are not required; snapshot/capture fallback
   is the supported baseline.
3. Live browser-account automation, client installation, activation, restart,
   push and permission changes require separate human approval and were not
   performed.

The K runtime fence is shared at the final delivery authorization callback in
`lib/supervisor-server-adapter.js`; the reviewed transport therefore cannot
claim a successful paste/Enter after a runtime stop or scope revocation.
