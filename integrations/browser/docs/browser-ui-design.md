# Browser onboarding UI design note

This checkpoint applies the Impeccable skill pinned at upstream commit
`d0a9235405a0e7878f6dc674679806d580fd5d8e` (version 4.12.1). The relevant
guidance was Operate-mode restraint, onboarding time-to-value, progressive
disclosure, layout/typesetting discipline, hardening of error and empty
states, and the accessibility audit rubric.

## Direction

The extension is a quiet developer utility, not a marketing surface. The
primary path is one guided decision: review a bounded connection JSON, verify
the exact ChatGPT tab, then explicitly connect. Raw identifiers and manual
fields live under Advanced. The UI uses shared neutral surface tokens, one
restrained accent, visible labels, inline status text, readable wrapping for
IDs, keyboard-focus rings, and light/dark system themes. No remote assets,
dependencies, gradients, or additional permissions were added.

## Review evidence

- Onboarding: import is optional, dismissible, bounded, and gives a clear
  next action; the manual fallback remains available.
- Safety: source tab identity is verified by the background at import review
  and revalidated again at Connect; the JSON token is never put in a URL,
  logs, or `storage.local`, and is cleared from the page after success or
  dismissal.
- States: empty, loading, success, stale target, denied permission, malformed
  import, oversize import, transport failure, disconnected worker, replay gap,
  and unbound conversation have explicit text feedback.
- Accessibility/responsiveness: semantic headings and labels, keyboard
  focus, status live regions, no color-only state, wrapping long IDs, narrow
  popup layout, wide Control Center layout, 200% zoom-safe sizing, and
  `prefers-reduced-motion` handling are covered by the shared CSS and DOM
  tests.

The actual browser screenshot pass is environment-limited: the available
headless Chromium could not expose a usable extension page ID. Packaged HTML,
CSS, VM behavior, synthetic fixtures, and both browser manifests are tested;
real browser rendering remains an independent acceptance step.
