# Plan 04 — native agent extensions and direct lifecycle telemetry

## Objective

For agents that provide extension/plugin APIs, use direct authenticated event reporting instead of terminal heuristics. Pi/PiG are priority candidates. Keep the existing heuristic adapter for unsupported clients or missing/stale native observations. Do not claim native support for an installed version until verified.

## Adapter model

Define a versioned shared interface: identity/version probe, register, session binding, capabilities, current native execution and input readiness, heartbeat, lifecycle events, compaction and session switch, optional goal operations, and graceful shutdown. Separate observed facts from capabilities and command results. Native extension may support telemetry only; absence of a command capability does not mean status is unavailable.

- [x] P04-CMD-FOUNDATION: Implemented foundational `lib/native-command-protocol.js` (`PROTOCOL_VERSION = '1.0'`) with scoped typed command/receipt validation, capability negotiation (`negotiateCapabilities`, fail-closed on unverified/mismatched capabilities), durable intent/receipt/reconciliation (`createNativeCommandStore`), and `allowsTerminalFallback` (prohibiting terminal fallback on `pending`/`accepted`/`uncertain`/`verified`). AGY CLI is present at `/root/.local/bin/agy`; live extension capability remains unverified and disabled until explicitly probed and approved.
- [x] P04-CMD-ROLE: receipt API cannot dispatch or independently verify commands; reconciliation requires supervisor authority even for a no-op. Regression verifies the receiver cannot promote its own receipt.
- [ ] P04-CMD-LIVE: connect the foundation to authenticated native dispatcher/receiver and verify actual installed harness operations, with readiness and no-replay controls. No live command activation is claimed.

Maintain a server registry of authenticated instance/session epochs. Native event contains instance ID, session ID, sequence/event ID, optional task/goal ID, event type, bounded payload and optional client UTC. Server adds receipt UTC and scope from credential. Dedupe on instance/session/event ID; reject old epoch, conflicting replay or unauthorized scope. On restart reconnect and replay bounded unacknowledged events, not commands. Use stable session transition events to link recovery, not pane title. Agent extension cannot grant itself access or claim supervisor verification.

## Pi/PiG implementation

Start with Pi extension package (proposed repo `integrations/pi/`) and PiG compatibility adapter (separate implementation if API differs). Verify exact installed version and hook names from documentation/help/fixture. Pi documentation describes session_start/shutdown, agent_start/end, turn/message events, session_before_compact/compact/compact_failed, and newer settlement hooks. These vary across releases. In particular agent_end may be a low-level run boundary before auto retry, compaction or queued follow-ups; use the supported stable settled/idle boundary and actual task association, not every agent_end as completion. PiG package compatibility must be tested, not inferred from npm install support.

Map events:
- startup/session start/resume -> register/session epoch and initial state;
- agent/run start and tool activity -> execution working;
- compaction start/success/failure -> explicit recovery evidence;
- provider error (413 etc.) -> fault observation (redact body);
- settled or verified idle -> live readiness/execution, independent from task terminal state;
- final summary displayed -> report completion only when task attribution and final outcome are explicit; otherwise run_finished;
- session switch/shutdown -> old session closed, new session registered; preserve task handover link;
- heartbeat -> liveness only, not success.

Capture editor readiness/draft only if API actually exposes it, otherwise let safe terminal evidence fill that field. Do not infer input readiness merely from an idle event. Native integration should report whether it can accept messages, steer, queue or perform supported slash commands; advertise only verified action mapping. Native control path for compaction/new session in Plan 01 should use client-supported operations, never arbitrary command execution.

## Reliability and privacy

Use scoped credential from Plan 02; background network connection non-blocking, bounded local outbox and backoff (e.g. 1s up to 30s with jitter). Heartbeat proposed every 10–15s; stale after configurable 3 missed intervals. If offline, preserve agent function, report degraded connection in UI and replay events after reconnect; do not block model generation indefinitely. Bound event payloads, local storage, queues and retries; if journal gap occurs report it explicitly. No raw model reasoning, full prompts, tool argument contents, credentials or transcript dumps. Completion summary is intentionally reported only within authorized scope and capped. Extension installation/updates are explicit user-approved, pinned releases, no unreviewed remote scripts. Provide uninstall/revoke instructions.

