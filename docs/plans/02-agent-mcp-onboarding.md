# Plan 02 — agent MCP onboarding, registration and completion reporting

## Objective

When the human enables a Zellij tab as an agent, offer to connect that agent to Easy MCP's current local endpoint. The agent should register itself, report capabilities and notify the server at lifecycle boundaries, including after displaying its final summary to the human. Existing one-way terminal delivery remains the fallback.

## Trust model

The currently exposed MCP catalog includes supervisor, file and shell-related tools. Do not give the new agent or browser observer the supervisor credential. Introduce roles (supervisor, agent, observer) and server-side authorization on every tool and event operation. Separate narrowly scoped agent tokens from browser observer tokens. Same base URL does not mean same credential. Use local loopback for local agent processes; remote clients need explicit authorized reachable HTTPS endpoint, not 127.0.0.1 on another machine. Avoid master token in terminal, prompts, URLs in logs, configs shared across unrelated projects or handover files.

A human enabling a tab is permission to address it, not automatically consent to install packages, edit persistent client configuration or enable new outbound network access. Add explicit onboarding choice in TUI: terminal only, register existing MCP, configure known client, install supported integration (confirm exact package/version/scope). Show intended command/config changes before approval. Default terminal only until approved; respect shell-disabled and tool gates. Installation must use an approved local management path or user-performed command, not hidden shell execution through an agent. Never ask an agent to discover or copy existing credentials.

## Capability identification and bootstrap

Maintain versioned adapter manifests: family, version probe method, MCP transport/auth support, configuration scope, known installation/setup command template, reload requirements, registration hook and capabilities. Distinguish confirmed identity/version from title-based hypothesis. Prefer project-local config where supported, idempotent updates, no overwriting existing named servers unless explicitly approved. Validate argument arrays, no shell interpolation of URL/token. Unknown family/version falls back to human-readable setup instructions.

Candidate references, not verified installed commands: Codex CLI `codex mcp add` (check help for URL and authentication options); Pi versions with native MCP `pi mcp add` (check help); adapter package installation only if needed; PiG package support varies, verify actual installed version and compatible MCP adapter. Avoid adding both a native server and adapter registration when they would duplicate tools. Never type a CLI shell command into the agent editor and assume it executed.

Proposed workflow:
1. Human enables pane and chooses onboarding. Resolve actual project/pane/agent-instance identity, verify local server reachable from agent environment.
2. Allocate short-lived one-use pairing challenge scoped to that approved instance/project, with expiration and replay protection. Deliver via trusted local configuration/adapter path, not shared chat logs.
3. Configure the agent client with local MCP endpoint and role-specific credential, or display manual steps if unsupported. Store credential privately using client-supported secret mechanism, not repo source. Do not restart an active agent without approval.
4. Agent calls registration after MCP connection. Server validates pairing, records capabilities and session identity, returns agent ID, instance ID, policy and current protocol version; issue/retrieve scoped renewable credential through appropriate secure mechanism. Reconnection is idempotent. Verify via registration, not terminal output.
5. TUI shows onboarding state: not_configured, pending_approval, pairing, registered, degraded, revoked, failed; show reason and last contact. Partial failure keeps terminal fallback.

## Agent role MCP tool contracts (proposed names)

All results object-shaped and versioned. Server assigns scope from credential; caller-supplied identity is checked, never trusted.

| Tool | Purpose and key arguments |
| --- | --- |
| agent_register | pairing proof, client family/version, instance/session identity, capabilities, protocol version; returns registration status, authorized scope |
| agent_heartbeat | session ID, monotonic sequence, optional status snapshot; returns server receipt time and configuration revision |
| agent_report_status | own session/task ID, explicit execution/readiness state, bounded evidence, event ID; no supervisor verification |
| agent_report_progress | own task ID, sequence, bounded summary, progress and optional sanitized artifacts |
| agent_report_completion | own task ID or explicit run ID, outcome completed/failed/cancelled, displayed summary, display evidence, optional claims, event ID |
| agent_get_assignment | read only own bound assignment metadata if supported; never expose other agents' prompts or arbitrary file access |

Registration may use a separate bootstrap endpoint or role; no broad tools advertised before authorization. Heartbeat and status report must not authorize new tasks. Validate enums, size limits, scopes, session generations, idempotency and sequence ordering. Rate limit and use server receipt time; never use agent-provided clock as sole authority. Expired, revoked or replaced registration cannot report to a new instance. Use local credential rotation and immediate revocation on human disable, unless an explicitly approved historical read policy applies.

## Completion semantics

Report the same bounded final summary after it has been rendered/shown to the human, not a promise of future completion. Native hooks should supply display evidence; model-called reporting is an explicit agent assertion, with display confirmation unknown if not independently observable. A run ending is not necessarily a task ending (queued work, auto retry/compact, tool errors, active goals). Associate task ID where known; otherwise emit run_finished with no claim of task completion. Accept terminal result once with monotonic lifecycle; duplicates return existing event; conflicts require explicit resolution, not silent replacement. Never let agent self-verify. Support existing result-file protocol as alternate evidence, reconcile via same lifecycle store.

Persist completion event before reply and publication. Event fields: event_id, cursor, agent_instance_id, session_id, project_scope, task_id/run_id, outcome, summary (bounded, sanitized), origin, received_at, optional agent_event_time, display_evidence, verification_state. Observer feed may omit summary or redact it by default. No raw prompts, credentials, full transcripts or private file paths in event notifications.

## Implementation and tests

Add role-aware auth/pairing module, adapter registry, agent registry, event journal, role-filtered MCP catalog/dispatch in `server.js`, `lib/mcp.js`, `lib/tools.js`; integrate durable stores and TUI onboarding. Existing auth/session/tunnel logic remains compatible. Implement version negotiation, schema discovery and revocation tests. Isolated tests: approved/denied/expired pairing, stolen/replayed challenge, mismatched project/pane/session, duplicate registration, unknown version/manual fallback, existing client config preserved, offline reconnect, role escalation attempts, revoked token, event ordering, oversized summaries, display unknown, run vs task completion, existing file result reconciliation. Wire tests for each role and observer isolation; no live credentials in fixtures.

### Bounded wire-authority acceptance

- [x] P02-SSE-1: preserve the authenticated role and exact stream ownership on both legacy SSE endpoint forms; reauthenticate on every POST, reject revoked/stale credentials, cross-stream injection and endpoint-token use on unrelated routes. Preserve direct streamable HTTP and legitimate supervisor compatibility. Test disposable actual HTTP and registered agent/observer credentials. On base 9a63c07, the disposable regression reproduced a role escalation (agent endpoint was classified as supervisor, exit 1); fixed role/path/session binding and reauthentication, then focused 19/19 and expanded 29/29 passed (exit 0). No live credential or pane used. Independent review/main integration remain P02-SSE-2.
- [x] P02-SSE-2: independent review and main integration, including P15-D2 role/capability compatibility. Reviewed and integrated on main as `b69c40c`; `node --test test/test-sse-role-authority.js test/test-server.js` passed 14/14, exit 0. The catalog remains at revision `2026-12-04.5`; no live credentials or panes were used.

Acceptance: enabling a tab can guide approved configuration and register a supported client without granting supervisor privileges; an agent can explicitly report its own progress and final displayed summary; the server persists it and the supervisor can retrieve it once.

## Reference starting points

- Codex developer commands: https://learn.chatgpt.com/docs/developer-commands?surface=cli
- Pi adapter catalog and version considerations: https://pi.dev/packages/pi-mcp-adapter?name=pi+codi
- PiG adapter listing: https://pi-in-go.dev/catalog/pi-mcp-adapter/
