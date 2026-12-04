# Plan 17 — managed MCP server restart

Owner priority (2026-12-04): enable development supervisors to restart the running Easy MCP implementation without another human keystroke. Integrate with Plans 07, 12, 14, 15 and 16. Restart is a control-plane operation, not an arbitrary shell command, installation, push, deployment, agent restart, or change in authorization.

## Scope and design

Use a stable launcher process to own exactly one server child on the selected port. Child restart is opt-in at launch (CLI/env), supervisor-only, explicit and generation-bound, with a durable-independent lifecycle receipt, bounded draining and no blind retry. Never detach a new unmanaged server or kill a process based on a guessed PID. The launcher retains its TUI and credentials, reaps the old child before spawning a replacement from the same entry point, and never reruns free-port selection or kills unrelated instances. The new child rereads code from disk. Direct standalone/old launchers cannot prove a managed replacement and refuse the command. An already-loaded pre-feature launcher needs one upgrade/bootstrap restart; do not simulate activation or bypass owner controls.

Public URL continuity is mandatory: local/no-tunnel, explicit custom URL, funnel, and verified registered kept quick tunnel only. Refuse non-kept or unverified quick tunnels. Reuse an existing verified tunnel and port, not a new random URL. The new child receives effective workspace and mutable safety settings through a private launch handoff, retains fixed master/admin credentials and normal durable configuration, and restores only existing verified remembered grants under Plan 07. Session-only grants are not durable and cannot be promoted. SSE sessions close and clients reconnect/reinitialize; OAuth durable credentials remain valid. No arbitrary command/path/env accepted from MCP.

## Checklist

- [ ] R17-01: implement managed launcher lifecycle and private parent-child restart handshake, generation-bound receipt/status, exactly one replacement, ordinary exit and startup failure without crash loop; integrate CLI and TUI autostart (owner launch opt-in).
- [ ] R17-02: implement authenticated supervisor MCP restart and status, catalog revision/taxonomy, role/read-only/disabled-tool gates, request schema, response before shutdown, busy/in-flight refusal, drain/close streams and supervisor runtime safely. No replay on lost response.
- [ ] R17-03: preserve active project, token/admin, port, tunnel endpoint and effective restrictive settings across replacement; fail closed on invalid handoff or unstable endpoint; no implicit grant promotion. Document operator bootstrap, restart API and recovery.
- [ ] R17-04: verify real disposable managed launcher via MCP initialize/list/call, generation/pid change, same endpoint/auth/project/settings, repeated request idempotency, fresh catalog, refusal cases (wrong role, disabled, busy, unmanaged, read-only, stale generation, unsafe tunnel), ordinary shutdown, no orphan. Run adjacent catalog, reporting, transport and restoration regressions.
- [ ] R17-05: independent review of exact integrated main, live endpoint preservation (kept tunnel or custom), owner-authorized bootstrap and legitimate restart command on live instance. Do not mark live acceptance until actually proven.
- [ ] R17-06: integrate remaining Plan 16 agent authorization and Enter review evidence; coordinate other incomplete plans, inspect actual diffs and tests, commit verified increments with checklist changes.
