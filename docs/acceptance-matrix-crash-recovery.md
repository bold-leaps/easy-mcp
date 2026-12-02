# Crash/restart acceptance matrix

This matrix records the bounded engineering result of the crash/restart pass. It does not authorize live activation.

| Area | Engineering evidence | Status | Live-only blocker |
| --- | --- | --- | --- |
| Git killed before ref CAS | Disposable repository child process is killed after durable `prepared` evidence; read-only status returns `not_applied`; branch remains at the original commit. | Complete | Live Git mutation gate remains unchanged/off unless separately approved. |
| Git killed after ref CAS | Child is killed after the ref update and durable `ref_updated` record; status returns `unknown` and never replays the ref or overwrites the index. | Complete | A human must review the unknown receipt. |
| Git killed after index install | Child is killed after durable `index_installed` evidence; status verifies ref, durable artifact, and installed index tree, returning `committed`. | Complete | No live service restart or activation performed. |
| External writer after ref CAS | Test removes only the disposable fixture lock, advances the branch with a separate Git commit, then reconciles the original operation as unresolved without mutation. | Complete | Concurrent live repositories still require human review of unknown operations. |
| Index safety | Original/prepared digest, size, format, flags, phase, tree, and parent are persisted; unsupported index flags/formats refuse mutation. | Complete | No support is claimed for unsupported Git index extensions. |
| Operation retention | Unresolved operations are never selected for eviction; capacity exhaustion fails closed instead of silently dropping recovery evidence. | Complete | Storage capacity remains bounded. |
| Authority assignment binding | Supervisor dispatch passes verified instance/session/generation binding into the task; the first authenticated terminal report binds the exact credential and task authority. | Complete | Terminal reporting remains default-off. |
| Terminal report publication | Authenticated completion is recorded through the production tool path, duplicate reports retain the same report ID, and result publication uses no-clobber linking with conflict rejection. | Complete | No live native client configuration was changed. |
| Restart/replay | Focused authority and Git tests include fresh-process child execution and replay; existing full supervisor/TUI regression coverage remains passing. | Complete | No live Easy MCP restart performed. |

Validation commands:

```text
node --test --test-concurrency=1 test/test-agent-coordination.js test/test-git-commit.js
```

Result: 17 passed, 0 failed.

The full sequential suite and any live-service acceptance remain separate supervisor actions; credentials, permissions, installations, pushes, and live gates were not changed.