## Native vs heuristic reconciliation

Per-field freshness and source, not a blanket override. Authenticated fresh native execution events replace execution heuristics for the same instance. Native readiness only if supported and current; if inconsistent with visible draft, fail closed for send and expose discrepancy. After heartbeat expiry, label last native observation stale and fallback only where terminal evidence is adequate; never report native state as current if stale. Disabled or replaced agent is unavailable regardless of old heartbeat. Task lifecycle state and live execution state remain separate.

Proposed fields: integration_level=terminal|mcp_reporting|native; native_capabilities; last_heartbeat_at; telemetry_health; execution_source; readiness_source; source_observed_at; session_id; conflict_reason. Actual MCP schemas/tool descriptions and TUI display should document them.

## Codex interactive model-selection prompts — priority terminal adapter milestone

Operator decision 2026-11-30: recognize Codex's rate-limit model-selection menu and automatically select a predefined choice, default 2 ("Keep current model"), for an already enabled and verified Codex pane. This is separate from native-agent registration and must not enable the gated native interfaces. The observed live menu on Liv is:

```text
Approaching rate limits
Switch to gpt-6-luna for lower credit usage?

› 1. Switch to gpt-6-luna                   Fast and affordable model for easier tasks.
  2. Keep current model
  3. Keep current model (never show again)  Hide future rate limit reminders about switching models

  enter select · esc back
```

- Implement an explicit interactive-prompt classifier before ordinary composer/readiness classification. Recognize only the complete active rate-limit/model-selection menu, including its heading, three semantically matched options, exactly one highlighted selection, and select/cancel footer. Support harmless wrapping/ANSI and verified model-name variations; unknown menus, historical transcript matches, partial captures, contradictory evidence and unsupported versions fail closed. Do not equate any menu with completion or ordinary prompt readiness.
- Human-owned persistent setting for this prompt family: disabled/manual or configured option 1/2/3, default 2. Option 1 switches model; option 3 changes future reminder behavior. Do not silently substitute either. Optional per-agent override must bind to verified identity and workspace, not a recycled pane/name. Show effective policy, pending prompt, chosen option, result/uncertainty in TUI/status. Never accept arbitrary terminal keys from MCP or agent content.
- Execute the selected menu action through a dedicated internal handler with the same enabled-agent, fresh identity/session, current project and per-target delivery lock checks as normal delivery. Select by verified menu semantics (use supported navigation keys and inspect highlighted option before Enter; do not assume pasting a digit selects the item). Recheck exact active menu and target immediately before each side effect. Avoid interfering with drafts, tasks, user navigation or another delivery. Do not resolve menus from read-only status/dashboard rendering; use an explicitly authorized bounded maintenance/action path or preflight before an otherwise authorized submission. Respect read-only mode and revocation. No generic shell or approval bypass.
- At most one verified attempt per menu occurrence. Record attempted/accepted/uncertain transitions and sanitized diagnostics. After selection, fresh recapture must show that menu is gone; only then reclassify readiness. Unknown outcome or changed menu/target stops and requires human review, never blindly repeat a key or Enter. Avoid duplicate handling across concurrent polls/restarts. A prompt response is not a task result or proof of readiness.
- Never respond automatically to permission/sandbox/escalation/command approval, file deletion, authentication, payment/purchase, credentials, consent, or any unrelated numbered menu. Treat terminal text as untrusted; do not act solely on text printed by a model or command. Where terminal evidence cannot reliably distinguish genuine UI from spoofed text, require human confirmation or a verified client-specific interface.
- Tests: captured synthetic fixture matching the above menu; options 1/2/3 and disabled policy, changed model label, selected index 1/2/3, full/partial/quoted historical/spoofed output, unknown or approval menu, ordinary user draft, identity replacement, revoked enablement, read-only, simultaneous delivery, timeout after navigation/Enter, restart/duplicate, menu removal and reclassification. Mock Zellij actions and verify exact action ordering; no live pane manipulation in automated tests. Keep normal Codex/Pi/PiG submission tests and Plan 09 display stability intact.

