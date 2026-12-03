# Browser notification onboarding

This 0.1.3 extension is a manual review surface for one explicitly provisioned
completion feed and separately scoped worker assignments. It does not read page
content, use cookies, insert prompts, or press Send.

## Provision the server

1. Start Easy MCP for the project that owns the completion feed.
2. In the Easy MCP dashboard, copy the approved HTTPS observer origin and its
   bearer token. Use a loopback origin only for a local disposable test.
3. Confirm that the server/workspace/subscription identifiers identify the same
   feed. The browser polls `GET /browser/completions?after_cursor=N&limit=50`
   with the bearer token; the response must satisfy the browser feed v1 schema.
4. Open the extension Control Center and grant permission only for that exact
   origin. Enter the server, workspace, subscription, ChatGPT origin,
   conversation ID, and profile. These fields form an immutable binding.

## Scope and separation

- The popup shows only the active verified conversation and refuses stale tab,
  route, or binding revisions.
- Normal and incognito profiles, accounts, servers, workspaces, and
  conversations have separate binding identities. Never reuse a binding ID for
  a different target.
- The Control Center groups bindings by server/workspace and shows health,
  authorization failures, replay gaps, queue revisions, and actionable
  acknowledgement/revocation controls.
- A replay gap, network failure, or authorization failure is evidence for human
  review; it is not permission to replay or silently rebind work.

## Manual completion flow

The popup or Control Center can copy a queued message, edit an unclaimed item,
pause/cancel it, mark it handled, or archive reviewed work. All mutations use
the returned binding and queue revisions. A stale UI action is rejected and
must refresh before retrying.

## Local verification

Use the repository's synthetic HTTP fixture and VM extension harness:

```sh
node --test test/test-browser-delivery-next.js test/test-browser-extension.js test/test-browser-handler.js test/test-browser-dom.js
node integrations/browser/build.js
```

Do not load the extension into a personal browser profile for this mock-only
milestone. A future browser harness must use a disposable profile and a
synthetic localhost page.

Worker credentials are configured separately from observer credentials and are
bound to the exact server origin, server/workspace, worker, assignment target,
conversation, and revision. Older ambiguous worker records are quarantined;
they do not authorize actions. Use the visible exact-scope action in Control
Center to acknowledge or report a result, and use “Forget this worker scope”
when its credential is revoked. A stale revision, navigation, target change,
or revoked credential is rejected and remains visible for manual recovery.
