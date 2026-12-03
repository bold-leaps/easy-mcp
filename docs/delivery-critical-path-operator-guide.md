# Delivery critical-path operator guide

This release candidate is local-only and default-off. It uses the installed
unmodified Zellij CLI and never treats a paste or Enter acknowledgement as
agent completion.

## Start

Initialize a disposable or explicitly approved project scope:

```sh
node supervisor.js init --project /path/to/project \
  --installation-id local-install --scope local-supervisor \
  --manifest docs/plans/acceptance-backlog-v1.json
```

Enable only the already-authorized dispatch gates, then start with the exact
approved pane IDs:

```sh
export EASY_MCP_ENABLE_SUPERVISOR_DISPATCH=1
export EASY_MCP_ENABLE_AGENT_TASK_REPORTING=1
node supervisor.js start --dispatch --interval-ms 5000 \
  --project /path/to/project --installation-id local-install \
  --scope local-supervisor --agents tab:0/pane:4,tab:1/pane:5
```

Use `status` or `reconstruct` for read-only inspection. The installed Zellij
binding is accepted only when each pane has a matching `ZELLIJ_PANE_ID` and
session identity in its process environment; ambiguous existing panes remain
unavailable.

## Stop and recovery

From a separate process, fence the active runtime:

```sh
node supervisor.js stop --project /path/to/project \
  --installation-id local-install --scope local-supervisor
```

The stop advances the durable control revision and prevents a late owner from
publishing a cycle. A new owner may take over only when the recorded PID and
start-time lifetime are proven dead. Uncertain owner liveness remains observe-
only. Ambiguous terminal effects are never replayed automatically.

## Rollback

Stop the runtime, preserve the durable storage for review, and revert the
release-candidate merge in a separate reviewed local change. Do not delete
delivery/task evidence or resend unresolved instructions. The previous
controller remains the safe fallback for ordinary read-only observation.

## Release blockers and exclusions

- Installed Zellij `0.44.1` has no lifecycle-events command. The release uses
  complete snapshots and the safe paste/Enter transaction; newer event APIs are
  not required.
- Arbitrary pre-existing panes without pane-scoped process evidence are not
  accepted for dispatch. Use disposable or explicitly enrolled workers.
- Native extensions/plugins and live activation are outside this release
  candidate.
- A retained unresolved instruction eventually receives an explicit durable
  expiry tombstone before its file is reclaimed; it is never blindly resent.
- The sequential suite's headless TUI lane is currently unavailable in the
  installed environment because `@xterm/headless` is not present
  (`MODULE_NOT_FOUND` from `test/test-tui-headless.js`). No installation or
  live configuration change was performed; the remaining TUI/browser lanes
  pass, and this dependency must be supplied before claiming headless-TUI
  coverage.

## Acceptance commands

The focused integrated lanes are:

```sh
node --test --test-concurrency=1 test/test-zellij.js \
  test/test-zellij-process-association.js \
  test/test-supervisor-task-registry.js \
  test/test-supervisor-runtime-control.js \
  test/test-supervisor-runtime-production.js \
  test/test-supervisor-reconciliation.js \
  test/test-supervisor-server-adapter.js test/test-git-commit.js
EASY_MCP_RUN_ZELLIJ_ACCEPTANCE=1 node --test --test-concurrency=1 \
  test/test-supervisor-runtime-zellij.js
```

The second command uses a private disposable Zellij session, two real PTY
workers, artifact-before-result publication, independent review, dependent
continuation, process death/replacement, no-replay, and a separate operator
stop. It does not modify the user's existing session.

## Finite criterion matrix

| Criterion | Evidence/status | Supported scope or blocker |
| --- | --- | --- |
| Start, recurring cycles, once, stop, dead-owner takeover | `test/test-supervisor-runtime-control.js`, production and installed-Zellij acceptance | Supported with durable control revision and PID/start-time fencing |
| Stop/revocation during pending paste/Enter | runtime fence is passed through reconciliation to the delivery authorization callback and checked before terminal effects | Supported; late effects are refused and the cycle is not published over the stop fence |
| Authenticated worker own-task reporting | `test/test-agent-coordination.js`, task-authority and MCP role tests | Agent credentials report only their bound task/project/instance; supervisor verification remains separate |
| Safe Git preview/commit and recovery | `test/test-git-commit.js`, disposable wire path in installed-Zellij acceptance | Supported only after exact approved-byte and transaction-recovery checks |
| Installed Zellij 0.44 pane binding | installed-Zellij acceptance and pane-scoped process-environment tests | Supported for explicitly enrolled panes; arbitrary ambiguous existing panes remain unavailable |
| Headless TUI | `scripts/run-bounded-tests.js` and `test/test-tui-headless.js` pass with `@xterm/headless` | Supported for deterministic headless acceptance; no live terminal claim |
| Live activation, client installation, push, restart, permission changes | intentionally not performed | Requires separate human approval and is outside this candidate |

