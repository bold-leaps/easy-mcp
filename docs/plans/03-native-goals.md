# Plan 03 — native agent goals and direct bounded delivery

## Objective

Expose goal operations for agents that support native goals. Send goal text directly through the client's supported mechanism, not the existing file-backed instruction prompt. Preserve the native goal lifecycle and allow the supervisor to observe it. Start with Codex only after verifying the installed version and feature availability. Do not assume Pi/PiG supports an equivalent goal primitive.

## Capability negotiation

Adapter declares goal support, API/action surface, max input size, allowed operations, active goal state, session binding, ability to observe acknowledgement and whether direct single-line or multiline text is supported. Expose via agent capabilities and goal status; unsupported or uncertain capability is explicit. Native plugin/API preferred; verified literal slash-command adapter as fallback. Codex documentation describes goals and /goal; exact syntax and feature flags must be verified against local version. Do not invent pause/resume syntax or treat ordinary prompt as a goal.

## Proposed MCP tools

- agent_goal_set(agent_id, goal_text, correlation_key?, expected_goal_id?, replace=false): creates a native goal, returns goal_id, request_id, transport evidence, native acknowledgement state, effective limits.
- agent_goal_status(agent_id, goal_id?): read-only current native goal and its evidence, last observation, task link if explicitly established.
- agent_goal_control(agent_id, goal_id, action, expected_revision?): pause/resume/clear only when verified supported and authorized; clear and replacement are destructive operations requiring explicit intent.

A goal is not a structured task. Task and goal IDs may be linked only explicitly; native goal reached, paused, budget exhausted, failed, cleared and cancelled are separate from agent task result and independent supervisor verification.

## Direct input policy

Proposed settings: goal_max_chars=1000 (Unicode code points), goal_max_bytes=4096, per-adapter native cap; effective limit is minimum of configured and verified native constraints. Both values configurable via TUI/config; bounded hard ceiling to avoid unsafe terminal pastes; report limits before submission. Never truncate silently. Validate actual UTF-8 bytes, reject NUL, ESC, other terminal control characters and disallowed newline characters. For a terminal-only slash command, accept single-line text and reject any newline or carriage return so a goal cannot introduce a second command. For verified native API with multiline support, pass structured text as data. Preserve literal text, no shell interpolation, no file indirection, no automatic rewriting of goal. No arbitrary slash-command API.

Use per-agent send lock and fresh target/readiness/draft check; do not interfere with an active goal or queued input. If existing goal differs, refuse unless explicit replace and expected identity/revision match. Replacing/clearing may stop active work; show consequence before action. If native adapter allows goal steering during work, advertise verified semantics only. Persist intended direct action and correlation key before transport; on ambiguity observe native goal state and do not resend. Log byte count, IDs and outcome, not goal text by default.

## Lifecycle evidence

Track goal requested, transport submitted, acknowledged, active, paused, achieved, budget_limited, blocked, failed, cleared, unknown. Server cannot infer achieved from idle terminal or a completed turn. Use native event if available, otherwise adapter-confirmed UI evidence with source/confidence. Current goal status and historical goal event remain separate. Link to Plan 02 event journal and Plan 04 native integration; browser notifications should not equate any goal event with verified task completion.

## Implementation steps

1. Add goal capability and protocol schema, mock native API and terminal adapter contract.
2. Implement direct safe action path in separate module using existing Zellij locks/readiness; avoid routing through write-file prompt transport.
3. Add durable request/correlation tracking and goal observations; wire MCP tools and TUI limits/active goal display.
4. Add native adapter integration when tested; fallback unsupported rather than guesses.
5. Document exact supported client/version and configuration.

Tests: supported/unsupported client, Unicode and byte limits, zero length, exact limit, over limit, newlines/control characters, literal shell metacharacters treated as data, direct path never creates instruction file, active draft/refusal, concurrent sends, target replaced, duplicate correlation, conflicting payload, lost response, goal replacement approval, observed native goal progression, pause/resume/clear when supported, task/goal distinction. Disposable Codex session manual smoke with harmless goal and no repository mutations.

Acceptance: supervisor sets a valid native goal directly and can observe its state; no generic command injection, no silent replacement or truncation, no inferred task completion.

Reference: OpenAI Codex goals guide https://developers.openai.com/cookbook/examples/codex/using_goals_in_codex and developer commands https://learn.chatgpt.com/docs/developer-commands?surface=cli .
