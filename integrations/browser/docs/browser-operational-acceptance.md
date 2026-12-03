# Browser extension operational acceptance (mock/manual milestone)

This checklist is for the 0.1.3 human-installed extension. It validates the
manual-copy and explicitly scoped worker-review workflow only. Do not enter live credentials in a test profile,
submit a real ChatGPT prompt, enable content scripts, or press Send through the
extension.

## Provision one explicit task feed

1. Start Easy MCP for the project that owns the completion feed and note the
   server's HTTPS observer origin, server ID, workspace ID, and subscription
   ID. The subscription must be scoped to the intended task/event feed; do not
   reuse an MCP master token.
2. Obtain the exact task-ID subscription/enrollment expected by the feed
   server. Confirm the feed responds to `GET
   /browser/completions?after_cursor=0&limit=50` with the browser feed v1
   schema and a bearer token held only by the extension background store.
3. Open Control Center and grant only the observer origin permission. Enter a
   new binding ID, server/workspace/subscription IDs, ChatGPT origin,
   conversation ID, and profile. Treat the binding revision as part of the
   destination; changing account, incognito profile, server, workspace, or
   conversation requires a new binding ID.

## First-run manual workflow

- Open the exact active ChatGPT conversation and reopen the extension popup.
  The popup must show only that conversation, binding IDs, and current health.
- Trigger a synthetic completion on the local fixture. Confirm a notification
  appears and the queue item contains the fixed validated result text.
- Use Copy and verify the clipboard text manually. If clipboard access is
  unavailable, the UI must say that nothing was copied. If the tab,
  conversation, binding, or queue revision changes, copy is blocked.
- Use Save on an edited queued item, then Mark handled. Confirm the item is no
  longer actionable. Archive the reviewed item and confirm it leaves the queue.
- In Control Center, verify server/workspace grouping, binding health, replay
  gap warnings, actionable acknowledgement, and revoke controls. A revoke
  must stop polling and prevent new work for that binding.

## Restart and recovery

1. Close and reopen the extension background context or reload a disposable
   test profile.
2. Confirm ordinary queued records persist. Any claimed/prepared attempt must
   become `uncertain`, retain evidence, and never silently replay.
3. Refresh the popup/Control Center before taking a consequential action; stale
   UI revisions must be rejected transactionally.

## Windows temporary loading

Chrome: open `chrome://extensions`, enable Developer mode, choose **Load
unpacked**, and select the built `integrations/browser/dist/chrome` directory.
After source changes, use **Reload** and reopen the popup.

Firefox: open `about:debugging#/runtime/this-firefox`, choose **Load Temporary
Add-on**, and select `integrations/browser/dist/firefox/manifest.json`. The
temporary add-on is removed when Firefox closes; load it again after rebuilding.

Use a disposable Windows browser profile or a separate test account for this
milestone. Do not install into a user's normal profile and do not provide live
observer credentials while validating the package.

The worker panel displays server, workspace, worker, assignment target and
revision before each acknowledgement/result action. Actions carry the exact
composite scope and are rejected if another server reuses the same worker or
assignment IDs. “Forget this worker scope” removes its background credential
and marks retained assignments unavailable; it does not silently rebind them.

Compatibility: enable the server's browser completion feed for observer mode;
enable the browser worker bridge separately for worker mode. Loopback HTTP is
supported only for disposable local tests, while deployed use requires the
approved HTTPS observer origin. Automatic browser Send, page scraping and
native client controls are not part of this release.

## Reproducible local checks

```sh
node integrations/browser/build.js
node --test test/test-browser-ui.js test/test-browser-extension.js test/test-browser-handler.js test/test-browser-delivery-next.js test/test-browser-dom.js
```

The repository currently has no installed browser automation harness. The
acceptance evidence therefore uses deterministic DOM/VM tests and a synthetic
localhost HTTP fixture; it is not live ChatGPT acceptance.
