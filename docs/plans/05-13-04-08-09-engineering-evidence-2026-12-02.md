# Plans 04/05/08/09/13 engineering evidence — 2026-12-02

This checkpoint records bounded engineering evidence from `main` after merge
`b77fa47`. It is not live activation or supervisor verification.

## Browser Plans 05 and 13

The installed-compatible source harness uses the repository's existing Node
VM/DOM fixtures and browser build allowlist; it does not install a browser or
use private ChatGPT APIs.

| Surface | Evidence | Result |
|---|---|---|
| Popup source | `test/test-browser-ui.js`, `test/test-browser-handler.js`, `test/test-browser-routing.js` | Actual `integrations/browser/src/popup.js` is loaded in a faithful DOM fixture. Current-conversation scoping, edit, pause/resume, cancel, handled, archive, copy, stale navigation, binding revision conflicts, and route immutability are exercised. |
| Control Center source | `test/test-browser-ui.js`, `test/test-browser-onboarding.js`, `test/test-browser-routing.js` | Actual `control-center.js` is loaded. Global bindings, explicit target selection, queue edit/reorder/pause/cancel/batch/manual actions, connection validation, reload/reconciliation, permission flow, and immutable sender routes are exercised. |
| Visible composer | `test/test-browser-dom.js` | Actual `content.js` is loaded against empty, draft, busy, disabled, ambiguous, wrong-target, and verification-failure fixtures. Plain-text insertion and input-event dispatch are verified only in `test_only` mode. |
| Chrome/Firefox package | `node integrations/browser/build.js`; `test/test-browser-build.js` | Both manifests are built from the allowlisted source; altered or unexpected source and mixed manifest identities are rejected. |
| Disposable server and worker | `test/test-browser-worker-production.js`, `test/test-browser-worker-http-integration.js`, `test/test-browser-background-worker.js` | Disposable Easy MCP server exercises scoped observer/worker provisioning, actual `background.js` worker configure/fetch/ack/result path, fake IndexedDB credential persistence across background reload, server restart, independent review, continuation, typed supervisor wakeup/result reference, cross-conversation denial, revocation, and no-automatic-send refusal. |

Automatic Send and real ChatGPT prompt submission remain intentionally
unsupported. The source adapter has `DRAFT_AUTOMATION_ENABLED = false`; no
test clicks Send or presses Enter. Browser-binary screenshots and live
ChatGPT smoke acceptance remain live-only gates because no browser binary is
available/authorized in this environment.

## Plan 04 native telemetry

`test/test-native-adapters.js`, `test/test-native-telemetry*.js`,
`test/test-native-production-dispatch.js`, and the PiG outbox unit suite verify
versioned capability manifests, scoped pairing, installation/workspace/session
epochs, replay/deduplication, field-level freshness, attribution, replacement,
revocation, expiry, restart re-pairing, and explicit unsupported command
surfaces. PiG authenticated control APIs remain unsupported and disabled; no
unfinished client extension was integrated.

## Plans 08 and 09

`test/test-tui.js` covers width/grapheme/control sanitization, bounded
argument previews, redaction, stale-action refusal, mutation refresh ordering,
backpressure and shutdown. `test/test-tui-headless.js` runs the interactive
TUI through `@xterm/headless` 6.0.0. These are deterministic fixture tests;
real multi-agent reconnect and visual terminal acceptance remain live-only.

## Coordination boundary

Plans 02, 06, 11 and 12 remain Ken-owned coordination/Git/supervisor work.
This checkpoint does not modify their authority, credentials, permissions,
live configuration, or release state.

## Follow-up evidence — supervisor routing and exact-byte reconciliation

The production browser-worker lifecycle fixture now routes assignment, wakeup
polling, independent review, and continuation through the real supervisor MCP
tools (`browser_worker_assign`, `browser_worker_wakeups`,
`browser_worker_review`, and `browser_worker_continue`). Provisioning and
revocation remain explicit administrative setup/teardown operations. This
proves the model-facing supervisor route rather than only testing the
administrative HTTP handlers; it remains disposable evidence and does not
authorize live browser activation.

The actual background service-worker harness also covers restart reconciliation:
when a worker restarts with an active or prepared manual-delivery lease, startup
recovery runs before control snapshots or polling, marks the affected queue item
paused and `uncertain`, records the recovery evidence, and removes the lease.
This preserves the manual review boundary and prevents silent replay. The
regression is deterministic and does not submit browser text.

Git operation reconciliation now performs a bounded repeated observation of
the branch ref, ordinary index, and durable prepared-index artifact. If those
surfaces do not remain stable across the observation window, reconciliation
stays `unknown` with `reconciliation_observation_unstable`; it never upgrades
separately timed reads into an atomic-observation claim. Approved worktree
verification remains required for a `not_applied` result. This narrows the
Plan 06 ambiguity but does not close its full crash/external-writer acceptance.

## Follow-up validation — native/restoration boundaries and exact-index guard

On the current mainline source, the disposable native/restoration suite passed
21/21: native pairing and telemetry HTTP scope/epoch/replay/revocation,
workspace-generation rejection across A→B→A changes, live binding replacement,
restart re-pairing, stable remembered-workspace generations, and durable
restoration persistence. The PiG outbox fixture independently passed 17/17.

The Git crash fixture also mutates installed index flags after the
`index_installed` boundary while preserving the same `write-tree` result. The
reconciler returns `unknown` because the exact prepared index digest no longer
matches. This is a conservative Plan 06 guard, not Plan 06 acceptance.
