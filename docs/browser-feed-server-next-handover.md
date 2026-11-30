# Browser feed server-next handover

Status: design checkpoint only; no future-task enrollment is enabled.

## Safe boundary

The current first milestone accepts only exact approved task UUIDs. The
available Zellij pane fingerprint includes session, pane, command, cwd, and
title. It is useful for conservative observations, but title/cwd/command
changes can suppress a completion and the fingerprint does not prove that the
same process survived. Pane IDs alone are not authorization evidence. The
server therefore fails closed instead of enrolling future tasks by agent or
pane.

## Required design before enabling enrollment

An enrollment grant must be server-owned, local-admin-approved, bounded to one
canonical workspace and server installation, and persisted atomically with a
unique grant ID, generation, expiry, revocation tombstone, and audit receipt.
Task creation must consume the grant in the same durable transaction that
allocates the task UUID, producing an immutable task-to-grant enrollment. A
grant must never infer authority from a display name, pane ID, mutable title,
cwd, or guessed process continuity. Missing or changed identity requires
explicit reauthorization; it must not auto-enable an agent or migrate a grant.

The future implementation must preserve exact-task subscriptions and cursor
semantics, keep historical authorized tasks readable after a later revocation,
and reject cross-workspace/server leakage. It needs adversarial tests for pane
recycling, title changes, workspace A-B-A, disable/re-enable, restart, consent
changes, malformed metadata, credential rotation/revocation, concurrent task
creation, capacity, and replay.

## Remaining staged work

Plan 04 diagnostic/model-selection work is inherited from the pinned Bob
checkpoint and remains manual-confirmation gated; no live pane was used. Plan
07 workspace restoration and any Plan 06 correction work remain pending
independent review. Native and Git gates remain disabled.
