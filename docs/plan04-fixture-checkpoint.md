# Plan 04 fixture checkpoint

This checkpoint defines fixture-only decisions for two deferred reliability
paths. It is not wired into the server, TUI, Zellij controller, or any live
delivery gate. Native interfaces, background-process control, and automatic
model-menu actions remain disabled.

Background-terminal diagnosis is advisory only. A fresh verified target,
foreground readiness, background generation, and explicit supervisor
authorization are required to prepare the fixed diagnostic message. Replies
must be tied to the same target and generation plus a fresh foreground check.
No plan contains a shell command, stop operation, kill operation, or arbitrary
terminal input.

Codex model-menu fixtures recognize only a complete active menu with exactly
three numbered options, one highlight, and the footer. The default policy is
option 2 (keep current model). Disabled/manual policy, stale occurrences,
partial menus, quoted history, ambiguous highlights, and unauthorized delivery
remain blocked. The result is a verified-action plan only; it does not write
keys or operate a pane.

`test/test-plan04-diagnostics.js` is the acceptance fixture set for this
checkpoint. A future live implementation must add independent target identity,
fresh capture, authorization, lock, revocation, and uncertain-delivery tests
before enabling any gate.
