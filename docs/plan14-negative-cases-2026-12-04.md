# Plan 14 deliberate negative cases — 2026-12-04

Executed against source `b812ee4bd8c463352feccb7483bb65ead55b3ac5` with the
unmodified `/usr/local/bin/zellij` (`zellij 0.44.1`) in a private disposable
session. The session and temporary root were removed after the evidence was
captured; no live session was touched.

- `invalid_target`: passed. `tab:999/pane:999` was refused before any terminal
  effect (`Agent is not enabled`), with no receipt effect.
- `human_draft`: passed. A human-owned draft was deliberately pasted into the
  inert worker pane; coordinator delivery was refused with the exact draft
  protection error. Independent receiver evidence was `pasted=1,
  entered=0, read=0` for the coordinator request, so no unexpected Enter or
  instruction read occurred.

These are independent deliberate cases, not accidental refusal counts. The
remaining Plan 14 negative scenarios (menu, busy/background, replacement or
revocation, slow/partial redraw, and disconnect/crash) remain absent from the
negative-case evidence set and therefore keep the strict release gate closed.

