# PiG native telemetry adapter

PiG `0.5.1+1.3.0.1402973a` exposes a verified extension SDK. Its local SDK source defines session, turn, agent, and tool lifecycle events; its context exposes `get_session_id()` and `is_idle()`. The adapter in `main.py` uses only those bounded lifecycle APIs.

It emits startup/session/turn/agent lifecycle telemetry and uses the host `is_idle()` result as a distinct readiness signal. `agent_end` is a run-end candidate only; it is not treated as settled or ready. No prompt, reasoning, credentials, tool arguments, or tool output are emitted. Delivery is opt-in and limited to explicitly configured loopback HTTP or Unix socket endpoints with a local bearer credential. Configuration and outbox files are owner-only.

Disposable verification used the installed commands `pig extension init <temporary-dir>/ext --lang python --isolated --json` and `pig install <temporary-dir>/ext --validate-only --json`. Both succeeded without a model request, credentials, installation, or persistent configuration change. This package does not call `pig install`, modify `~/.pig`, pair, or send until a human configures the endpoint.
