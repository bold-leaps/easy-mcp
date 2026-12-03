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
export EASY_MCP_AGENT_STORAGE_DIR=/tmp/easy-mcp-disposable-state
node supervisor.js start --dispatch --interval-ms 5000 \
  --project /path/to/project --installation-id local-install \
  --scope local-supervisor --agents tab:0/pane:4,tab:1/pane:5
```

Use `status` or `reconstruct` for read-only inspection. The installed Zellij
binding is accepted only when each pane has a matching `ZELLIJ_PANE_ID` and
session identity in its process environment; ambiguous existing panes remain
unavailable.

For a normal MCP server process, task-role reporting is an explicit startup
capability, separate from native client control:

```sh
EASY_MCP_ENABLE_AGENT_TASK_REPORTING=1 \
EASY_MCP_AGENT_STORAGE_DIR=/tmp/easy-mcp-disposable-state \
node server.js --no-tunnel --project /path/to/project --port 9494
```

The local-admin dashboard provisions an observer or explicitly enrolled agent
through `POST /api/agent-task-pairing`; the returned one-use code is exchanged
at `POST /agent/register`. The resulting credential is used only as the MCP
Bearer credential for its role. Native `/api/agent-pairing`, native telemetry,
and native goal/control commands remain unavailable in this release.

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
- The headless TUI lane is validated with the existing shared dependency; when
  a worktree does not contain dependencies, use `NODE_PATH` pointing at the
  already-installed workspace `node_modules`. No installation is implied.
- Git preview and read-only status are supported. Git mutation remains hidden
  because an external writer can begin after the final recovery observation;
  the exact supported boundary and reproducible recovery evidence are recorded
  in `docs/k7-transport-boundary-review-2026-12-03.md` and the Git tests.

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

## Strict terminal-delivery evidence

The production controller has two explicitly named benchmark profiles. The
historical comparison profile (`baseline-unknown-readiness`) retains the
separately authorized unknown-readiness fallback. Release evidence must use
`strict`, which supplies no such override:

```sh
NODE_PATH=/root/repos/ai/review-liv-delivery-inventory/node_modules \
PLAN14_RUN_PRODUCTION_VOLUME=1 PLAN14_PROFILE=strict \
PLAN14_VOLUME_COUNT=1000 PLAN14_VOLUME_WORKERS=1 \
PLAN14_RESULT_FILE=/tmp/plan14-strict.json \
node scripts/plan14-production-volume.js
```

The disposable receiver reports current Codex-shaped idle composer evidence,
bracketed-paste receipt, an independently counted Enter, UTF-8-safe chunk
decoding, exact instruction-content SHA-256, and verified pane identity. The
aggregate records paste-to-Enter p50/p95/p99/max, application duration,
bounded process CPU/RSS and safety-negative counters. A profile passes only
when submitted, read, entered, enter_count, and exact receipts all match the
healthy eligible count. Seven-pane startup is bounded by the installed
Zellij capability; a timeout is reported as blocked with the achieved count,
never as a pass. Never add `allow_unknown_readiness` to the strict command.

Browser source distributions were rebuilt with `node integrations/browser/build.js`.
The manual ZIP packager intentionally refused the current tree because its
hard-coded approved source SHA is `ea6dac84b493d5bce6118afa0edd4a2e6bb8cdbf`
while the checked-in browser distribution has since advanced; this is a
release-approval boundary, not a reason to bypass the allowlist. No ZIP release
artifact is claimed from this candidate.

## Finite criterion matrix

| Criterion | Evidence/status | Supported scope or blocker |
| --- | --- | --- |
| Start, recurring cycles, once, stop, dead-owner takeover | `test/test-supervisor-runtime-control.js`, production and installed-Zellij acceptance | Supported with durable control revision and PID/start-time fencing |
| Stop/revocation during pending paste/Enter | runtime fence is passed through reconciliation to the delivery authorization callback and checked before terminal effects | Supported; late effects are refused and the cycle is not published over the stop fence |
| Authenticated worker own-task reporting | `test/test-server-task-reporting.js`, `test/test-agent-coordination.js`, task-authority and MCP role tests | Explicit `EASY_MCP_ENABLE_AGENT_TASK_REPORTING=1` startup gate; credentials report only their bound task/project/instance; supervisor verification remains separate |
| Safe Git preview/status and recovery | `test/test-git-commit.js`, `test/test-server.js` capability refusal | Preview/status are supported; commit mutation remains unavailable because post-observation external-writer serialization is not provable |
| Installed Zellij 0.44 pane binding | installed-Zellij acceptance and pane-scoped process-environment tests | Supported for explicitly enrolled panes; arbitrary ambiguous existing panes remain unavailable |
| Headless TUI | `scripts/run-bounded-tests.js` and `test/test-tui-headless.js` pass with `@xterm/headless` | Supported for deterministic headless acceptance; no live terminal claim |
| Live activation, client installation, push, restart, permission changes | intentionally not performed | Requires separate human approval and is outside this candidate |

