# Supervisor server adapter decision

The production supervisor surface is a composition layer around the existing
scoped plan, ledger, lease, receiver-fence, and reconciliation stores. It does
not create a second authority and it is default-off.

## Observation boundary

Each status or cycle obtains a fresh Zellij snapshot for the exact enabled
pane set. A snapshot is complete only when Zellij is available, every enabled
pane is present exactly once, and no pane is unavailable. Missing, duplicate,
or malformed observations are returned as incomplete and cannot authorize a
dispatch. Historical terminal text is never used by this adapter.

## Identity and assignment

Bindings use the verified process lifetime plus session identity. A ready pane
is consumed at most once while building an inventory; excess work items remain
unbound instead of repeatedly selecting the first ready pane. Existing
bindings are retained only when their current pane identity still matches.

## Generation and gates

Inventory generation is a deterministic digest of scope, plan/policy revision,
ledger revision, and semantic pane observations. It excludes timestamps and
terminal redraw noise. Before receiver acceptance, the adapter rechecks scope,
plan/policy revisions, the same generation, exact target binding, readiness,
and the target grant. Delivery repeats identity and readiness checks immediately
before the existing task transport. Dispatch remains disabled unless the
human-controlled supervisor, task-reporting, and read/write gates all permit it.

## Evidence and limitations

`supervisor_status` exposes a bounded scoped snapshot and reconciliation state;
`supervisor_cycle` is bounded and reports uncertain transport without retrying
it. These tools do not claim agent completion or supervisor verification.
Native Codex/PiG recovery remains telemetry-only until durable restart recovery,
expired-registration rejection, pending-pairing revocation, project-scope
fencing, and PiG cross-process outbox locking have independent evidence.
