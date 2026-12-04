# Easy MCP agent protocol

## Plan 02 agent onboarding and roles

The existing master token and OAuth access tokens remain supervisor
credentials. Agent and observer credentials are separate, role-scoped tokens
created only after an explicit loopback-admin pairing approval. Pairings are
single-use, project-scoped, optionally pane/observer-scoped, expire quickly,
and can be revoked immediately. Tokens are stored as hashes; they are never
written to logs, prompts, result files, or event payloads. New onboarding is
`terminal_only` by default. Easy MCP does not install packages, edit a client
configuration, enable outbound access, or restart an active client. The
dashboard/TUI exposes the policy and manual configuration guidance; native
client setup remains an approved human action.

MCP catalogs are filtered server-side by role. Unclassified tools, including
new mutation tools, are supervisor-only by default. Agent credentials see
only registration, heartbeat, own-task status/progress/completion, and own
assignment tools. Observer credentials see only the bounded read-only event
feed, with summaries/evidence redacted unless their explicit scope permits
them. Revocation is checked on every request.

Agent credentials are bound to the verified pane instance that was paired. If
the installed transport later proves that pane's process lifetime was
replaced, the bound credential is revoked — immediately at the next request
and also by the periodic reconciliation pass, which marks the registration
revoked in `agentOnboarding.registrations` so the operator surface never shows
a live registration for a dead instance. An expired, revoked or replaced
registration can never report to a new instance.

Agent adapters use a versioned manifest contract covering family, version
probe, transport/auth support, configuration scope, setup/reload guidance,
registration hook, and capabilities. The built-in manifests are deliberately
unverified hypotheses and return safe manual fallback instructions; they do
not claim that a particular Codex, Pi, PiG, or Claude version is installed.

Agent reports are durable journal events with server receipt timestamps,
server-assigned event IDs, cursors, bounded payloads, optional idempotency
keys, and monotonic per-session sequences. Replay reports gaps explicitly.
`run_finished`, idle, heartbeat, and status events never complete a task.
Only an explicit completion report is a completion assertion, and it remains
untrusted until independent supervisor verification. Observer feeds are
scoped and read-only.

This document defines the values exposed by `agent_status`, `list_agents`,
`send_agent_message`, `agent_message_status`, and the structured task tools.
The same definitions are included in the MCP tool descriptions and output
schemas so a client does not need to read this file. The text result remains
available for older MCP clients; newer clients may use `structuredContent`.

## Version and compatibility

The `get_capabilities.version` value is the Easy MCP application version, not
an agent protocol version. Additive fields, enum values, and output schemas
may be introduced in later versions. Consumers must preserve unknown fields
and treat an unknown enum as `unknown` rather than guessing. Always refresh
`tools/list` after reconnecting or after `notifications/tools/list_changed`.
Clients that do not understand `outputSchema` or `structuredContent` can use
the legacy text block and the definitions in tool descriptions.

The MCP `initialize.serverInfo.catalog_revision`, `tools/list` metadata field
`easy_mcp_catalog_revision`, and `get_capabilities.catalog_revision` identify
the advertised tool/schema catalog. The current server can push
`notifications/tools/list_changed` to connected legacy SSE sessions when human
settings change. Streamable HTTP has no server-push response channel in this
implementation, and no catalog revision can force a third-party connector to
discard a cached catalog; refresh `tools/list` after reconnecting or when the
revision changes.

## Safe local Git commits

`git_commit_preview`, `git_commit`, and `git_commit_status` are a separate
human-controlled capability, independent of Shell and agent onboarding. The
permission is off by default. Preview requires an explicit repository and
nonempty literal file list; commit is bound to the short-lived preview and
rechecks the branch, content, index, role, and permission. The implementation
uses a temporary index and compare-and-swap ref update, never pushes or runs
arbitrary Git commands, and refuses unsupported executable hooks, filters,
signing, external diff/textconv, fsmonitor, and uncertain repository states.
An ambiguous operation is reconciled with `git_commit_status`; it is never
retried automatically.

Corrective review guarantees: commit previews and operations are stored in the
bounded, private, atomically locked persistent store and are scoped to the
canonical project, repository identity, and authenticated principal.
Executable hooks, filters, normalization settings, and other uncertain Git
integrations are refused without exposing raw configuration lines. The
approved tree is independently checked for an exact parent/delta/content match
before the ref CAS, and selected ordinary-index entries are reconciled without
resetting or overwriting unrelated worktree changes. A pending or lost
operation is reported for reconciliation and is never automatically retried.

