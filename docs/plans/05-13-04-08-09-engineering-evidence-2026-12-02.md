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