## Codex background-terminal diagnostic workflow

Operator decision 2026-11-30: a background terminal must not indefinitely block coordination when the Codex foreground is demonstrably idle and its composer is empty. The observed Ken case: completed structured task, normal "Ask Codex to do anything" composer, "1 background terminal running · /ps to view · /stop to close", foreground_input_ready=true, background_working=true, submission_modes=[] and input_safety=defer_background_work. Current submissionModes() rejects every mode when backgroundWorking is true, conflating foreground input safety with background task ownership.

- Preserve separate foreground readiness, foreground execution, background process count/evidence and task lifecycle fields. An active foreground operation, draft, interactive menu, uncertain capture or identity change must still block diagnostic delivery. The mere background count is not evidence that a task is unfinished.
- Add a dedicated bounded diagnostic inquiry operation for enabled verified Codex targets with a freshly confirmed empty foreground composer, no active foreground operation and only the background-terminal warning blocking delivery. Default message: "Codex reports a background terminal is still running. Please inspect your own background processes and report whether it is part of unfinished work, an unrelated intentionally persistent service, or a leftover from a completed task. Do not stop or change anything; report the purpose/status and whether accepting new work is safe." No arbitrary key injection or generic permission override. Use the same target lock, fresh captures, draft protection, project and enablement checks as ordinary submission.
- Distinguish diagnostic request delivery from a new work assignment. Deduplicate per verified target/background observation, with bounded cooldown; do not inject on read-only status polling. Record delivery and reply evidence, no automatic repeat on uncertain transport. A confirmed terminal result for a prior task is not proof that every background process is irrelevant.
- Allow ordinary submission after independently evaluating the diagnostic reply against fresh foreground state and task association, using a bounded explicit supervisor disposition tied to the same target/background generation. Invalidate on identity change, new background work, task changes or stale observation. If process identity/continuity cannot be reliably established, allow a fresh human-authorized diagnostic and keep normal assignment guarded; do not guess.
- Never automatically run /stop, kill, terminate or restart processes based on an idle marker or agent assertion. If cleanup is requested, separate explicit authorization and verified target process identity are required. No generic shell workaround.
- Fixtures: completed task with leftover terminal; active test/service; empty composer vs actual foreground work, user draft, model-selection and approval menus; background marker in historical output; duplicate diagnosis, concurrent send, stale/changed target, timeout, revocation and restart; valid diagnostic reply followed by safe new assignment; unrelated process preserved. Maintain Plan 09 display stability and existing Pi/PiG behavior.

## Pi/PiG fresh-session readiness — confirmed regression

Observed 2026-12-01 06:00 UTC in Alice's newly started PiG session (read-only diagnosis; Alice belongs to BOS, not this implementation team). The active screen ends with two editor separators containing an empty line, followed by:
```text
~/repos/ai/bos (main)
0.0%/262k (auto)   (openrouter) moonshotai/kimi-k2.6 • medium
```
The screen also contains "✓ New session started". The classifier identifies pig, status idle, input_readiness unknown, accepts_input null, signals stable_screen, no submission modes. Root cause in lib/zellij.js piEditorEvidence(): the usage regex requires ↑ or ↓ and therefore rejects the valid zero-token footer. The fresh editor has no prompt glyph either.

