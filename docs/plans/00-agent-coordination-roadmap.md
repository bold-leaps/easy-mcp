# Easy MCP — bidirectional agent coordination roadmap

Status: proposed implementation plans, 2026-11-30. These documents are not authorization to install software, change live permissions, or restart the server. Base inspected: integrated main b6a78c6; concurrent lifecycle-clock and session-discovery work is in progress. Rebase against their eventual integration before implementation.

## Objective

Turn Easy MCP into role-independent coordination infrastructure for active supervisors and workers across local Zellij, browser conversations and remote clients. Deliver work, receive trustworthy lifecycle evidence, recover failures, set native goals and route events to supervisors that can verify and assign continuation without human relay. Browser conversations may be workers as well as supervisors. Keep Zellij adapters for agents without native integrations. Plans 11–13 and supervisor-operating-contract.md extend this direction; existing Plan 10 review and activation gates remain binding.

## Documents

| Plan | Deliverable | Dependencies |
| --- | --- | --- |
| 01-context-recovery.md | Pi/PiG 413 detection, compaction, handover and new-session recovery | Existing readiness and durable task protocol; 02/04 improve evidence |
| 02-agent-mcp-onboarding.md | Local agent registration, scoped MCP credentials, reporting tools | Existing permission model, persistent storage |
| 03-native-goals.md | Capability-gated direct goal submission | Adapter registry, 02/04 where available |
| 04-native-agent-integrations.md | Pi/PiG extension and other supported integrations, direct telemetry | 02 |
| 05-browser-notifications.md | Chrome and Firefox current-conversation popup, separate all-server Control Center window, editable queues and sequential/batch delivery | 02 event journal and stable identity; 04 improves completeness; 07 workspace restoration |
| 06-safe-git-commit.md | Independently authorized local Git preview and commit without generic shell | Existing Git tools, permission gates and repository protection; can proceed independently |
| 07-workspace-agent-restoration.md | Workspace-scoped remembered agent grants and browser monitoring restoration | Existing opt-in enablement, 02 registration/identity, 05 browser bindings |
| 08-tui-tool-argument-preview.md | Safe, width-aware argument previews in the TUI Recent Activity feed | Existing stats, tool dispatch and TUI rendering; independent enhancement |
| 09-tui-refresh-stability.md | Preserve last good dashboard data, single-flight refresh, async pane snapshots and flicker-free rendering | Existing TUI/server/Zellij; coordinate renderer with 08; priority bug fix |
| 10-supervisor-review-gates.md | Mandatory independent review and release gates | All implementation plans |
| 11-portable-agent-coordination.md | Role-independent identities, task/event protocol, fenced supervision and reconciliation | 02, 04, 05, 07, 10 |
| 12-active-supervision.md | Persistent objectives, decision/action cycle and replaceable supervisors | 10, 11; single-supervisor pilot may precede fencing |
| 13-browser-agent-bridge.md | Bidirectional browser worker/supervisor adapter | 05, 11, 12 |
| 14-zellij-native-agent-transport.md | Reliable terminal delivery using unmodified upstream Zellij; pinned version upgrade, event-driven observation, durable delivery, benchmarks and optional plugin | Existing Zellij/task transport; 02, 04, 07, 09, 10, 11, 12 |
| 15-agent-issue-reporting.md | Agent-initiated bug/enhancement reporting with gh, mandatory native GitHub issue types, deterministic labels/search, durable deduplication/reconciliation and universal command guidance | 02 role authority, 08 privacy, 10 review, 11 durability; independently implementable |
| supervisor-operating-contract.md | Portable repository instruction template | 10–15; explicit human authority |

## Existing architecture and constraints

The inspected server is a Node application with `server.js` listening on 127.0.0.1, MCP JSON-RPC in `lib/mcp.js`, tool catalog and gates in `lib/tools.js`, Zellij adapter in `lib/zellij.js`, lifecycle records in `lib/agent-tasks.js`, persistent storage in `lib/persistent-store.js` and `lib/delivery-store.js`. TUI/dashboard and settings already exist. See `docs/agent-protocol.md`. The current public tunnel is an external transport, not a local agent identity. Existing capabilities, folder jail, read-only, tool and shell controls must stay effective. No raw terminal strings or secrets in diagnostics.

The currently installed agent versions and extension APIs have not been independently probed. Reference documentation in the individual plans is a starting point, not proof of installed capability. Probe on an authorized fixture or via a verified client adapter. Never install arbitrary packages or assume a CLI command works merely from an agent title.

## Shared architecture

