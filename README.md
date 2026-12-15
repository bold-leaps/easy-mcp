# Easy MCP

**Your web AI, working on your files. Nothing else.**

Connect a local project folder to Claude Web, ChatGPT or Gemini over the Model Context Protocol. One command and you're in — one web dashboard, lightweight and fast.

▶️ **Watch the demos:**
- [Free Claude & ChatGPT vs Gemini Pro — who controls my PC?](https://www.youtube.com/watch?v=P-xTnxFNU80)
- [I Built a Mini Amazon with Only Gemini Web (Full Stack)](https://youtu.be/9vPKYf_BFlo)

- **Official custom MCP only.** Easy MCP uses the built-in custom MCP connector of your AI client — the standard, first-party way to connect tools. No wrapper, no proxy, no browser automation, no cookies, no login scraping. Nothing here violates any terms of service.
- **One link, no login.** Paste the link into your AI account and you are done. Easy MCP never asks for your credentials and cannot take anything from your account.
- **Everything runs on your machine.** The server is local; the tunnel only carries MCP calls. Nobody can touch your files unless you hand them the link — the link is the key.
- **Nothing executes without your grant.** Folder jail on, shell off by default. Models reason and search on their own cloud VMs; Easy MCP just syncs files. Shell exists for one thing: running your tests when you say so.

If you want shell access available around the clock, run Easy MCP inside a VM, WSL distro or VPS dedicated to it — that is the environment it is happiest in.

## Tunnel modes

Easy MCP publishes your local server through a tunnel. Two modes, switchable
any time from the dashboard toggle:

- **Cloudflare (default)** — a free quick tunnel, no account needed. The URL
  changes on every run, so you re-paste the MCP link after each restart. Note:
  some AI providers' servers get blocked by Cloudflare's bot protection.
- **Tailscale Funnel (persistent link)** — a stable
  `https://<machine>.<tailnet>.ts.net` address that never changes: paste the
  MCP link once and forget it. Requires [Tailscale](https://tailscale.com/download)
  installed and signed in (free plan works).

Your choice is remembered in `~/.easy-mcp/config.json`. Your access token is
generated once and stored in `~/.easy-mcp/token`, so with Funnel the MCP link
stays identical across restarts. Run with `--rotate-token` to mint a new one.

## Quickstart

One command — paste into cmd, PowerShell, or terminal (needs Node.js 18+):

```
npx -y https://codeload.github.com/mrkaylabs/easy-mcp/tar.gz/refs/heads/main
```

That runs Easy MCP on the current folder and opens the dashboard in your
browser. To use another folder: `npx -y https://codeload.github.com/mrkaylabs/easy-mcp/tar.gz/refs/heads/main /path/to/your/project`

Or clone it:

```
git clone https://github.com/mrkaylabs/easy-mcp.git
cd easy-mcp
node easy-mcp.js /path/to/your/project
```

On Windows you can also double-click `easy-mcp.bat`.

### Updating

`npx` caches the downloaded copy, so an installed Easy MCP never updates itself. The launcher checks GitHub on startup and prints a notice when a newer build exists. To update, delete the npx cache folder, then run the same command again:

- Windows: `%LocalAppData%\npm-cache\_npx`
- macOS / Linux: `~/.npm/_npx`

If you cloned the repo instead, `git pull`.

What happens:

1. A local MCP server starts on `127.0.0.1:9494`.
2. The selected tunnel publishes it at a public HTTPS address.
3. Your browser opens the dashboard.

## Dashboard

The dashboard is the control panel:

- **MCP link** — the public link to paste into your web AI client's MCP / custom tool settings, with a Copy button.
- **Project folder** — switch the folder the AI can access, with recent folders one click away.
- **Security toggles** — Read-Only mode, Shell on/off (off by default), folder jail. Unknown-readiness fallback is off by default; press `u` in the terminal dashboard to toggle the same human-owned setting. Every fallback send still needs explicit per-call opt-in and safe evidence.
- **Status** — tool count, calls, errors, sessions, background jobs, uptime.
- **Recent tool calls** — what the AI did, live.
- **Background jobs** — stop dev servers the AI started.

## Tools the AI gets

`read_file`, `read_files`, `write_file`, `write_files`, `edit_file`, `list_directory`, `search_files`, `get_file_info`, `execute_command`, `start_job`, `job_status`, `stop_job`, `list_jobs`, `git_status`, `git_diff`, `git_commit_preview`, `git_commit`, `git_commit_status`, `fetch_url`, `get_current_project`, `set_project`.

All file access is jailed to the project folder. Shell tools (`execute_command`, `start_job`) only work while Shell is enabled in the dashboard.

Safe local Git commits are separately disabled by default. A human may enable
the `Allow Safe Local Git Commits` setting while leaving Shell disabled. The
workflow is preview → explicit commit → optional status reconciliation, with a
required repository, exact file list, short-lived preview, isolated temporary
index, and compare-and-swap branch update. It never pushes, runs arbitrary Git
commands, stages unrelated changes, or modifies the ordinary index. Repositories
with executable hooks, filters, signing, external diff/textconv, fsmonitor, or
other unsupported configuration fail closed. Ambiguous operations are
reconciled with `git_commit_status`; the commit side effect is never retried
automatically. A supplied non-supervisor role is refused, leaving future role
authorization independent from agent onboarding.

## Options

```
node easy-mcp.js [folder] [--project DIR] [--port 9494] [--public-url URL] [--no-tunnel] [--no-open]
                          [--read-only] [--enable-shell] [--token <token>]
                          [--log-dir DIR] [--log-verbosity error|warn|info|debug]
                          [--keep-tunnel] [--tunnel-id ID]
```

- `--read-only` — block file writes.
- `--enable-shell` — start with shell enabled (it is off by default; `--disable-shell` is accepted for compatibility).
- `--dangerously-skip-jail` — **no folder jail**: the AI can read, write and run commands anywhere on the machine (defaults the project to the drive root). Anyone with the MCP link + token gets the same access. The dashboard shows a red warning while it is on.
- `--no-tunnel` — local only, no public link.
- `--project DIR` — select the project root explicitly. `EASY_MCP_PROJECT` provides the equivalent environment setting; the CLI option takes precedence. The existing positional folder argument remains supported.
- `--public-url URL` — use an existing public MCP URL and do not start a new tunnel. The same setting can be provided as `EASY_MCP_PUBLIC_URL` in the environment or `.env`; the CLI option takes precedence. Full URLs such as `https://host.example/mcp/<token>` are supported.
- `--keep-tunnel` — keep a newly created Cloudflare quick tunnel alive when Easy MCP exits. Its process and local port are registered so a later invocation can reuse it. `EASY_MCP_KEEP_TUNNEL=1` is equivalent.
- `--cloudflare-protocol PROTOCOL` — select Cloudflare transport (`http2`, `quic`, or `auto`); defaults to `http2`. `EASY_MCP_CLOUDFLARED_PROTOCOL` provides the equivalent environment setting.
- `--tunnel-id ID` — select a registered kept tunnel to reuse. Use `node easy-mcp.js --list-tunnels` to find IDs.
- `--list-tunnels`, `--terminate-tunnel ID`, `--terminate-all-tunnels` — inspect or terminate only tunnels managed by Easy MCP.

With `EASY_MCP_KEEP_TUNNEL=1`, the simplest repeatable workflow is `node easy-mcp.js --tui`: the first invocation creates a kept quick tunnel, and the next invocation automatically reuses the kept tunnel registered for the same project. If multiple kept tunnels belong to that project, use `--tunnel-id ID`; if an explicitly configured ID no longer exists, Easy MCP creates a replacement and prints a warning.
- `--no-open` — don't open the browser.

Supported environment variables are listed in [`.env.example`](.env.example). A local `.env` is loaded automatically and ignored by Git.

Audit logs are written as one process file per start. The default is `playground/logs/YYYY-MM-DD_HH-MM-SS.log`; configure the directory with `--log-dir` or `EASY_MCP_LOG_DIR`, and verbosity with `--log-verbosity` or `EASY_MCP_LOG_VERBOSITY`. Logs contain request/tool metadata only, not prompts, arguments, file contents, tokens, or authorization headers.

Agent readiness decisions are debug-level, privacy-safe records containing the agent identity, detector, status/readiness/safety, supported submission modes, unique evidence labels, observation time, and a bounded refusal category. Terminal output and draft text are never logged. Git protection blocks actual `.git` metadata components and the root `.gitmodules` file; ordinary files inside nested repositories and worktrees remain available under the selected project root.

### Next-generation browser delivery (mock-only)

The isolated `liv/browser-delivery-next` worktree extends the authoritative
`CompletionCoordinator` queue with immutable profile/server/workspace/
conversation/tab/document identity, revisioned queue edits, one lease per
conversation, sequential or frozen batch claims, bounded history/backpressure,
global and emergency pause, and explicit `uncertain` recovery after restart.
[`test/mock-delivery-harness.js`](test/mock-delivery-harness.js) is only the
scheduler/mock-composer adapter over that queue; it is excluded from browser
packages and its `send()` method always fails closed.

This next-generation coordinator is not wired to real ChatGPT insertion or
automatic submission. The current manual notification flow remains the safe
production fallback. Its acceptance gates and reproducible checks are in
[`integrations/browser/docs/delivery-next-acceptance.md`](integrations/browser/docs/delivery-next-acceptance.md).
Provisioning and manual-scope instructions are in
[`integrations/browser/docs/browser-onboarding.md`](integrations/browser/docs/browser-onboarding.md).
The first-install operational checklist is in
[`integrations/browser/docs/browser-operational-acceptance.md`](integrations/browser/docs/browser-operational-acceptance.md).

For independent review in a parent project containing multiple repositories, use `git_diff` with `repository: "repo-name"` and optionally `path: "src/file.js"` (relative to that repository). The default is the selected project's exact repository root. This is an unstaged, literal-path diff; it does not include untracked files or inspect submodule worktrees. It refuses out-of-jail Git metadata and repositories with configured filters rather than executing them. As with other local Git reads, the path jail is not an OS sandbox or a guarantee against concurrent external configuration changes. `git_status` and `git_log` use the same exact repository-root and metadata boundary via their `path` argument. Status conservatively omits submodule changes and refuses configured filters; history disables signature verification, notes and patch output. Failed Git operations are errors, never empty review results. Git mutation permission is unchanged.

Supervisors may explicitly use `agent_submit_pending_message` only to finish a durably recorded own paste whose Enter action is proven not to have started. The tool requires confirmation, an enabled target, a fresh exact composer and current authorization; it presses one fixed Enter, never repastes or retries an uncertain action, and does not imply agent acknowledgement or completion.

MCP clients that support dynamic catalogs receive `notifications/tools/list_changed` on the legacy SSE stream when human settings change. Streamable HTTP sessions do not have a server-push channel here, so clients must refresh `tools/list` after a settings response, reconnect, or a disabled-tool error. `initialize.serverInfo.catalog_revision`, `tools/list._meta.easy_mcp_catalog_revision`, and `get_capabilities.catalog_revision` identify the catalog/schema revision; these do not invalidate a connector's cached catalog by themselves. Read-only mode blocks file writes, shell commands, job starts/stops, deletes, and agent task delivery; the folder jail is path enforcement rather than an OS sandbox, and shell/agents retain the server user's permissions.

### Structured agent tasks

The complete agent status, delivery, task, verification, schema, and harness
limitation contract is in [`docs/agent-protocol.md`](docs/agent-protocol.md).

`agent_task` delivers imperative instructions to an enabled Zellij pane and
returns a durable `task_id`. The agent writes a bounded JSON result to the
private task directory in `/tmp`; the lifecycle is monotonic:
`submitted` → `acknowledged` → `running` → one terminal state
(`completed`, `failed`, or `cancelled`). Agents may skip intermediate states,
but cannot move a task backwards. The server accepts only schema-valid results
bound to the original task, project root, and pane identity, and ignores
replays after a terminal result. Missing, malformed, oversized, unsafe, or
future-dated result files remain `unknown`; transport acceptance is never
treated as agent acknowledgement, execution, or completion.

`agent_task_status` exposes accepted snapshots and observation evidence;
`agent_task_result` returns only an explicit terminal agent result;
`agent_task_verify` records a separate supervisor outcome (`verified` or
`rejected`) with independent evidence, timestamp, scope, project root, and
target identity. An agent result cannot set supervisor verification. Task
registry state is atomically and durably persisted with private permissions,
bounded retention, corrupt-registry recovery, and safe result-file cleanup.
Artifact paths are interpreted relative to the task's original canonical
project root and symlink escapes are rejected. Switching projects, disabling
the target, or replacing its Zellij pane prevents access to that task. Since
the server and terminal agents normally share one Unix account, this identity
binding is application-level isolation, not an OS-level privilege boundary;
another process with that account can still access the files.

Agent enablement is memory-only by default and resets to disabled on server
restart. An explicit human opt-in via `rememberEnabledAgents` in the dashboard
settings API or `EASY_MCP_REMEMBER_ENABLED_AGENTS=1` remembers only exact
session + tab/pane identity + pane metadata fingerprints. Missing, replaced,
renamed, or session-changed panes are not restored automatically; re-enable
them explicitly. Setting the option false clears remembered grants.

## Security model

- Every request needs the token (`Authorization: Bearer <token>` or `?token=<token>`); a fresh random token is generated per run unless `--token` / `EASY_MCP_TOKEN` is set.
- The server binds `127.0.0.1` only; remote traffic goes through the tunnel.
- File operations cannot escape the project folder (path traversal and absolute paths outside it are rejected, symlinks resolved).
- Shell is off by default and only runs commands inside the project folder when you enable it.
- `fetch_url` only fetches public https addresses: private/loopback hosts are blocked and redirects are capped.
- File reads are size-capped so a stray log or dump file cannot exhaust memory.
- The MCP link is the key: anyone holding it has the same access as the AI. With Cloudflare quick tunnels the link is random per run; with Tailscale Funnel, keep the hostname private.

## Connecting clients

Claude Web, ChatGPT, Gemini Web, Gemini API (Interactions API), Gemini CLI, Antigravity. The `/mcp` endpoint speaks Streamable HTTP (with sessions) plus the legacy SSE transport.

## License

MIT — see [LICENSE](LICENSE).

---

[![Share AI Slot — family slots & AI subscriptions from $1/month](https://raw.githubusercontent.com/mrkaylabs/share-ai-slot/main/banner.png)](https://mrkaylabs.github.io/share-ai-slot/)

**Share AI Slot** — need a Google family slot or an AI subscription (ChatGPT, Claude Code...)? Got a spare one to sell? [Submit here](https://mrkaylabs.github.io/share-ai-slot/) — from $1/month, varies by country.

### Managed MCP server restart (development)

Launch with `--enable-self-restart` (or `EASY_MCP_ENABLE_SELF_RESTART=1`) and enable Shell to allow an authenticated supervisor to request a managed child-process restart. Use `server_restart_status` to obtain the current generation, then `server_restart` with `confirmation: true`, `expected_generation`, and a unique `request_id`. Reconnect/reinitialize and verify the replacement receipt; never replay an uncertain restart. The launcher/TUI remains in place and the selected project, credentials and port are retained. The command refuses running jobs, concurrent work, disabled Shell/read-only/tool policy, and unverified or non-kept quick tunnels. Remembered agent grants are reverified normally; session-only grants are not promoted. An older or standalone launcher requires a one-time local bootstrap; see [Plan 17](docs/plans/17-managed-mcp-restart.md) for the exact lifecycle and endpoint restrictions.

### Diagnose a local installation

Run `node easy-mcp.js doctor --port 9494` (or `easy-mcp doctor --port 9494`). Add `--json` for machine-readable findings. Doctor checks the Node version, Zellij binary and explicitly selected current-session inventory, real local MCP initialization, bundled cloudflared and locally registered kept-tunnel supervisors. It gives suggested fixes without modifying the installation, starting/stopping processes, displaying credentials or dumping panes. An unavailable local MCP endpoint is an error (exit 1); optional missing components are warnings. Tunnel process evidence alone is not proof of public reachability. If older versions stall on implicit session selection, launch with `EASY_MCP_ZELLIJ_SESSION="$ZELLIJ_SESSION_NAME"`; current versions automatically use that session name when no override is set.
