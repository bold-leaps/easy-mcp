# Plan01 compact and handover feasibility

This is a read-only capability assessment. It does not authorize a live command,
session reset, retry, or configuration change.

## Installed evidence

- `pi` is not installed on this host.
- `pig --version` reports `0.5.1+1.3.0.1402973a`.
- `pig --help` exposes `--continue`, `--resume`, `--session`, `--session-id`,
  `--fork`, `--session-dir`, `--no-session`, `--name`, and `--export`.
- The help output exposes no verified `/compact`, `/new`, compact subcommand, or
  machine-readable compaction-success event.
- `--session-id <id>` can create the project session if missing; `--fork` creates
  a new session from a selected session. These are session-selection semantics,
  not proof that a handover or bootstrap completed.

## Local source evidence

The installed package contains `extensions/claude-clone-compaction/index.ts`.
It registers a Pi `session_before_compact` handler and returns a structured
`compaction` result containing a summary, `firstKeptEntryId`, and
`tokensBefore`. The extension is source evidence for a possible in-process Pi
hook, not proof that the installed PiG binary loads that extension or exposes a
safe external compact command. Its implementation also launches a summarizing
subagent, so it is not itself a bounded literal `/compact` transport.

## Next milestone prerequisites

A dedicated action is not currently authorized or implementable against the
verified PiG surface. Before enabling one, an adapter must prove all of the
following read-only or fixture-first:

1. The exact client/version and immutable session/process identity are bound to
   the currently enabled pane and project. A mutable Zellij title, cwd, or pane
   fingerprint is insufficient.
2. The editor is empty immediately before the action; there is no draft,
   active work/progress/spinner, menu, background work, or compaction already in
   progress.
3. The native command/API is explicitly supported by that client/version and
   can be serialized with ordinary task sends.
4. Success is verified by a native event/result or adapter-owned acknowledgement,
   followed by a fresh readiness observation and unchanged identity. Zellij
   accepting paste/Enter is not success.
5. Timeout, partial delivery, wrong session, replacement, or ambiguous result
   becomes `unknown` with no automatic retry.

## Practical blocker and proposed next step

The current PiG installation supplies session resume/fork flags but no verified
compact/new action contract. The next safe milestone is therefore a separately
reviewed adapter capability probe and fixture-only compact-success state machine.
It may expose a manual command suggestion only after the native command and
success event are independently proven. Until then, Easy MCP remains
suggest-only, reports ephemeral observations, preserves the existing task/session
identity as unknown when unproven, and does not compact, retry, fork, or start a
new session.