- Supervisor role: existing authorized tools, task submission, recovery policy, goal controls, verification and read-only event observation.
- Agent role: one explicitly enabled instance, registration handshake, own-task reporting, heartbeat and capability reporting. No implicit access to other panes, files, shell, configuration, tokens or supervisor verification.
- Observer role: read-only completion feed for explicitly subscribed project/agent/task scopes. Separate credential even when the same base server URL is used.
- Adapter registry: identify client family, version and supported action semantics. Terminal fallback is conservative. Native events replace heuristic fields only when fresh, authenticated and applicable to the same instance and session.
- Durable identities: server instance, stable pane binding where supported, agent instance, client session, project, task, request, recovery and goal IDs. Pane display name is not identity. New client session can continue a task only through an explicit handover link.
- Durable event journal: server-assigned event ID, cursor/sequence, receipt UTC, origin, scope, event type, version, idempotency key and bounded payload. Agent event time is optional/untrusted. Keep task terminal state and independent supervisor verification separate. Persist before publishing. Retention and replay gaps explicit.
- Source precedence: authenticated native observations > explicit agent MCP reports for the same field > fresh terminal heuristic > unknown/last known. Never use a heartbeat or an idle prompt alone to infer task completion. Loss of native telemetry must not falsely imply that an agent is idle.
- All actions check enablement, role, target identity, current readiness, draft safety and action-specific approval. No generic arbitrary terminal command endpoint. Shell-disabled must not be bypassed by running shell commands through a pane.
- Backward compatibility: additive tool fields, object-shaped structuredContent, actual schema conformance, catalog revision updates and documentation. Do not expose write/control tools to browser observer credentials.

## Accelerated browser delivery (2026-11-30)

Prioritize Plan 05 after the restricted TUI stability release and Plan 08 corrections. The operator currently has to relay every agent completion into ChatGPT manually. Split work: Ken owns a narrowly scoped, explicitly authorized legacy task-result completion feed; Liv owns the mock-backed shared Chrome/Firefox extension, current-page popup, separate all-conversation Control Center, durable editable queue and safe draft preparation. Both can proceed independently from the reviewed release using the versioned minimal contract in Plan 05. Do not unblock unfinished native registration/reporting/observer interfaces to deliver this milestone. Plans 01–04, 06 and expanded 07 may follow independently. Automatic submission is a separate opt-in, reviewed milestone; default badge/draft only.

## Delivery sequence

Phase A: agree on role/identity/event contracts and test fixtures; integrate pending lifecycle clock and enablement changes. Implement 02 core and event journal, including replay/authorization. Implement 01 detection and advisory-only recovery in parallel with that foundation. Phase B: implement bounded recovery actions, Pi/PiG native adapter and direct goals; validate installed versions. Phase C: browser extension using the observer feed and user-selected ChatGPT conversation. Phase D: end-to-end live acceptance, opt-in automation, compatibility matrix, release and rollback.

Suggested work split: one agent owns registration/events/storage and another owns adapters/recovery; browser extension can be developed against a versioned mock feed. Goal controls depend on agreed adapter interface. Use isolated worktrees, named branches, fixture-specific storage, and a single integration owner. Do not restart the live server until merged tests pass and human approves.

## Supervisor review policy

Mandatory: read and evaluate the actual source and tests after each agent completion, compare against plan acceptance criteria, record independent findings, assign corrections where necessary, and verify integrated code before activation or dependent work. Agent-reported completion and test counts are not supervisor acceptance. See 10-supervisor-review-gates.md for the workflow and current release-blocking review of Plans 02 and 06.

## Release gates

1. No cross-project or cross-agent event/control leakage; revocation works; credentials never appear in logs or chat.
2. A 413 fixture recovers through compaction or a verified handover without replaying work, losing changes or clearing a real draft.
3. Native registration/heartbeat/finish reports are authenticated, idempotent and distinguish run completion from task completion and verification.
4. Goal text arrives directly and exactly, respects configurable size, cannot inject extra commands, and never silently replaces active work.
5. Editable per-conversation queues and server bindings survive reconnects and browser suspension; cancellation, pause, reordering and sequential/batch delivery work without cross-conversation leakage, duplicate drafts, overwriting human text, insertion during generation or automatic send by default. Workspace restoration reauthorizes only previously approved verified surviving agents under explicit opt-in.
6. Existing connector/terminal operation remains compatible, tests run with shell disabled and folder jail on, and current tunnel/session lifecycle remains intact.
7. Document configuration, migration, failure handling, privacy, manual fallback and feature flags. Run full Node suite, wire tests, extension unit/integration tests and controlled manual acceptance on actual installed client versions.

## Non-goals

No replacement for the agent's model or provider. No generic remote shell, automatic package installation without approval, credential extraction, ChatGPT internal API access, automatic verification based on summaries, or guarantees of recovery when context is exhausted and no usable evidence survives. Browser integration uses normal user-visible composer behavior only.
