# Final release capability matrix — 2026-12-03

This is the finite local release candidate matrix. “Supported” means the
ordinary server/configuration path is exercised; unit fixtures alone do not
upgrade a live or installed-client capability. Default-off and live deployment
are separate decisions.

| Plan | Release disposition | Evidence | Exact exclusion or blocker |
| --- | --- | --- | --- |
| 01 detect/recover | Supported as bounded advisory detection and consent-gated recovery | Context-recovery and recovery-action suites | Installed-provider automatic recovery is not claimed; native control is unavailable |
| 02 onboard/roles | Supported for explicitly opted-in authenticated task roles | `test/test-server-task-reporting.js`, coordination and authority suites | Agent pairing still requires a currently enabled pane with verified target continuity |
| 03 goals | Unsupported native control; fail-closed capability surface | Native-goal capability and negative suites | Installed Codex/PiG goal APIs are not verified; no terminal fallback |
| 04 agent capability | Supported terminal fallback and read-only capability manifests | Agent observation/Zellij/native manifest suites | Native activation and credentials remain separate from task reporting |
| 05 feed/queue/manual browser | Supported for local/manual scoped workflow | Browser feed, queue, packaging and worker-bridge suites | No live ChatGPT account or automatic browser submission |
| 06 Git | Preview/status supported; commit mutation unavailable | Git exact-path, crash, lock, ref/index, recovery and server-gate tests | External writer after the final observation cannot be serialized or ruled out; mutation remains hidden |
| 07 restoration | Supported for exact disposable identity and policy reconciliation | Restoration, lifecycle and effective-authorization suites | Live remembered-grant migration is not activated |
| 08 previews | Supported in TUI Recent Activity | TUI formatter and headless tests | No browser/dashboard reuse claim |
| 09 refresh | Supported for bounded headless refresh and mutation fencing | TUI/Zellij refresh, stale-snapshot and shutdown suites | Multi-agent live reconnect remains acceptance-only |
| 10 review | Supported as independent evidence and explicit residual classification | Current matrix, authority/review tests and this guide | Human live acceptance remains separate |
| 11 authority | Supported for scoped durable task authority and role reporting | Server task-role, task-authority, journal/outbox and replay suites | No self-verification or cross-scope delegation |
| 12 supervisor cycle | Supported opt-in in disposable production-equivalent harness | Supervisor runtime, server-adapter, reconciliation and Zellij acceptance suites | Live auto-dispatch is not activated |
| 13 browser continuation | Supported as manual worker fetch/ack/result/review continuation | Browser worker bridge and disposable HTTP suites | Automatic Send, private APIs and real account are excluded |
| 14 terminal transport | Supported only for strict enrolled terminal delivery evidence | Installed-Zellij acceptance and Plan14 evidence | Strict multi-profile 1000-attempt campaign remains incomplete; no override-based claim |

## Reproduced release boundaries

- The real installed-Zellij command
  `EASY_MCP_RUN_ZELLIJ_ACCEPTANCE=1 node --test --test-concurrency=1
  test/test-supervisor-runtime-zellij.js` was run twice against Zellij 0.44.1.
  Both runs failed closed during the disposable continuation campaign: one left
  a dependent attempt durably `prepared`/unresolved, and the other recorded
  `unknown` delivery because the target was no longer strictly idle at the
  final pre-delivery check. No unsafe Enter was sent. This is not claimed as a
  passing PTY release gate until the active fixture/transport work is repaired.
- The final shared sequential suite passed 396 tests with 0 failures and 2
  skips using the existing `NODE_PATH` dependency. The deliberate browser
  unsafe-source fixture emits its expected diagnostic while its test passes.
- Git mutation remains unavailable at ordinary startup (`gitCommitSupported:
  false`). The reproducible reason is the post-observation external-writer
  window documented in the operator guide; preview/status and read-only
  reconciliation remain available.

## Current acceptance commands

```sh
node --test --test-concurrency=1 test/test-server-task-reporting.js \
  test/test-server.js test/test-agent-coordination.js \
  test/test-task-authority-store.js test/test-git-commit.js
NODE_PATH=/root/repos/ai/easy-mcp/node_modules \
  node --test --test-concurrency=1
```

The second command uses an existing dependency installation; it does not
install packages. The release candidate has not been live activated, restarted
in a user deployment, pushed, or granted live credentials.
