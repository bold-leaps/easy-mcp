# Local supervisor runtime

`easy-mcp-supervisor` is a default-off, operator-controlled runtime around the
existing scoped supervisor adapter. It persists the versioned plan, lease,
assignment ledger, result/review records, event cursor, and a bounded runtime
control record under the configured Easy MCP storage root. It never treats a
terminal prompt or a transport acknowledgement as task completion.

## Disposable setup

```sh
export EASY_MCP_AGENT_STORAGE_DIR=/tmp/easy-mcp-supervisor-storage
mkdir -p /tmp/easy-mcp-supervisor-project
node supervisor.js init \
  --project /tmp/easy-mcp-supervisor-project \
  --installation-id disposable-install \
  --scope disposable-runtime \
  --manifest docs/plans/acceptance-backlog-v1.json
```

Read-only inspection is available without enabling dispatch:

```sh
node supervisor.js status --project /tmp/easy-mcp-supervisor-project \
  --installation-id disposable-install --scope disposable-runtime \
  --agents tab:0/pane:1
node supervisor.js reconstruct --project /tmp/easy-mcp-supervisor-project \
  --installation-id disposable-install --scope disposable-runtime
```

Dispatch is an explicit human action. The agent list must be the exact set
approved for this workspace:

```sh
export EASY_MCP_ENABLE_SUPERVISOR_DISPATCH=1
export EASY_MCP_ENABLE_AGENT_TASK_REPORTING=1
node supervisor.js start --dispatch --interval-ms 5000 \
  --project /tmp/easy-mcp-supervisor-project \
  --installation-id disposable-install --scope disposable-runtime \
  --agents tab:0/pane:1,tab:1/pane:3
```

Use `once --dispatch` for one bounded cycle and `stop` to persist an operator
stop. The server does not start this runtime unless
`EASY_MCP_ENABLE_SUPERVISOR_RUNTIME=1`; dispatch additionally requires the
existing pilot and task-reporting grants. `--dispatch` requests a cycle; it
does not grant either capability or mutate effective policy.

The installed Zellij 0.44.x CLI does not provide the newer event-stream
surface, so this runtime uses complete pane snapshots plus the existing safe
paste/Enter transaction. On versions that omit `pane_pid`, the adapter may
bootstrap a process lifetime only when the complete reported command and cwd
map to exactly one live process. Duplicate command/cwd workers remain
unsupported and unavailable; the adapter never chooses the first match and
never uses mutable title, model, or cwd as the durable identity. Once found,
authorization binds to PID/start-time plus session/pane identity.

A replacement may take over a runtime only when the recorded owner PID and
start-time are absent or dead. A distinct explicit `stop` advances the control
revision and fences an in-flight owner; it does not claim that owner’s lease.

Safe Git is a separate effective grant. The runnable acceptance enables it only
inside a disposable repository with `git_commit_preview` followed by
`git_commit`; normal installations keep the capability hidden unless the
transaction recovery proof and human Git permission are both present. The
workflow never pushes or executes arbitrary shell commands.

The disposable process-level acceptance test is opt-in because it creates and
kills a private Zellij session:

```sh
EASY_MCP_RUN_ZELLIJ_ACCEPTANCE=1 node --test test/test-supervisor-runtime-zellij.js
```

It uses only temporary workers, storage, and project files. It does not attach
to or modify an existing user session.
