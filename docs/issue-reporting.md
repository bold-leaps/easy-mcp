# Reporting Easy MCP defects and missing capabilities

Follow [Plan 15](plans/15-agent-issue-reporting.md), especially sections 2–5, 7 and 8. This policy concerns Easy MCP itself, not the selected project.

When available and authorized, use `submit_issue_report` for unexpected failures (bug) or desirable capabilities (enhancement). Include the affected tool, stable symptom, expected and observed behavior, version and minimal sanitized reproduction. Never include raw terminal output or raw transcripts, private conversations, credentials or sensitive paths. Intended policy refusals are not automatically defects.

If the command is absent or unavailable, preserve the sanitized report and notify the supervisor. Reporting is unavailable unless the authenticated connection actually discovers the reporting command. Direct GitHub reporting is permitted only to the verified owner-designated development tracker under the same authorization, native issue type, deterministic taxonomy, complete open/closed and legacy search, deduplication and reservation rules. Never bypass a disabled tool or permission boundary. If the required identity, native issue type, taxonomy or complete search cannot be verified, do not create an issue. A disabled tracker is a configuration blocker, not permission to choose another repository.

A reporting-tool failure must not trigger recursive reporting. Reconcile a known operation with `issue_report_status` when available; otherwise preserve its reference and notify the supervisor. Do not retry an uncertain effect. No external mutation is enabled by this document.

For browser and TUI issues, record only bounded symptoms and relevant state
such as `manual_copy`, `read_only`, or `reporting_unavailable`. Browser
delivery is manual-copy only: copied notifications or drafts are handoffs,
not delivery confirmation; no browser surface may send, press Enter, scrape a
conversation, or expose a credential to public issue text.