Agent registration identities are server-issued and credentials bind the
principal, role, project, registration instance, session, and approved terminal
target. Disabling an agent or losing target continuity revokes the registration
and pending pairing. Agent reports are limited to the assigned task/session;
when the lifecycle-authority gate is enabled, task terminal reports are
recorded once in the durable lifecycle record. Run-only completions are
separate `run_finished` evidence, conflicting terminal outcomes require
explicit resolution, and observer feeds redact both payload and top-level
display evidence. Production leaves task terminal reporting unavailable until
the result-file authority and report journal are reconciled by one durable
state machine.

## Agent identity and observation

An `agent_id` is `tab:<zellij-tab-id>/pane:<zellij-pane-id>`. It identifies a
currently enabled pane, not a process, title, tab name, or child-agent
session. Pane replacement invalidates the old identity. `list_agents` is
inventory only; use `agent_status` for runtime observations. Its legacy text
result is a JSON array; its MCP `structuredContent` is the object
`{"agents":[...]}` because structured MCP content is object-shaped.

Agent enablement is memory-only by default and resets to no enabled agents on
restart. Human opt-in (`rememberEnabledAgents` in the dashboard settings API
or `EASY_MCP_REMEMBER_ENABLED_AGENTS=1`) stores an exact session, agent ID, and
pane metadata fingerprint. Restoration requires all of those to match the
current observation; a missing, replaced, renamed, or session-changed pane is
never authorized from title/tab/pane reuse. Revocation clears the remembered
grant. There is no automatic authorization when the opt-in is absent.
`get_capabilities.agent_enablement_policy` reports `memory_only` or
`remembered_opt_in` for clients that need to explain this behavior.

`observed_at` is the local capture time in ISO-8601 UTC. `signals` are named
heuristic evidence such as `pi_structured_editor`, `pi_empty_editor`,
`active_work_footer`, `user_draft_present`, or `explicit_compaction_text`;
they are not guarantees. `confidence` is a bounded heuristic-strength score
from 0 to 1, not a statistical probability and not a success probability.
The screen is a finite visible viewport; historical scrollback is not treated
as current execution state.

## `agent_status` values

| Field/value | Meaning and consumer action |
| --- | --- |
| `status=working` | Current viewport shows generation, tool work, progress, or a changing active UI. Work status does not by itself mean input is impossible. |
| `status=waiting_for_input` | A recognized prompt is visible and no conflicting active/background evidence was found. |
| `status=compacting_context` | Explicit compaction/summarization evidence is visible. Do not submit. |
| `status=idle` | A recognized adapter UI is stable. It is not a blanket readiness claim; inspect `input_readiness`. |
| `status=exited` | Zellij reports the pane exited/held. Do not submit. |
| `status=unavailable` | The pane cannot be observed or screen capture failed. Do not submit without an explicit override. |
| `status=unknown` | Evidence is insufficient or generic. Do not guess. |
| `input_readiness=ready` | The adapter sees an empty safe prompt/editor. Submission may be possible only for a listed `submission_modes` value. |
| `input_readiness=draft_present` | User text is visible in the editor. Easy MCP refuses to overwrite it, including with `allow_interrupt`. |
| `input_readiness=not_ready` | The UI is compacting or otherwise not accepting a safe submission. |
| `input_readiness=unknown` | The terminal may accept bytes, but the application semantics are not established. |
| `input_safety=safe_to_prompt` | A listed non-disruptive mode may be used, subject to target/concurrency/permission checks. |
| `input_safety=defer_background_work` | A prompt may coexist with background work. Defer unless the human explicitly authorizes the legacy override. |
| `input_safety=requires_explicit_interrupt` | The only evidence is an interruptible active UI; ordinary automatic delivery is refused. |
| `input_safety=unknown` | No safe action is established. |
| `accepts_input` | Nullable compatibility summary. `true` means the terminal/editor appears able to receive input; it does not mean Enter will queue, steer, or execute it. |
| `foreground_input_ready` | Nullable compatibility summary for a visible foreground editor/prompt. It is not proof of an application-level queue. |
| `background_working` | Nullable/boolean evidence that background terminals/jobs are active. |
| `draft_present` | Boolean guard. If true, delivery is refused to avoid destroying user text. |

Pi/PiG has no conventional `›`/`❯` prompt in the observed UI. The adapter
recognizes the structural pair of horizontal separator rows, the editor
region, a project branch footer, and a model/usage footer. An empty editor can
therefore be `idle` plus `input_readiness=ready`; a nonempty editor is
`draft_present`. This does not make every generic idle screen ready.

## Submission modes

`submission_modes` is the authoritative per-observation allowlist:

| Mode | Meaning |
| --- | --- |
| `auto` | Choose the adapter’s verified non-disruptive start/steer action. This is the default. It never secretly sends an interrupt key. |
| `steer` | Send guidance to a supported active editor without treating it as a new structured task. Currently advertised only for Codex when working input is visible. |
| `queue` | Intended for an application-specific queue action. Not advertised: the current harness has no verified mapping from Zellij actions to this semantic. |
| `interrupt` | Intended for an explicit interrupt-and-submit action. Not advertised: the current harness does not implement or verify that key sequence. |

