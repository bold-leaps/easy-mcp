# PiG capability review — 2026-12-02

This is a read-only review of the installed PiG `0.5.1+1.3.0.1402973a` and
the authorized local PiG source checkout at `/root/repos/ai/PiG-upstream-review`.
No client configuration, extension installation, pairing, credentials, or
model request was performed.

## Verified surfaces

- `pig --help` exposes session selection and persistence flags (`--continue`,
  `--resume`, `--session`, `--session-id`, `--fork`, `--session-dir`, and
  `--no-session`). It does not expose a machine-readable external goal,
  compaction, or new-session action.
- The reviewed PiG documentation describes interactive `/compact` and `/new`
  commands. These are terminal composer commands, not an authenticated
  server API. Easy MCP therefore must not claim them as native control
  operations or synthesize keystrokes as a native integration.
- The reviewed extension documentation defines `session_before_compact`,
  `session_compact`, and `session_compact_failed`, plus
  `session_before_switch`/`session_shutdown` and `agent_settled`. These are
  useful telemetry hooks when a human explicitly installs the reviewed
  extension, but they do not provide a server-side command transport.
- The installed adapter is verified for lifecycle telemetry and the host
  `is_idle()` fact. It does not expose draft state, goal operations, or a
  native external compaction/new-session transport.

## Easy MCP decision

Keep PiG execution and settlement telemetry opt-in and separately scoped.
Advertise compaction/session events only as telemetry evidence. Keep direct
compaction, new-session, and goal actions unsupported and explicitly gated
until a future client release or extension provides an authenticated,
session-bound command API with an acknowledgement and cancellation contract.
The terminal fallback may report that a human can use `/compact` or `/new`,
but it must not submit those commands automatically.
