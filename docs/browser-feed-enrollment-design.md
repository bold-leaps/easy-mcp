# Browser feed future-task enrollment design

Status: design-only and fail-closed at `05262b3`. This document records the
smallest future capability that could safely extend the browser completion feed
from exact task IDs to future tasks. It is not authorization to enable the
capability, change live settings, or infer identity from a Zellij pane.

## Blocking prerequisite

Enrollment requires a server-verified, process-continuous target identity. The
current Zellij adapter exposes a fingerprint containing session, pane,
command, cwd, and title. Those values can change during one process and can be
reused by a replacement process. A pane number, title, or matching mutable
fingerprint therefore cannot authorize future work. Until a native registration
or equivalent server-issued process identity supplies authenticated continuity
and a monotonic session generation, `agent_bindings` remain rejected and the
live feed remains exact-task-only.

The prerequisite capability must prove all of the following:

1. The target registered through an explicit, local-admin-approved pairing.
2. The server assigned an immutable agent-instance identity and a current
   session generation; the credential is bound to that identity and workspace.
3. Every reconnect, heartbeat, task submission, and lifecycle event proves the
   same instance and generation, with replay and old-generation rejection.
4. Replacement, revocation, disablement, workspace change, or uncertain
   inventory makes the grant unusable until explicit reauthorization.

## Durable contract

An enrollment grant is a server-owned record, never a browser preference or a
caller-supplied binding. Its bounded record is:

```json
{
  "grant_id": "grant-...",
  "server_id": "...",
  "workspace_id": "...",
  "agent_instance_id": "...",
  "session_generation": 7,
  "scope": {"future_tasks": true, "max_active_tasks": 1},
  "created_at": "...",
  "expires_at": "...",
  "revoked_at": null,
  "revocation_reason": null,
  "audit_receipt": "..."
}
```

The grant must be private, versioned, size-bounded, atomically updated, and
retained with a revocation tombstone long enough to defeat stale replay. It
must not contain credentials, prompt text, terminal screen data, or mutable
pane display fields. The audit receipt records who approved it and the exact
verified target identity, not a screenshot or a title.

## Required operation sequence

1. A local administrator selects a freshly verified registered target and
   explicitly approves future-task monitoring for one server/workspace. The
   browser observer credential cannot create, extend, or rebind a grant.
2. Under one authorization/store transaction, validate server and workspace,
   grant status, expiry, revocation, target instance, session generation,
   current policy, and capacity. Allocate the task UUID and immutable
   `task_grant_id`/grant snapshot in that same transaction before delivery.
3. Deliver the task only after the durable record commits. A delivery failure
   leaves a recorded task outcome, never an unbound future enrollment.
4. Every completion event and browser subscription is scoped from the immutable
   task/grant record, not from a later pane lookup. Later grant revocation
   denies new tasks but does not rewrite the history of already-created tasks.
5. On expiry, revocation, generation change, malformed storage, concurrency
   conflict, or uncertain target inventory, reject with a stable capability
   reason and tell the operator to reauthorize or use an exact task UUID.

The transaction must be idempotent for a caller correlation key bound to the
complete grant, workspace, target generation, and task request. A retry cannot
create a second task or attach a task from another workspace. Concurrent grant
revocation and task creation must resolve under the same lock/revision check;
the losing operation fails closed.

## Negative fixtures and release gates

`test/fixtures/browser-enrollment-negative.json` is the executable inventory of
cases that must remain blocked until the prerequisite exists. It covers
binding-only and mixed scopes, mutable title/cwd/command changes, recycled pane
IDs, workspace/server mismatch, expired or revoked grants, malformed grant
storage, restart, and A-B-A workspace switching. A future implementation must
turn each case into a server-level test before enabling the capability.

The current focused test proves the live boundary: binding scopes are rejected
even when a caller offers a target validator, while exact task enrollment stays
the only supported path. It intentionally does not add a fake grant store or
pretend that pane fingerprints prove continuity.

Before implementation can be enabled, independently review and reproduce the
native registration/session-generation contract, then add adversarial tests for
replay, stale generation, disable/re-enable, server restart, capacity,
corruption, concurrent creation, and cross-server/workspace identity. Preserve
the existing local-admin boundary, observer read-only role, shell-disabled
behavior, and no-runtime-change gate.