The harness performs two distinct terminal actions: paste/type the temporary
file instruction, then write Enter (`13`). A submitted transport proves only
that these actions completed. It does not prove that the agent read the file,
queued, steered, interrupted, or completed anything. The installed Codex CLI
has a `queue` command, but this server does not invoke that command against a
pane and therefore does not advertise `queue`.

`allow_interrupt` remains a backward-compatible explicit legacy override. It
can permit the old send path while evidence is active/uncertain, but it is not
inferred, does not send Ctrl-C, and is never a reason to overwrite a visible
draft. Prefer a mode returned by `agent_status`.

## Delivery states

`send_agent_message` returns a request ID, selected mode, semantic label, and
`delivery_state=submitted` only after Zellij accepts paste and Enter. The
read-only status tool may report:

| State | Meaning |
| --- | --- |
| `submitted` | Transport actions completed; no agent-consumption claim. |
| `acknowledged` | Reserved compatibility value; this transport does not currently establish it. |
| `unknown` | Transport happened but consumption cannot be proven. |
| `target_unavailable` | The enabled pane is gone or no longer accessible. |
| `target_replaced` | The same logical location now has a different tab/pane identity. |

The temporary file is private, unique, retained for up to one hour, and
cleaned as stale files are encountered. Delivery is serialized per agent and
failed sends are not automatically retried.

`agent_message_status` keeps confirmed transport separate from fresh target
availability. `availability=temporarily_missing` means a bounded pane snapshot
was empty or incomplete and is not evidence of replacement; only a complete
same-tab observation with a different `tab:<id>/pane:<id>` signature reports
`target_replaced`. Each availability observation includes a reason, confidence,
and timestamp. Sending still fails closed when the target or readiness is
uncertain.

## Structured task lifecycle

`agent_task` is separate work attribution, not a generic continuation of an
existing conversation. It gives the agent a task ID and requires a result
file. The monotonic lifecycle is:

Result contract version 2 separates server-owned lifecycle observation from an
agent's optional event-time claim. The generated instruction includes the
exact server `server_submitted_at` value, but agents must not copy it as an
acknowledgement time. When an event time is known, agents must use the actual
UTC clock, for example `new Date().toISOString()`; they must never guess,
backdate, or invent one. They may omit `timestamps` when the actual event time
is unknown. The server records `server_observed_at` and reports
`event_time_status=unknown` rather than silently repairing a missing claim.

Invalid, future, before-submission, out-of-order, or regressed claims are
retained as `timestamp_diagnostics` and do not become server event times. ISO
strings and numeric seconds/milliseconds are accepted only with explicit
precision metadata; normalization is recorded, not hidden. These diagnostics
are separate from result-file observation evidence, and transport never proves
execution. Historical version-1 results remain readable: their timestamps are
treated as optional unverified claims, so old tasks are not lost merely because
an agent guessed a clock value.

```text
submitted -> acknowledged -> running -> completed
                                      -> failed
                                      -> cancelled
```

Intermediate states may be skipped. A terminal state is immutable. Missing,
malformed, oversized, unsafe, or identity-invalid result files do not complete
a task; they are reported as `unknown` or preserve the last accepted snapshot.
A valid lifecycle state with an invalid timestamp claim may still be observed,
but the claim remains diagnosed and untrusted. `agent_task_result` returns
only an explicit terminal agent result. Agent summaries, errors, timestamps,
and artifact paths are untrusted; artifacts are sanitized project-relative
paths.

If the original enabled agent corrects its own result file, it may call
`agent_task_correct`. This re-observes the same task-bound file, preserves the
original timestamp diagnostics in `timestamp_corrections`, and cannot resend,
re-execute, change an accepted lifecycle state, or set supervisor verification.
The target must still be enabled and project-authorized. This is a metadata
correction flow, not a retry mechanism.

The registry is private, atomically replaced and fsynced, bounded to recent
tasks, and recovered from corruption. Tasks are bound to the canonical project
root and original Zellij target identity. Project switching, disabled targets,
and pane replacement block access. The server and agents commonly share one
Unix account, so this is application-level binding rather than OS privilege
isolation.

When a pre-persistence server left a valid result file but no registry record,
a later server may migrate that exact UUID as `legacy-unknown`. The agent,
pane, request, and artifact scope remain unknown; legacy artifacts are
discarded rather than reinterpreted. A task with no result file cannot be
reconstructed after an in-memory-only server restart.

