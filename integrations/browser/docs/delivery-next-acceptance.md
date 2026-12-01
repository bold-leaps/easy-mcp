# Next-generation browser delivery acceptance

This document describes the deliberately non-production delivery model in
`src/core.js` and the test-only `test/mock-delivery-harness.js` scheduler
adapter. The core is the one authoritative durable queue; the adapter does not
maintain a second queue and is excluded from browser packages. It does not
insert text into a real ChatGPT page and it cannot click Send or press Enter.

## Release gates

- The existing manual notification/queue flow remains the production fallback.
- The mock scheduler exists only under `test/`; the build excludes it, neither
  manifest references it, and production background rejects mock-delivery
  message types without inspecting their arguments or contacting a tab.
- `consent.autoSubmit` is forced to `false` on every bind, including attempts
  to enable it through a later binding update.
- `MockComposer.send()` always throws. There is no real composer adapter in
  this branch and no code path that submits a prompt to ChatGPT.
- A delivery lease is scoped to one immutable profile, server, workspace,
  conversation, tab, origin, and document identity. Only one lease may be
  active per conversation.
- Queue edits are compare-and-swap operations on a revision. A lease freezes
  the IDs, revisions, and exact text it will inspect; later edits cannot be
  silently delivered.
- Restarting with an active lease marks the attempt `uncertain`; it is never
  automatically replayed. A human must review and retry it explicitly.
- Global, emergency, conversation, binding, and item pause controls are
  fail-closed. Terminal records cannot be resumed or rewritten.
- The mock composer requires a stable, affirmative idle state and an empty
  draft. Busy generation, attachments, modal/voice state, navigation, and
  human text are refusal conditions.

## Reproducible checks

From the browser-delivery worktree:

```sh
node --test test/test-browser-delivery-next.js
node --test test/test-browser-extension.js test/test-browser-handler.js test/test-browser-dom.js
node integrations/browser/build.js
```

The build copies the module into both Chrome and Firefox distributions. A
browser binary or user profile is not required for these checks. If a browser
harness is added later, it must use only a disposable profile and a synthetic
localhost page.

## Manual review checklist before any draft/submit implementation

1. Verify account/incognito partitioning and server/workspace isolation with
   identical task IDs and text.
2. Verify active-tab ownership, route/document identity, navigation, reload,
   permission revocation, worker suspension, and stale popup revisions.
3. Verify HTTP fixture → polling → durable persistence → scheduler → mock UI
   → restart recovery without a real network submission.
4. Add an explicit per-conversation human consent record and response-cycle
   gate; consent must never be inferred from a prior conversation or profile.
5. Add an independently reviewed draft-only adapter before considering any
   insertion. Require exact post-write verification and never erase user text.
6. Only after a separate supervisor review may an auto-submit adapter be
   designed. It must remain disabled by default and have a visible emergency
   stop, audit trail, and bounded retry policy.

## Troubleshooting and rollback

If the next-generation tests fail, do not enable a composer integration. Use
the manual release branch and its popup/control center. An `uncertain` item is
an ambiguity marker, not permission to retry; inspect it and create a fresh
human-approved queue item. Rebuild both browser distributions after source
changes and inspect the generated manifests before loading a disposable test
profile.
