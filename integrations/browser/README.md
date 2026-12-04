# Easy MCP browser completion extension (first milestone)

This is a badge/manual-copy first slice for Chrome MV3 and Firefox WebExtensions. It implements a reviewed, background-only observer GET boundary plus mock fixtures, persists a bounded queue in extension-local storage, and keeps conversation routing explicit. The toolbar popup is scoped to the active verified `/c/<conversation-id>` ChatGPT page. The separate Control Center shows all configured bindings, health, revocation, and editable queue items.

The build has a reviewed read-only GET transport but no live server credentials or browser installation in this worktree. `src/background.js` stores the observer bearer only in an extension-background IndexedDB object store; it is not placed in `storage.local`, queue records, snapshots, page DOM, content-script messages, URLs, or logs. It must not reuse Easy MCP's master token. Agent summaries are not consumed; generated notifications use a fixed template containing only the validated agent ID, full task UUID, and outcome.

## Contract

`contract-v1.json` is the shared fixture for Ken's `GET /browser/completions` endpoint. The endpoint returns `protocol_version`, numeric `next_cursor`, `replay_gap`, `server_time`, exact server/workspace/subscription identity, and bounded terminal events with stable `event_id`, UUIDv4 `task_id`, validated agent ID, outcome, event kind, revision, observation time, and verification status. The browser deduplicates by binding plus event ID before advancing its cursor. Invalid or unsupported responses are unavailable errors, not empty success.

The server-side legacy feed may evolve independently, but it must preserve these assumptions at the version boundary. No changes were made to the independent `ken/browser-completion-feed` worktree.

## Build and load unpacked

From the repository root run `node integrations/browser/build.js`.

The generated directories are browser-specific packages; do not load the
Firefox directory in Chrome or the Chrome directory in Firefox. Chrome's
package is MV3 and uses `background.service_worker`; Firefox's package is a
WebExtension MV3 package and uses `background.scripts` for its compatibility
loader.

Chrome: open `chrome://extensions`, enable Developer mode, choose **Load unpacked**, and select `integrations/browser/dist/chrome`.

Firefox: open `about:debugging#/runtime/this-firefox`, choose **Load Temporary Add-on**, and select `integrations/browser/dist/firefox/manifest.json`.

The host permissions are optional so the user can grant only the exact approved Easy MCP origin from the Control Center. The extension includes no credentials; a user-provided observer bearer is stored only in background IndexedDB after that gesture. The packaged builds do not request ChatGPT host permission because draft insertion is disabled.

The Control Center requests the exact Easy MCP origin permission from its Save-binding user gesture; the background verifies that permission before accepting the binding. Binding records in the coordinator state are authoritative. A destination or subscription cannot be changed in place; create a new binding so its cursor and queue identity cannot be reused. Chrome and Firefox builds include a packaged PNG notification icon and do not load a content script.

## Local server provisioning

1. Start Easy MCP locally with the browser completion feed explicitly enabled and a stable `EASY_MCP_BROWSER_SERVER_ID`; the feed remains disabled by default.
2. Open the local Easy MCP dashboard, select exact retained task IDs, and provision an observer. Future-agent monitoring is disabled until process continuity can be proven. The dashboard returns the server ID, workspace ID, subscription ID, and one-time observer token; keep the token only in the extension background configuration.
3. In the extension Control Center, enter the approved local HTTPS/loopback origin, those IDs, the one-time token, and an exact verified ChatGPT conversation ID. Save the binding, then use badge/manual-copy delivery.
4. Revoke from the local dashboard when access should end; reprovisioning creates a new subscription and token.

Provisioning is local-admin-only and no live credential or automatic browser provisioning is included in this candidate. Exact task scopes are required for this first live milestone. Global feed retention/capacity is shared across workspaces. Browser draft insertion, automatic Send, real ChatGPT smoke testing, and production origin approval remain disabled.

## Safety and limitations

## Reporting a browser problem safely

1. Reproduce the bounded UI symptom once and record the state shown by the
   extension or dashboard, such as `replay_gap`, `manual_copy`,
   `credential_mismatch`, or `reporting_unavailable`.
2. If the connected MCP catalog exposes `submit_issue_report` for the
   authenticated role and current safety settings, submit a `bug` or
   `enhancement` with the browser operation, expected/observed behavior, and
   minimal sanitized evidence. Otherwise notify the supervisor or follow
   `docs/issue-reporting.md`; do not run `gh` or another shell command from a
   browser pane.
3. Keep observer tokens, conversation IDs, task text, raw page/terminal
   output, private paths, credentials, and credential-bearing URLs out of the
   report. Copying a notification is only a handoff for human review, not
   delivery confirmation.

The reporting command is not implied by the browser package and is not
registered by this manual-copy milestone. Never claim tracker acceptance from
the local browser fixture or from a copied draft.

- Only a verified visible ChatGPT URL conversation ID is routable; new chats, unsupported routes, navigation changes, and non-ChatGPT pages are unbound.
- Draft insertion automation is hard-disabled in the packaged build. The content adapter is retained only as a test-only fail-closed fixture; the usable workflow is badge/notification plus manual copy. It never reads conversation history, sends, presses Enter, or accesses cookies/session tokens.
- Busy, non-empty, disabled, changed, or unknown composers fail closed.
- Browser alarms are best-effort wakeups and do not survive restart; cursor, bindings, events, and queue state are stored before a future transport acknowledges progress.
- Queue edits use revisions, cancellation leaves event tombstones, and batching is bounded by item count and UTF-8 bytes.
- Copying does not claim delivery. The user can explicitly mark an item handled, archive it, and reclaim bounded terminal records; replay gaps remain sticky until explicitly acknowledged.
- Real ChatGPT UI smoke testing, live credentials, automatic submission, private APIs, and production origin approval remain deferred pending review. The candidate's server-to-extension contract is covered by a local fixture test using an actual HTTP server response.

Browser API references checked on 2026-11-30:

- Chrome service-worker lifecycle: https://developer.chrome.com/docs/extensions/develop/concepts/service-workers/lifecycle/
- Chrome service-worker events and storage: https://developer.chrome.com/docs/extensions/get-started/tutorial/service-worker-events
- MDN cross-browser background manifest support: https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/manifest.json/background
- MDN alarms: https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/API/alarms
- MDN storage: https://developer.mozilla.org/en-US/docs/Mozilla/Add-ons/WebExtensions/API/storage
