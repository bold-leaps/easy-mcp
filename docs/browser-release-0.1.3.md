# Easy MCP browser release 0.1.3

Status: locally verified release candidate. No store signing or live account
smoke test is claimed.

## Provenance and artifacts

- Immutable browser source/build/dist pin: `00ce231fee71011b09219f0cafaf2cfd8c444844`
- Chrome archive: `release/browser-manual-v1.3/easy-mcp-browser-chrome-manual-v1.3.zip`
- Firefox archive: `release/browser-manual-v1.3/easy-mcp-browser-firefox-manual-v1.3.zip`
- Chrome SHA-256: `86578b22943b4bead0fc3ab9b91b49b556ec15c3c8ad15bfa244b29536446b6f`
- Firefox SHA-256: `c409a02ee6f1b00e890c118a6ecc098c16a4733f6b73d62271c8f02c77abaf77`
- Release notes and checksums: `release/browser-manual-v1.3/`

The archives contain exactly nine regular files, use deterministic stored ZIP
entries, have valid CRCs, and were independently checked for duplicate or
unsafe paths, wrong browser identity/version, credentials, private-key
markers, and local filesystem paths. A second clean packaging run produced
the same SHA-256 values.

## Supported scope

The extension supports scoped completion notifications, manual copy/review,
and explicit worker assignment acknowledgement/result reporting. Worker
credentials and assignments are keyed by origin, server, workspace, worker,
target binding, conversation, and assignment. Legacy worker credentials are
quarantined and cannot authorize actions. Polling is revision-monotonic;
stale target, attempt, revision, revoked, forgotten, or replacement actions
fail closed.

Observer and worker server routes remain separately gated. Loopback HTTP is
for disposable local tests; deployed use requires an approved HTTPS origin.

Automatic browser Send, page/transcript scraping, hidden/private APIs, native
client controls, live ChatGPT account actions, and store signing are excluded.
The current production background intentionally rejects `prepare_draft`; the
manual Copy workflow is the supported fallback.

## Installation and rollback

Chrome: extract the Chrome ZIP, open `chrome://extensions`, enable Developer
mode, and select Load unpacked. Firefox: open
`about:debugging#/runtime/this-firefox`, choose Load Temporary Add-on, and
select `manifest.json`; persistent Firefox installation requires a separately
signed add-on.

Configure a distinct observer or worker credential for each exact server,
workspace, conversation/profile, binding, and worker scope. To roll back,
revoke the 0.1.3 credentials and load the previously reviewed 0.1.2 package;
do not reuse a binding or credential across scopes.

## Validation

- Focused browser/server/background/packaging tests: 83 passed, 0 failed.
- Full bounded sequential suite: 394 passed, 2 intentional skips, 0 failed.
- Browser distributions rebuilt with `node integrations/browser/build.js`.
- No credentials, permissions, installations, live account actions, or
  automatic Send operation were performed.
