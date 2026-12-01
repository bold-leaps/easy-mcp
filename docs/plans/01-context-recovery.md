# Plan 01 — Pi/PiG context exhaustion and 413 recovery

## Problem and scope

The observed failure is HTTP 413 Request Entity Too Large, with an nginx HTML response (nginx/1.24.0 Ubuntu in the provided example). It may occur when automatic compaction is disabled or fails; a proxy request-body limit or oversized attachment/tool schema may also produce 413. Do not diagnose all 413s as token-context exhaustion. Recovery must preserve existing work, avoid repeated failing requests and avoid discarding a session without a usable handover.

Start with Pi and PiG (actual installed versions to verify). Keep other adapters unsupported until tested. Current Zellij adapter uses a visible viewport and readiness heuristics; the existing file-backed send path is not a slash-command dispatcher.

## Detection and policy

Add structured fault observations, not a new task terminal status. Suggested fields: fault_id, category=request_too_large, http_status=413, source (native provider event, native compaction failure, terminal evidence), observed_at, adapter, session/target binding, active_task_id, confidence, retryability, recovery_actions, and last_known_state. Match the actual provider error or a narrowly scoped active error footer; never treat a historical HTML snippet, quoted example, or tool output as an active fault. Redact response bodies and credentials.

Read configured context budget, actual usage, auto-compaction state, and provider limits only where supported. Record unknown otherwise. Offer a check of proxy/body-size configuration to the operator, not an automatic proxy modification.

Proposed settings: context_recovery_mode=off|suggest|automatic_compact|automatic_handover (default suggest); compact_attempts=1; max_recovery_attempts_per_session=2; configurable observation timeout (e.g. 120s) and cooldown (e.g. 60s); handover retention 24h or until consumed, with protected active references. These are proposed defaults, not existing settings. Enabling automatic new-session recovery requires explicit human policy consent. Never automate through a genuine draft or unverified target. No hidden interrupt.

## Recovery state machine

`detected -> diagnosed -> compact_requested -> compacting -> compact_succeeded | compact_failed | compact_unknown`

Successful compaction means native event or adapter-verified result plus safe current readiness, not simply Enter accepted. If success, resume only the interrupted continuation with a known task/request ID and explicit agent continuation signal; never resend an entire implementation assignment blindly. If compaction fails due to 413 or context overflow, move to `handover_required`. If result unknown, observe/reconcile, then request manual action; do not loop. If user declines, leave session intact.

`handover_required -> handover_requested -> handover_ready -> new_session_requested -> new_session_confirmed -> bootstrap_requested -> bootstrap_acknowledged -> recovered`

Any stage may become blocked, failed, uncertain or cancelled, preserving the original session/task and recovery record. Only native or explicit verified evidence advances destructive boundaries. Bind recovery_id, original session and task, target, attempt count, reason, action journal, and idempotency key durably before actions. A server restart resumes observation, not commands.

## Compact action

Introduce dedicated adapter operations, e.g. supervisor `agent_recover_context` and read-only `agent_recovery_status`. The compact operation sends the literal `/compact` via a verified native command path or a dedicated terminal command path, not through a prompt file containing that command. Check current identity and empty input immediately before paste/Enter; serialize with task/goal sends. Verify client support first; no arbitrary slash-command forwarding.

Prefer a native extension compaction API or client-native command when available. Detect start, success, failure and cancellation explicitly. If a timeout occurs after delivery, record uncertain outcome and do not retry automatically. Continue a task only when safe readiness and session continuity are established.

## Handover creation

Ask the agent to produce a compact handover file if it can still make a model request. Do not assume it can: a completely full context can reject even the handover request. Native integration should maintain a rolling checkpoint outside the model context (bounded, redact secrets), or synthesize a deterministic handover from already recorded task instructions, prior summaries, current worktree/commit references and explicit progress events, with unknown sections marked. Only access sources already authorized by the user; no unrestricted transcript scrape. If the checkpoint is insufficient, stop and ask the human. Do not invent progress.

Private server-managed temporary directory, owner-only permissions, exact recovery/session binding, bounded size (suggest 64 KiB), atomic writes, no symlinks, expiry, SHA-256 integrity check. Agent receives only its own authorized handover path/opaque handle. Suggested Markdown sections: task ID and objective, project/worktree/branch, completed work and evidence, current changes, pending work, tests and failures, constraints, next safe action, unresolved questions, related artifacts. Keep secrets and large transcript dumps out; use project-relative paths and commit references. Include provenance for any deterministic checkpoint. Keep original session resumable where client supports it.

## New session and bootstrap

Require valid handover and authorization before `/new`. If unsupported or a confirmation dialog appears, stop for the human rather than blindly answering. Verify session transition (native old/new IDs preferred) and ready editor; a new session does not imply work is complete. Submit a bounded bootstrap instruction to load the verified handover, preserve original task ID and report explicit continuation acknowledgement. New session registration/rebinding must not inherit unrelated privileges. Record the continuation link and retire old recovery actions, not the underlying task. Never recreate the agent process, reset Git, or clean worktree as recovery. Retain the handover until acknowledgement plus retention.

## Integration and tests

Change `lib/zellij.js` adapter interface, add recovery controller/store, add schemas in `lib/agent-protocol.js` and gated tools in `lib/tools.js`, expose TUI fault/recovery status. Native events from Plan 04 replace guesses. Log fault IDs, stage transitions, durations and reason codes, never raw response bodies. Unit fixtures: actual 413 HTML, historical quote, stale viewport, proxy 413 with small context, active draft, auto-compaction success/failure/unknown, handover impossible, corrupt/missing file, wrong session, partial command delivery, process restart, duplicate recovery request, human cancel, successful /new bootstrap. Integration: fake provider responds 413 then accepts compaction; separate case where compaction fails and checkpoint supports fresh session. Manual smoke with disposable Pi/PiG sessions and no real repository mutations.

Acceptance: compact is attempted first when authorized and supported; new session only after verified recoverable handover; no duplicate work, no data loss, no false completion, no automatic retries after ambiguity.

## References to verify against installed version

- Pi extension events and session/compaction hooks: https://upd.dev/badlogic/pi-mono/src/branch/stable/packages/coding-agent/docs/extensions.md
- PiG package ecosystem: https://www.pi-in-go.dev/packages/
