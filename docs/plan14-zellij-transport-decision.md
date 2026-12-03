# Plan14: Zellij terminal transport decision

Status: implemented against the installed upstream Zellij `0.44.1` binary.

## Decision

Easy MCP keeps terminal transport as the supported baseline and treats native
Zellij capabilities as independently discoverable facts. The controller does
not infer capabilities from a version number: it probes the selected binary,
records its real path and SHA-256, and checks each relevant CLI help surface.
The probe reports targeted paste, targeted byte writes for Enter, JSON pane
inventory, JSON render subscriptions, and lifecycle-event support separately.

The installed upstream binary supports targeted paste/write, JSON pane
inventory, and JSON render subscriptions. It does not expose a lifecycle
`events` command, so lifecycle state remains explicitly unavailable and the
controller uses its existing read-only inventory and screen-capture fallback.
No upstream source, plugin, extension, or binary was modified.

## Observation interface

`lib/zellij-capabilities.js` is the shared boundary for Ken's native telemetry
work and the terminal fallback:

- `probe(binary, { env, execSync, session })` returns capability evidence and
  diagnostics without granting authority or sending input.
- `ZellijStreamObserver` consumes bounded JSON subscription lines and emits
  observations tagged with a monotonically increasing transport epoch. A
  disconnect never reuses observations from an older epoch; reconnect is
  bounded and cancellable.
- `parseSubscribeLine` rejects oversized, malformed, and non-object payloads.

Native telemetry can later populate individual dimensions (availability,
execution, readiness, composer, menu, background work, task lifecycle,
freshness) without changing delivery policy. Until then, terminal observation
is a supported fallback and unknown dimensions remain unknown.

## Delivery policy

The existing controller remains the authority for authorization, target
identity, once-only delivery, fresh composer proof, and durable phase evidence.
Capability discovery is diagnostic evidence; it does not turn a CLI exit into
proof that a remote agent consumed a prompt. Paste and Enter remain separate
effects, each guarded by fresh target/composer checks. Ambiguous effects remain
unknown and are not automatically replayed.

## Acceptance evidence

`test/test-plan14-zellij-integration.js` creates a private socket directory and
named disposable upstream session, locates a real receiver pane through JSON
pane inventory, subscribes to its real render stream, sends Unicode/wrapped
text through targeted paste plus targeted Enter, verifies the receiver's
recorded bytes, then tears down the named session. It also starts a fresh
subscription after disconnect. The receiver never evaluates the payload.

The test is opt-in with `PLAN14_RUN_REAL_ZELLIJ=1`; normal unit tests remain
safe for environments without Zellij. The real binary path and version used
for this review are captured by the transport diagnostics returned in the
controller snapshot.

