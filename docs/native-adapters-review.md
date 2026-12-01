# Native adapter review checkpoint

Status: implementation checkpoint, isolated on `review/native-adapters-checkpoint`.

## Decision recorded

Implement an optional telemetry-only native adapter path. Keep the existing terminal heuristic fallback and keep the full native agent/readiness interfaces disabled until a client proves an authenticated, scoped readiness contract. Do not edit or overwrite the existing numbered plans. This standalone record is the reviewable update for the decision.

## Evidence and support matrix

| Client | Installed evidence | Verified surface | Result |
| --- | --- | --- | --- |
| Codex | `/root/.local/bin/codex`, `codex-cli 0.172.0` | `codex --help` exposes `plugin`; official Codex plugin documentation describes `hooks/hooks.json` lifecycle command hooks. `codex app-server --help` exposes a protocol server, but it does not prove readiness for an unrelated existing TUI. | Hook adapter implemented for lifecycle/execution and settlement signals. Readiness remains `unknown`. Manual install/uninstall only. |
| PiG | `/usr/local/bin/pig`, `0.5.1+1.3.0.1402973a` | `pig --help` exposes extension commands; `pig docs show extensions` documents Python standalone extensions and lifecycle SDK events; local SDK exposes `get_session_id()` and `is_idle()`; `pig install <temp> --validate-only --json` accepted the adapter. | Adapter implemented for verified lifecycle events and explicit idle signal. It remains manual/opt-in and does not infer readiness from `agent_end`. |

The Codex plugin and hooks claims are documented at [Codex plugin hooks](https://developers.openai.com/plugins/build/plugins). The app-server distinction is documented in [Codex as a platform](https://developers.openai.com/blog/codex-as-a-platform). Pi extension lifecycle references were reviewed in [Pi extensions](https://github.com/badlogic/pi-mono/blob/main/packages/coding-agent/docs/extensions.md), but that is not treated as installed PiG support evidence.

## Protocol implemented

`lib/native-telemetry.js` provides a disposable mock/fixture server bridge. Pairing is explicit and project-scoped; registration issues the server's `instance_id`, `session_id`, `epoch`, and telemetry credential. Events carry a monotonic sequence and idempotency key. The server rejects scope mismatch, stale/replayed conflicting events, regressed sequences, expired heartbeats, and credentials outside the paired session. Replay reports a cursor and replay gap. Only bounded lifecycle fields are accepted: execution, settlement, readiness, draft, session state, and provenance. Prompt text, reasoning, credentials, tool arguments, and tool output are not part of the protocol.

The protocol is telemetry-only and has no role escalation or supervisor capability. It does not change `lib/agent-coordination.js`, the production server routes, the native interface capability flag, or any client configuration.

## Codex adapter semantics

`integrations/codex-native-telemetry/` is an explicit plugin package with lifecycle hooks for session start/end, prompt submission, tool boundaries, and stop. The adapter reports execution and settlement separately. A stop is a settled lifecycle signal, not proof that the Easy MCP TUI is ready to accept work. Draft and readiness remain unknown because hooks do not establish those facts for the existing TUI. Missing bridge configuration fails closed without sending data. Installation, credentials, pairing, and removal remain human-controlled.

## PiG adapter semantics

The installed PiG release exposes the required extension lifecycle and `is_idle()` host signal. `agent_end` is emitted as a run-end candidate with readiness measured separately; `agent_settled` is the only settled event. The adapter does not claim draft state and remains telemetry-only. If a future PiG revision removes the verified SDK surface, the safe behavior is the existing heuristic fallback.

## Verification boundary

Tests are offline and disposable. No live model, agent contact, pairing, credential, client config, or production telemetry endpoint is used. Full native enablement remains blocked by design pending a verified readiness contract; this is a capability gap, not a test failure.

The Codex CLI 0.172.0 exposes plugin add/list/remove and marketplace commands but no local `validate-only` command; invoking add would install and mutate client state, so it was not used. The package was instead checked with the repository-local, non-mutating command `node scripts/validate-native-adapters.js`, which validates the manifest, documented nested hook groups, command paths, and required adapter files. PiG’s documented `pig install <temporary-dir>/ext --validate-only --json` was run against a disposable copy of the real adapter and succeeded.

## Human opt-in setup

The production server exposes a loopback-only, telemetry-only endpoint. It is
off unless a human creates a pairing from the local admin control plane. The
repository wrapper `node scripts/native-telemetry-cli.js` performs the local
HTTP calls so users do not need to construct raw requests:

1. Run `node scripts/native-telemetry-cli.js pair --url http://127.0.0.1:PORT --admin-secret SECRET --family codex` (or `pig`) with the local-admin header and
   `{"client_family":"codex"}` or `{"client_family":"pig"}`.
2. Give the one-use pairing code to the local adapter, together with the exact
   active project path. Run `node scripts/native-telemetry-cli.js register --url http://127.0.0.1:PORT --pairing-code CODE --project PROJECT --family codex` and keep the returned credential only in the temporary client home or plugin data directory.
3. Configure the adapter's local URL and credential manually. No installer,
   persistent client configuration edit, restart, model call, or remote
   endpoint is performed by Easy MCP.
4. Revoke with `node scripts/native-telemetry-cli.js revoke --url http://127.0.0.1:PORT --admin-secret SECRET --token TOKEN`. Revocation immediately rejects heartbeat, replay, snapshot, and event requests.

The endpoint accepts only bounded, family-specific lifecycle event names and
the two verified source labels (`codex-hook` and `pig-extension`). Pairing is
project- and family-bound; credentials bind to one instance/session/epoch,
and reconnect clears prior-epoch events. The endpoint never accepts prompt
text, reasoning, tool arguments, tool output, or credentials as telemetry
fields. Native execution and settlement evidence may inform those dimensions
when fresh, but readiness, drafts, menus, and terminal continuity remain
unknown unless separately verified by the terminal observation path.

Codex install/uninstall is manual: place the reviewed plugin under a temporary
or explicitly chosen plugin directory, configure its loopback URL/token, and
remove that directory and the local token when revoking. PiG uses the same
manual pattern with a temporary extension source and its documented
`pig install ... --validate-only --json` check; do not run `pig install` into a
real client home as part of this integration.
