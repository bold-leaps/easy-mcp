# Plan 15 P15-E - separately approved disposable write-proof ceremony

Status: design only. Not approved, not implemented, not executed. No live
mutation of any tracker (production or disposable) has been performed by the
Plan 15 reporting work, and nothing in this document claims that reporting is
ready to write.

## Why read-only discovery can never be enough

Authorized read-only verification against the live GitHub GraphQL API on
2026-12-05 (gh 2.45.0) established the boundary:

- `Repository` declares `viewerPermission`, `viewerCanCreateIssues`,
  `viewerCanAdminister`, `issueTypes` and `labels`.
- There is no `MutationCapabilities` type and no `viewerCanUpdateIssues` or
  `viewerCanLabelIssues` field, and a full `__type(name:"Repository")` field
  listing (149 fields) confirms it.
- GraphQL rejects a whole query that selects a field the schema does not
  declare, so the adapter selects only fields the schema reports. The result is
  a truthful tri-state: `create_issue` is declared, `update_issue` and
  `label_issue` are silent (`null`).

A silent capability is not a denial and not a grant. `viewerPermission: ADMIN`
proves a role ceiling, not that `updateIssue`/`addLabelsToLabelable` will be
accepted for this viewer, this repository and this moment. Therefore
`write_verified` cannot be produced by any read-only probe. The only honest
route is a bounded, separately approved, *verified-effect* ceremony performed on
a disposable tracker, with durable read-back evidence.

## Ceremony boundary (owner-approved prerequisites, none of which exist today)

1. A disposable tracker identity, created and owned by the operator/owner:
   a dedicated throwaway repository (or sandbox organization) that is not the
   production repository, contains no valuable data, and can be deleted.
2. A separate low-scope credential usable only by that identity, revocable at
   any moment, and never shared with the production tracker's credential.
3. An explicit owner decision naming the ceremony window and recording who
   approved it. Approval of the ceremony is not approval to write to any real
   tracker.

Until all three exist, P15-B6b/B6c stay blocked and the reporting write surface
remains unavailable.

## Bounded ceremony procedure (proposed, one ceremony per approval)

- E1 Pin. Record the disposable identity (`host`, `owner`, `repository`,
  pinned `R_...` node id) and the fixed gh executable path in human-owned
  configuration with `probe_enabled: true`. No wire request can set any of this.
- E2 Read-only preflight. Bounded introspection plus repository probe and label
  discovery, pinned to that node id, with complete pagination. Any unexpected
  schema or unpinned identity stops the ceremony.
- E3 Declared-capability reality check. If the schema still declares only
  `create_issue`, the ceremony proceeds as an effect-based proof and says so:
  the resulting evidence proves "these typed effects succeeded and read back on
  this identity at this time", never "the API declares the capability".
- E4 One effect ladder, no retries. In one ceremony window, against the
  disposable identity only: create one issue with a canonical marker, attach the
  deterministic canonical labels, add one marked comment, reopen it once. Each
  step is a single fixed typed mutation followed by read-back verification, with
  the existing durable journal operation state machine (`searched` ->
  `mutation_intent` -> `receipt` -> `verified`, and `uncertain` for any lost or
  unverified response). A lost or ambiguous response ends the ceremony as
  durable uncertainty; nothing is replayed.
- E5 Bounded durable read-back evidence. The ceremony record contains only:
  ceremony id, disposable identity fields and node id, the policy revision and
  the fixed executable used, the proof window timestamps, per-effect durable
  operation ids and effect ids, the issue number, marker/fingerprint digests,
  read-back verification results, native issue type id/name, canonical label
  names, and the final `verified`/`uncertain` state. No tokens, no raw bodies,
  no transcripts, no label node ids beyond what the durable journal already
  keeps.
- E6 Approval record and expiry. The owner records an approval artefact
  (ceremony id, evidence digest, validity window). The proposal is a validity
  window no longer than 24 hours, after which `write_verified` must be
  re-established by a new ceremony; credential revocation or any change to the
  pinned identity, native type mapping, budget, disclosure policy, or the fixed
  executable invalidates it immediately because the policy revision changes.
- E7 Revocation and shutdown. The disposable credential is revoked, the
  disposable repository deleted, and the evidence retained. The ceremony never
  leaves a live write path enabled by default.

## How the code will consume such evidence (not yet implemented)

- A human-owned `reportingTracker.write_proof` record naming the ceremony id,
  evidence digest and expiry instant, validated like every other policy field
  and folded into the policy revision, so any edit invalidates proof.
- `lib/github-issue-proof.js` would then be allowed to set `write_verified` only
  from that record plus a fresh identity/destination match, and would record the
  ceremony id and digest in the evidence instead of a schema claim.
- The writer already refuses to act unless the proof is fresh and bound to the
  current policy revision and the same fixed executable, so a stale or
  transplanted ceremony record cannot be reused.
- Nothing about the ceremony relaxes the trusted asynchronous authority gate:
  registered-agent authority is still re-established asynchronously immediately
  before each mutation and re-checked before the receipt.

## What is implemented today (so the gap is unambiguous)

- Read-only capability discovery derived from GitHub's own schema, with
  undeclared capabilities refused (`PROOF_CAPABILITY_UNDECLARED`) and declared
  denials refused separately (`PROOF_CAPABILITY_DENIED`).
- A default-off proof refresh and writer wiring, with availability bound to the
  proof's policy revision and fixed executable.
- A trusted asynchronous authority checkpoint awaited inside the adapter
  immediately before every mutation, and again before the receipt.
- No effect-based write proof, no disposable ceremony execution, and therefore
  no `write_verified` path: reporting writes stay unavailable.