`agent_task_verify` is independent supervisor evidence. Its outcome is only
`verified` or `rejected`, and it records evidence, timestamp, scope, canonical
project root, and target signature. An agent result cannot set verification;
verification never changes the agent lifecycle.

`agent_task_status` is the unified recovery surface. In addition to the
monotonic `state`, it may return `delivery` (durable preparation, paste/Enter
transport, or `unknown` after an ambiguous failure), `instruction_consumption`
(`unknown` or an observed result-file state), `agent_state`, `availability`,
and `readiness`. Every observation has an `observed_at` timestamp and a
reason/source where applicable. A file access time is never treated as an
acknowledgement. `availability` and `readiness` are fresh best-effort terminal
observations and may be `unknown`, `unavailable`, or timeout-like when the pane
cannot be observed. The client must not inspect the private instruction or
result files and must not resend after an ambiguous transport result.

Task identity and authorization scope are persisted before paste/Enter. A
server restart can therefore recover a task as submitted or unknown without
re-executing it. Standalone message delivery records are also persisted with
bounded retention. Legacy result files without trustworthy project, agent,
request, and pane provenance are exposed only as a redacted diagnostic;
their result content and artifacts cannot be retrieved or verified by assuming
the caller's current project.

Task and standalone delivery metadata is stored beneath the private Easy MCP
storage root (`EASY_MCP_AGENT_STORAGE_DIR` can select an isolated root for
tests). Writes use a private directory, ownership checks, an exclusive lock,
atomic replacement, and directory fsync where supported. Lock contention,
ownership failures, malformed/oversized records, and capacity exhaustion fail
closed; active or uncertain records are not evicted to make room. Older task
registries are read for authorized records while existing in-flight result
paths are preserved.

On upgrade, stop the old server before starting the new one. The first new
startup reads server-owned records from `/tmp/easy-mcp-agent-tasks/registry.json`
and the old `~/.easy-mcp/agent-deliveries.json`, validates task UUID/result-path
binding, and merges them into the private storage root without allowing a stale
legacy record to overwrite a newer record. Authorized in-flight tasks may
continue writing their exact bound legacy result path. A result path with a
wrong UUID, symlink, malformed content, missing file, or untrusted provenance
remains unavailable rather than being reinterpreted. If historical delivery
metadata is absent, task status explicitly reports transport as unknown; the
server does not fabricate or replay it.

The metadata lock records its owner and can recover a lock left by a dead
process. Registry and delivery updates use a locked read-modify-write with
atomic replacement and fsync. Active and uncertain records are retained when
bounded retention is reached; new work is refused if capacity cannot be
reclaimed safely. `EASY_MCP_LEGACY_TASK_ROOT` and
`EASY_MCP_LEGACY_DELIVERY_FILE` are test-isolation overrides for the historical
locations and should not normally be set in production.

`agent_task` and `send_agent_message` accept an optional project/agent-scoped
`correlation_key`. The key is bound to the payload and target before terminal
side effects. Repeating the same key with the same payload returns the durable
record without resending; a different payload is rejected. Retained records
are bounded and expiry/capacity may prevent reuse after cleanup.

## Capability and permission semantics

`get_capabilities` distinguishes `discoverable_tools` (shown by `tools/list`)
from `callable_tools` (expected to pass current gates). Reasons are:
`disabled_by_user`, `hidden_by_folder_jail`, `read_only`, `shell_disabled`,
`zellij_unavailable`, and `no_enabled_agents`. A capability report is a
snapshot, not a reservation; settings or pane identity can change before a
call. Read-only mode blocks writes and shell-like tools, shell-disabled blocks
shell tools, and the folder jail constrains paths but is not an OS sandbox.
The MCP server and agent panes retain the server Unix user’s permissions.

Native agent/observer pairing, registration, role-scoped credential
authentication, reporting, and event-feed interfaces are currently hard-disabled
at the HTTP and MCP dispatch boundaries. `native_agent_interfaces_supported`
must be exactly `true` before those interfaces can appear in the catalog or
execute; a missing or false value is unavailable and is reported as
`native_agent_interfaces_unavailable`. Legacy supervisor/master/OAuth access
and legacy terminal delivery tools remain separate and available under their
existing gates.

Two corrective-review gates are intentionally unavailable in production.
`git_commit_transaction_unavailable` keeps local Git mutation off until
recovery is proven for concurrent ref and ordinary-index changes; preview and
status remain read-only. `agent_task_reporting_unavailable` keeps agent task
terminal reporting off until one durable lifecycle authority can reconcile
report events with the authoritative result file and task state. These are
capability reasons, not transient errors, and must not be bypassed by exposing
an unsafe fallback. Isolated tests may opt into the supported engine only to
exercise deterministic reconciliation behavior.
