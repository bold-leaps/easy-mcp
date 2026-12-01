# Plan 04 fixture checkpoint

This checkpoint defines the bounded reliability decisions for two Plan 04
paths. The background-terminal diagnostic remains fixture-only pending a
separate review of its live delivery/reconciliation safeguards. Native
interfaces, background-process control, and automatic model-menu actions
remain disabled.

Background-terminal diagnosis is advisory only. A fresh verified target,
foreground readiness, background generation, and explicit supervisor
authorization are required to prepare the fixed diagnostic message. Replies
must be tied to the same target and generation plus a fresh foreground check.
The fixture contains no shell command, stop operation, kill operation, or
arbitrary terminal input. A future live diagnostic must bind delivery and
reply evidence to the same verified target/background generation and require a
separate explicit disposition before any future assignment; a reply alone must
never accept work.

Codex model-menu fixtures recognize only a complete active menu with exactly
three numbered options, one highlight, and the footer. The default policy is
option 2 (keep current model). Disabled/manual policy, stale occurrences,
partial menus, quoted history, ambiguous highlights, and unauthorized delivery
remain blocked. The result is a verified-action plan only; it does not write
keys or operate a pane.

`test/test-plan04-diagnostics.js` is the pure acceptance fixture set for the
policy. The model-menu and background-diagnostic paths remain fixture-only and
require separate reviewed implementations before any live gate is enabled.
