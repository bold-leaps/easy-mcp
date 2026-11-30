# Easy MCP browser completion extension (first milestone)

This is a mock-backed, draft-only first slice for Chrome MV3 and Firefox WebExtensions. It observes a versioned completion-feed contract, persists a bounded queue in extension-local storage, and keeps conversation routing explicit. The toolbar popup is scoped to the active verified `/c/<conversation-id>` ChatGPT page. The separate Control Center shows all configured bindings and editable queue items.

The current build deliberately has no live server transport, credential provisioning, automatic prompt submission, or browser installation. `src/background.js` contains the coordinator boundary where a reviewed read-only observer transport will be attached. It must not reuse Easy MCP's master token. Agent summaries are not consumed; generated notifications use the fixed template in `src/core.js`.

## Contract

`contract-v1.json` is the shared fixture. The proposed endpoint returns `protocol_version`, `next_cursor`, `replay_gap`, `server_time`, and bounded terminal events with stable `event_id`, `task_id`, agent display identity, outcome, observation time, and verification status. The browser deduplicates by binding plus event ID before advancing its cursor. Invalid or unsupported responses are unavailable errors, not empty success.

The server-side legacy feed may evolve independently, but it must preserve these assumptions at the version boundary. No changes were made to the independent `ken/browser-completion-feed` worktree.

## Build and load unpacked

From the repository root run `node integrations/browser/build.js`.

Chrome: open `chrome://extensions`, enable Developer mode, choose **Load unpacked**, and select `integrations/browser/dist/chrome`.

Firefox: open `about:debugging#/runtime/this-firefox`, choose **Load Temporary Add-on**, and select `integrations/browser/dist/firefox/manifest.json`.

The optional host permissions are placeholders for a future exact origin grant and are not used by the mock build. A production build must replace them with the approved Easy MCP origin and ChatGPT origins. Credentials belong only in background storage; this build stores none.

## Safety and limitations

- Only a verified visible ChatGPT URL conversation ID is routable; new chats, unsupported routes, navigation changes, and non-ChatGPT pages are unbound.
- The content adapter only observes visible composer readiness and prepares plain text. It never reads conversation history, sends, presses Enter, or accesses cookies/session tokens.
- Busy, non-empty, disabled, changed, or unknown composers fail closed.
- Browser alarms are best-effort wakeups and do not survive restart; cursor, bindings, events, and queue state are stored before a future transport acknowledges progress.
- Queue edits use revisions, cancellation leaves event tombstones, and batching is bounded by item count and UTF-8 bytes.
- Real ChatGPT UI smoke testing, live credentials, automatic submission, private APIs, and server integration are deferred pending review.

Browser API references checked on 2026-11-30:

- Chrome service-worker lifecycle: https://developer.chrome.com/docs/extensions/develop/concepts/service-workers/lifecycle/
- Chrome service-worker events and storage: https://developer.chrome.com/docs/extensions/get-started/tutorial/service-worker-events
- MDN cross-browser background manifest support: https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/manifest.json/background
- MDN alarms: https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/API/alarms
- MDN storage: https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/API/storage