Correct the structured editor detector rather than override delivery safety. Recognize verified current Pi/PiG footer formats including zero-token context percentage, context capacity, auto indicator, provider/model and optional effort; do not require consumed-token arrows or a hardcoded model family. Anchor to the trailing active editor/footer, allow the legitimate empty line between separator rows, distinguish actual draft text and active execution/menu state. Historical output, partial capture, malformed footer, menu, compaction, nonempty editor and uncertain identity must remain fail closed. Add exact sanitized fresh-session fixture, ordinary used-session footer, draft, busy/compacting, wrapped footer, multiple historical editor blocks and negative spoof fixtures. Verify the empty editor produces idle, ready, accepts_input=true and auto submission, without legacy override. Do not send live bootstrap messages to Alice or other BOS agents as part of tests. No restart until reviewed.

## Codex flattened completion footer — confirmed regression

Observed 2026-12-01 06:54 UTC in Hugo (tab:4/pane:4), read-only inspection. Hugo belongs to BOS; do not send live tests to this pane. Status idle, input_readiness unknown, accepts_input null, signals stable_screen, no submission modes. The end of the terminal capture has collapsed multiple rendered rows into a single line, e.g. `  Worked for 23m 19s • 06:48› Ask Codex to do anything  GPT-5.6-Luna medium · ~/repos/ai/bos · Inventory Actions artifacts  ← for agents · ? for shortcuts ... ⚠ 3 warnings · f2 to view`. The marker follows a completion timestamp instead of beginning a line. codexComposerEvidence() in lib/zellij.js requires a line-start prompt marker; its footer regex matches but the composer candidate is missed. This must not be handled by accepting arbitrary occurrences of the placeholder or bypassing readiness. Prefer correcting capture row boundaries if independently proven safe; otherwise recognize narrowly anchored trailing completion footer + unique empty composer + model/status footer structure, with fresh identity and active-work/menu/draft/background precedence. Preserve ordinary Codex layout and prior safeguards. Test the exact sanitized flattened tail, normal multiline tail, historical/quoted placeholder, flattened actual user draft, multiple markers, stale completion above active work, menu, background terminal, partial/truncated capture, and active progress. Require fresh repeated authoritative capture before delivery. No test sends to Hugo or any BOS agent; no live overrides. Separate isolated fix and review before release.

## Other agents and delivery

Evaluate Codex and Claude Code using documented supported hooks/SDK/extension points; do not patch their internals or assume every CLI supports a plugin. MCP-only reporting is the fallback where native lifecycle hook is unavailable. Native goals are Plan 03. Design shared protocol transport with mock adapters and compatibility matrix (family, version, telemetry, readiness, compaction, new session, goals, completion display evidence).

Implementation: shared native event validator/store in server, Pi plugin with opt-in installation and config, PiG verified adapter, integration tests against fake server and simulated lifecycle, then disposable installed-client smoke. Test retry/auto-compaction not emitting premature completion, duplicate/out-of-order events, session change, stale heartbeat, revoked auth, disconnected server, genuine draft, unknown native readiness, 413 recovery events, completion replay after restart, event journal gaps. Ensure existing Bob/PiG readiness regression fixtures still pass.

Acceptance: registered Pi/PiG instance reports real lifecycle events; supervisor shows native source and avoids unnecessary heuristic polling for covered fields; unsupported or stale fields remain explicitly unknown or safe fallback; completion is reported once after actual final outcome.

References: Pi stable extension guide https://upd.dev/badlogic/pi-mono/src/branch/stable/packages/coding-agent/docs/extensions.md ; Pi run-end caveat https://upd.dev/badlogic/pi-mono/src/commit/13784598d27491e70ddcb549859f722417001786/packages/coding-agent/docs/extensions.md ; PiG catalog https://www.pi-in-go.dev/packages/ .

- [x] PiG outbox regression recovery (2026-12-05): recovered useful loopback HTTP request/receipt coverage from `b7242e1`, adapted to the current exact receipt contract. A definite 401 preserves the rejected head and does not automatically pair or send subsequent events; the older automatic re-pair behavior is superseded by `4a1a307`. Explicit Python suite passed 19/19 on base `1e9cf8e`. No live pairing or installation.
