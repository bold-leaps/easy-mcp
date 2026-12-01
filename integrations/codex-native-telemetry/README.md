# Codex native telemetry adapter

This is an opt-in Codex plugin hook adapter. It emits only bounded lifecycle state to an explicitly configured local bridge URL. It never forwards prompt text, reasoning, credentials, tool arguments, or tool output. The bridge credential and sequence are supplied by the human-approved installation environment; this package does not edit Codex configuration or pair itself.

The adapter reports execution and settlement signals from lifecycle hooks. `readiness` is always `unknown`: Codex hooks do not establish that the existing Easy MCP TUI is idle, has a known draft, or is safe to accept work. The native full-agent interface remains disabled until that separate readiness contract is verified.

Install and uninstall are intentionally manual. Use the Codex plugin installation mechanism for the pinned client release, review the hook commands, set `EASY_MCP_NATIVE_TELEMETRY_URL`, `EASY_MCP_NATIVE_TELEMETRY_TOKEN`, and a monotonic `EASY_MCP_NATIVE_SEQUENCE` only after local pairing, and remove the plugin through the same mechanism. No package/configuration mutation is performed by Easy MCP.
