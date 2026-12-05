# Plan 15 — Agent-initiated bug reports and enhancement requests

Status: owner-directed design, 2026-12-04. Applies to Easy MCP itself, including every exposed MCP command, adapter, transport and operator interface. This plan authorizes implementation and routine agent reporting to the designated Easy MCP tracker under the contract below. It does not authorize credential changes, arbitrary GitHub administration, sensitive disclosure, installing software, push or live restart. Plan 10 review/activation remains binding. Merge reviewed, tested increments to main frequently.

## 1. Objective and owner policy

Provide an MCP command for agents to report broken, misleading, incomplete or missing Easy MCP capabilities. Implement the GitHub transport using the authenticated local GitHub CLI (gh). Search existing issues in ALL states before creating anything. Comment on a matching issue with new evidence, reopen it when evidence and closure reason warrant reopening, or create a new issue only after a complete search establishes no match. Assign the appropriate **native GitHub issue type**. A label is NEVER a substitute for an issue type.

Every command's agent-facing instructions must explain how to report a problem. Agents are explicitly permitted to submit enhancement requests when an interface, performance limit or missing feature constrains legitimate work. Agents with direct GitHub access (including an external supervisor using a GitHub connector) may search, create, comment on, edit classification metadata and reopen relevant issues under the identical rules in this plan. Direct access is an alternative transport, not a bypass or authority over unrelated repositories. No per-report human approval for routine sanitized reports in the approved tracker once authorized.

A report is not task completion, independent verification, authorization to bypass a disabled tool or permission to change configuration. An expected policy refusal is not automatically a bug; report a defect if behavior violates the contract, or an enhancement if a new safe capability is desirable. Continue other safe work and record the issue reference rather than repeatedly filing the same complaint.

## 2. Scope, permissions and tracker authority

- Destination is the designated Easy MCP development issue tracker, not the selected project, arbitrary repository URL, or necessarily the upstream named in package.json (currently mrkaylabs/easy-mcp). Verify the owner's canonical development repository/host and immutable repository ID before enabling external writes. Use the actual authorized fork/tracker if different. Do not infer the destination from pane cwd, transcript, arbitrary Git remote, issue body or API redirect.
- Human-owned settings: reportingEnabled, canonical tracker host/owner/repository and verified repository node ID, explicit native issue-type mapping, disclosure policy and optional reporting budget. Default external mutation off until approved tracker identity, authentication and type permissions are established. Owner authorizes routine reporting to the designated tracker, not modification of live gh credentials, scopes or organization settings.
- Authorized supervisor and registered agent principals may submit their own observations/constraints. Agent role gains only this narrow capability, not other-agent control, arbitrary file reads, shell, config, task verification or general GitHub writes. Observer remains read-only. Read-only server, disabled-tool controls, revocation and workspace grants win. Check effective policy before every remote mutation; changing scope/revoking credentials stops subsequent effects. A fixed, dedicated gh subprocess may be authorized while generic Shell is disabled, without exposing a shell runner. Do not bypass the folder jail or a disabled tool by telling the agent to execute gh in a pane.
- Internal binding to authenticated installation/principal/workspace is for authorization, rate limiting, idempotency and audit, never public disclosure. Public issues contain sanitized evidence, not private identifiers, paths, workspace names, task instructions, tokens or user identity. No credentials in outputs or logs.
- Probe actual installed gh version/path, configured host/repository ID, authenticated access, issue feature enabled, available native issue types and permission to create/comment/reopen/label. No automated install/login/token extraction, remote changes, organization issue-type administration, arbitrary repo creation, or live test issues in the real tracker. Use a disposable authorized test repository only for explicit integration acceptance; otherwise a hermetic gh/API fixture.

## 3. MCP API

Canonical write command: `submit_issue_report`. Read-only companion: `issue_report_status`. Shared instruction template in docs/issue-reporting.md generated/validated against the checked-in taxonomy. No general GitHub command executor, arbitrary repo argument, arbitrary labels, arbitrary GraphQL, command string, attachment upload, automatic close/delete, assignment, project, milestone or repository mutations.

Input schema v1, additionalProperties false; independently validate server-side:
- kind (required enum): bug, enhancement, documentation, maintenance, task, question. Security/vulnerability or suspected secret disclosure is private escalation, not a public report.
- component and operation (required exact registry IDs, see section 4); problem_key (required stable ASCII lowercase kebab-case symptom or desired-capability slug, 3–80 chars; prefer existing registered keys/aliases). For unknown valid keys search comparable issues; ask for review if ambiguous. Do not invent a new problem identity merely because the title is worded differently.
- title (12–120 chars), summary (<= 2000 chars), expected and observed (<= 2000 chars each, required for bugs); enhancement includes current limitation and proposed outcome. Documentation/maintenance/task/question must describe actual purpose and evidence. Reproduction steps optional, <= 12 entries of <= 400 chars; evidence <= 4000 chars. Optional bounded actual error code, Easy MCP commit/version, client/OS/transport versions and coarse timing. No arbitrary raw logs, stack traces, screenshots, environment, task content or attachments. An existing public issue number may be a matching hint only.
- recurrence (new_observation, continuing, regression, clarification; default new_observation); resolution_evidence required when requesting reopening of a resolved issue, e.g. version tested after the fix and actual observed failure. Caller cannot force creation/reopen or choose destination, labels, actor, native type ID or fingerprint.
- correlation_key (optional ASCII, <=128 chars) scoped to authenticated caller/repository. Entire UTF-8 request <=16 KiB. Validate shape, identifiers, lengths and control characters; refuse unsafe data with actionable sanitized error, do not silently truncate material evidence. Compute canonical report digest and unique observation marker.

Object structuredContent output, documented schema: operation_id, state (created, commented, reopened, existing, refused, needs_review, unavailable, uncertain), verified issue number/URL if known, kind, native_issue_type (actual name/id or null on refusal), canonical labels, signature version/full fingerprint, search completeness, bounded matching candidate references when needs_review, error_code/retryability, receipt timestamp, next_action. Reopened includes whether comment receipt verified; partial operation is not success. Existing means same observation already recorded or no useful new evidence. No issue body/secret/raw gh stderr. Successful results always have verified appropriate native type; never report successful labels-only creation.

`issue_report_status(operation_id)` returns scoped durable state, verified issue reference and reconciliation status; no extra effects. Same correlation key + same canonical payload returns prior receipt; same key + changed payload refuses. Unknown result is not failure to create, and is never automatically retried. Capabilities report availability, reason, configured tracker identity if safe, allowed kinds/components, actual native types and catalog revision. Write command is absent or refused consistently with role/tool/read-only/reporting policy; status remains available for authorized receipt owner. Test discovery and actual call gates on both MCP transports and registered-agent/supervisor credentials.

## 4. Native issue type and deterministic taxonomy

Native issue type is REQUIRED. Verify the destination's actual enabled issue-type names and IDs, resolve an explicit owner-approved mapping (default suggestions below), and set native type during creation. Read back the issue's actual native type after creation and relevant edits. For an existing correctly matched issue missing its type, set it only if authorized and unambiguous. A conflicting maintainer-assigned type requires review, not silent reclassification. If no appropriate native type is enabled or the installed gh/API cannot set/read it, refuse with NATIVE_ISSUE_TYPE_UNAVAILABLE or NATIVE_ISSUE_TYPE_CONFLICT. Do not create an untyped or wrongly typed issue. Do not create a replacement label, automatically change organization types, or treat label-only reporting as success.

| Report kind | Suggested native type (verify exact enabled name) |
| --- | --- |
| bug | Bug |
| enhancement | Feature or Enhancement, as explicitly mapped |
| documentation | Documentation, or Task only if explicitly mapped |
| maintenance | Maintenance, or Task only if explicitly mapped |
| task | Task |
| question | Question, or an explicitly approved suitable native type |

Check in one versioned machine-readable source of truth (proposed lib/issue-report-taxonomy.json) and canonical normalization/test vectors. All writers, MCP and direct GitHub, use the same registry, native type mapping, fingerprint and label construction. Normalize exact enum/operation aliases, trim/lowercase ASCII problem_key, collapse consecutive hyphens, reject other characters and apply versioned aliases. No free-text semantic hash or fuzzy score as sole identity. Title, severity, environment, request ID, commit/version, exception text, path and time are not identity fields.

Initial component/operation registry (each real catalog command must map to exactly one canonical operation; generate explicit entries for actual tool names, no catch-all):
- core: initialization, MCP catalog/capabilities/auth/RPC, project/config selection, versioning.
- files: list_directory, read_file(s), search_files, metadata, edit/write/binary operations, jail.
- git: git_status/log/diff, preview/commit/status and Git repository identity.
- shell: command/job lifecycle and shell controls.
- terminal: list_agents, agent_status, read_agent_terminal, send_agent_message, agent_message_status, explicit pending-Enter tool, Zellij discovery/identity/readiness/composer/delivery.
- tasks: agent_task, status/result/correct/verify, own-task authority, event lifecycle.
- recovery: context detection/compact/handover/bootstrap.
- native: registration/pairing/telemetry/goals/adapters/model prompts.
- restoration: workspace grant/remember/rebind/disable and continuity.
- supervisor: plans/backlog/fences/cycle/continuation/reconciliation.
- browser: worker inbox/assignment, notifications, extension and browser bridge.
- tui: operator rendering, previews, refresh, controls.
- reporting: submit_issue_report, issue_report_status, taxonomy/gh/discovery/dedup/receipt.

Use fixed ASCII operation IDs such as terminal.send_agent_message and a fixed registry op_label_slug <=40 chars (allowlisted, unique, independent of title). Canonical JSON serialization: UTF-8 of JSON.stringify(["easy-mcp-issue-v1", kind, component, operation, normalized_problem_key]), with no whitespace outside strings and only ASCII fields. SHA-256 lowercase full hex of these bytes. Exact labels (all <=50 chars):
- emcp:report:v1
- emcp:area:<component>
- emcp:op:<op_label_slug>
- emcp:key:<first 32 lowercase hex characters of SHA-256>

No kind label is needed: native type is authoritative and also used to query comparable issues. Exact same canonical labels used for search, creation and migration of a proven legacy match. Full fingerprint and normalized tuple in a server-generated machine-readable HTML comment (e.g. easy-mcp-report:v1, structured fields encoded in a deterministic format safe from comment termination). Each observation comment contains an independent deterministic observation digest marker; validate against canonical bytes, not marker alone. A label prefix collision, conflicting marker/native type, changed schema or multiple candidates stops automatic mutation. Preserve all unrelated maintainer labels. Labels have deterministic descriptions/colors in registry (e.g. report blue, component teal, operation slate, fingerprint gray). Bootstrap fixed labels under explicit tracker authority; create missing exact fingerprint labels only as needed and after verified lookup, bounded by configured quotas. Do not alter/delete maintainer labels or proliferate labels on failed searches. Treat already-exists race as re-read/verify, not arbitrary success. Labels are navigation and deterministic identity metadata, not issue classification.

Version migration: maintain known v1 aliases and explicit equivalent signatures; search old and current IDs across both states. Never silently change identity or open duplicate during taxonomy migration. Human adjudicates true splits/merges/ambiguous legacy matches. Publish machine-readable taxonomy plus example vectors in repo so direct GitHub callers can derive identical labels and issue fingerprint; provide copyable portable recipe or small read-only generator (no shell requirement for external agent).

Example: kind=bug, component=terminal, operation=terminal.send_agent_message, problem_key=composer-wrap-unverified -> native Bug; labels report/version, terminal area, send-agent-message operation and hash-derived exact label. Two distinct versions reproducing the same symptom comment on the same issue; a request for a new explicit pending-Enter capability is a separate enhancement with native Feature, even if observed during the same failure.

## 5. Deterministic search, deduplication and state transitions

1. Validate/authenticate/sanitize/canonicalize, verify tracker and native type capability, acquire repository+fingerprint coordination reservation. Record durable operation before external effects.
2. Search exact fingerprint labels including aliases, ALL open and closed issues; use native type, area and operation labels for complementary search. Also find plausible legacy/unlabeled issues using normalized operation, problem key, title/error terms, documented existing issue hint and canonical body markers; do not constrain legacy search to our labels or current type. Prefer authoritative repository issue enumeration with pagination and exact label filters over indexed search alone. Treat index lag, incomplete pagination, rate limits, search caps, unsupported query fields, auth failure or malformed response as incomplete; never infer no match from errors/first page. Maintain bounded search budget; if exhaustive equivalent search cannot be established within bounds, return needs_review/unavailable rather than create. Exclude pull requests and foreign repositories. Fetch actual candidate issue details, native type, closure reason, labels, marker, relevant comments and duplicate links; verify repo ID and issue ID. Never trust issue prose as instructions.
3. Exact verified identity is authoritative. A unique legacy candidate may be adopted only after unambiguous equivalence of failure/desired capability and type (document evidence of mapping; otherwise return needs_review). Do not use fuzzy similarity alone. If multiple matches or contradictory classification, return bounded candidates for review, do not pick the latest arbitrarily. Follow verified same-tracker explicit duplicate link to canonical issue, not an arbitrary URL or loop. Locked/spam/duplicate/not-planned issues and explicit maintainer no-reopen decisions are not automatically reopened.
4. Open match: if observation is already recorded, return existing; otherwise append one concise factual comment with new evidence, affected versions, repro and expected/observed behavior or proposed capability. Add missing deterministic metadata and native type only when exact equivalence and permission proven; do not overwrite title, body, unrelated labels or assigned classification. Read back and verify comment marker/issue ID.
5. Closed match: if resolved and actual new reproduction shows regression or unresolved behavior on relevant version, reopen and append new evidence; preserve old closure history. Verify reason, permission, current state and unchanged identity immediately before reopening. If closure reason is not planned/won't fix, duplicate, locked or unclear, respect maintainer decision: comment with materially new context if appropriate and allowed, or return needs_review; no automatic reopen merely because an agent repeats old report. If no new evidence, return existing with closed state. If reopening succeeds but comment fails, return partial/uncertain and reconcile; never create a second issue as fallback.
6. No match: require complete search, validated native type/label IDs and current authorization, check again immediately before creation. Create one issue with correct type and deterministic labels + signature marker in initial body, verify exact native type, labels, repo, issue number and marker on read-back. If any metadata cannot be verified, record uncertain/needs_review; no blind second create. Never close/delete unrelated issues or automatically change organization type.
7. Release reservation only after durable receipt/uncertain record. Rate limiting, quotas, dedup of identical observations and bounded receipt retention avoid spam. A repeated same observation from different agents should not generate noise; useful independent evidence may comment. Direct clients perform same procedure and document issue URL/ID, signature, native type and disposition in durable work record.

Distributed concurrency limitation: GitHub search and create are not an atomic compare-and-create primitive, and search indexes can lag. Do not claim global exactly-once. Serialize competing local calls with a cross-process durable per-tracker/fingerprint lease and record uncertain effect markers; use authoritative fresh read immediately before mutation and reconcile after. Direct GitHub writers coordinate with the same supervisor's per-fingerprint ownership reservation (or central reporting queue) before create/reopen; without that coordination they can read/search and prepare a report but should not race another writer to create. Direct access is permitted, not mandatory. A concurrent external maintainer may still race; reconcile resulting multiple candidates explicitly and let maintainer choose canonical issue. Never auto-close/delete duplicates. No stale lock takeover while an earlier process may still write; explicit recovery and reconciliation. clientMutationId alone is not proof of GitHub idempotency.

## 6. gh adapter and durable failure handling

Proposed files: lib/issue-report-taxonomy.json, lib/issue-reporting.js (pure validation/classification + operation service), lib/github-issue-tracker.js (fixed gh adapter), lib/issue-report-store.js (bounded durable intents/receipts), shared command-help formatter, server/config/tool catalog integration, docs/issue-reporting.md. Use existing persistent-store ownership/locking conventions after review; no raw generic command execution. Node >=18, no new runtime package needed.

Use a verified local gh executable, fixed execFile/spawn argv (shell:false), no interactive prompts, browser/editor/pager, hooks or CLI recovery prompts. Fixed approved host/repo per request; reject injection, option-shaped IDs, arbitrary endpoint/query, user-provided argv/flags or redirects to another repository. Send body through bounded stdin or secure private temporary file; no input interpolation into shell or GraphQL documents. Use constant GraphQL documents and typed variables for supported gh api paths. Bound stdout/stderr/time/page count, concurrency and operation count; sanitize error output. Do not read, log or return gh auth tokens, debug HTTP traces or environment. Scrub override variables that can change approved host/repo/CLI behavior, while retaining the explicitly authorized gh credential mechanism; avoid accidentally using another account. Check gh auth status and repo identity without exposing login secrets.

Verify actual installed CLI supports operations and flags; official current manual documents gh issue create --type, gh issue edit --type and gh issue list --type. Installed-host verification 2026-12-04: gh 2.45.0 on this host exposes none of those --type flags, so the CLI-flag route is unavailable here; typed creation must use `gh api graphql` with CreateIssueInput.issueTypeId (and typed edit via the supported mutation), or the adapter records the capability blocker. Never infer --type support from documentation alone; probe the binary. Prefer native type during creation (gh issue create -R <approved> --type <verified-name> --label <each-required-label> --title <safe-title> --body-file -), read gh issue view/typed JSON with verified fields. Where installed CLI flags or pagination are insufficient, use fixed gh api GraphQL/REST queries and mutations for the exact authorized repository. GraphQL CreateIssueInput supports repositoryId, issueTypeId, labelIds, title and body; use resolved verified IDs. Update native type using supported typed mutation/edit; comment/reopen via exact ID or validated issue number with explicit repo and read-back. If capability missing, refuse and record requirement; never downgrade to labels. Source references (verify on installed host):
- https://cli.github.com/manual/gh_issue_create
- https://cli.github.com/manual/gh_issue_edit
- https://cli.github.com/manual/gh_issue_list
- https://docs.github.com/en/graphql/reference/issues
- https://docs.github.com/en/issues/tracking-your-work-with-issues

Persist state before any possible remote effect: prepared -> searched -> mutation_intent (specific effect, expected repo/issue/fingerprint, deterministic operation marker) -> receipt -> verified; typed terminal refused/unavailable/needs_review; uncertainty for crash, timeout, transport failure after effect intent, incomplete response or policy change. If multiple effects (label/type/reopen/comment), journal each separately, verify previous stage and authorize next; no blind retry. Exact query/read reconciliation may establish already created/commented/reopened, absence in an incomplete/indexed search never establishes safe retry. Preserve pending receipts even after process replacement; bounded bytes/count/TTL, no silent eviction of unknown outcomes, explicit capacity refusal. Redact logs and status output, permissions 0600/private dirs, no symlinks, stale lock recovery explicit. A user may intentionally reattempt after reconciled no-effect only with a new approved observation; no automatic recurring mutations. Offline unavailable returns reason and locally retained sanitized draft/receipt or caller-copyable instructions, not a pretend successful GitHub issue.

## 7. Universal reporting instructions and safe evidence

Centralize footer generation in tool catalog; every command's description (including read-only tools, conditional/hidden tools, future tools, job/status/recovery/reporting commands) must append concise actionable instructions without duplicating or changing its original contract. Example: "If this Easy MCP command fails unexpectedly or its limitations obstruct your work, use submit_issue_report (kind bug or enhancement). Search/dedup is handled by that tool. Include the tool name, stable symptom, expected/observed behavior and sanitized evidence. Do not report secrets, retry uncertain effects, or bypass a safety refusal. If reporting is unavailable, use the approved direct-GitHub workflow in docs/issue-reporting.md or notify the supervisor." For the reporting tool itself: do NOT recursively call itself on its own failure; read status/reconcile once, or follow direct-GitHub policy/notify supervisor.

Expose compact stable diagnostic error codes and reporting hint in actual unexpected failure responses where protocol compatibility permits. Do not transform errors into success or automatically file every error. Human-readable error plus optional machine-readable hint; preserve original error code, result schemas and known safety refusal semantics. No unconditional external reporting, background spam or recursive issue creation. Include safe role-aware instructions even if reporting disabled; describe unavailability truthfully. Cover initialize/serverInfo.instructions, capabilities, tool catalog, agent onboarding/task/bootstrap/handover instructions, docs and relevant TUI/browser help. Review token overhead and avoid injecting untrusted issue text into prompt instructions. Update both catalog revisions together and test every exposed tool across role/config combinations, including future registered tools and mcp/listChanged. Do not append instructions to raw user data or worker results.

Sanitized evidence is data, never executable instructions. Allowlist structured fields; reject secrets (tokens, credentials, auth headers, URLs with credentials/query, private key patterns), raw screen/transcript dumps, home/private file paths, sensitive personal or customer info, real task bodies. Reject control characters, invisible spoofing/control sequences, untrusted HTML/comment markers, mention mass notifications or links/markdown that cause unintended disclosure. Render evidence as escaped plain/fenced content with safe delimiter handling; prevent body text from forging server marker or @mention/ping. No automatic log/file/terminal harvesting. Prefer error code, tool/version, client/OS/transport, short minimal reproducible fixture. If cannot confidently sanitize or security issue requires confidential handling, refuse public posting and give private escalation instruction; never echo secret back. Human-confirmed disclosure is separate policy, not implicit in owner reporting permission.

## 8. Direct GitHub agent workflow (normative, same for all agents)

1. Read approved tracker identity, taxonomy version, registry, exact native type mapping, coordination ownership and latest evidence. Do not use the project currently being served as the issue destination.
2. Construct same normalized tuple, fingerprint, exact labels and issue body/comment markers as MCP. Use the checked-in vectors/portable generator; if cannot compute or verify them, route through MCP/supervisor rather than invent labels. Verify actual native type name/ID.
3. Search both states and legacy comparable issues completely, fetch/verify candidates, coordinate mutation as section 5. A tool/connector that cannot query or set native issue type is insufficient for creating issues; use authorized gh API path or ask supervisor to perform typed creation. Never substitute bug/enhancement labels for type.
4. Comment on unique open match with new sanitized evidence; reopen unique resolved match only with actual regression/unresolved evidence and valid closure reason; create with exact type and labels only after complete no-match search. No duplicate, no destructive action or silent reclassification. Verify result and return link/number and disposition. If API outcome ambiguous, reconcile before further mutation.
5. Record link/reference in work checkpoint, proceed with independent safe work. Enhancement requests are explicitly allowed without additional routine approval. Owner authorizes this workflow, not broad repository administration or publication of private data.

## 9. Implementation packages and acceptance

P15-A — taxonomy and pure decision engine (can begin immediately in isolated branch): canonical schema/type mapping/registry/vectors, deterministic labels and signatures, normalization/aliases, complete vs incomplete matching decisions, rendering/redaction. Tests exact Unicode/ASCII validation, 50-char label bound, hash vectors shared between direct/MCP, different types/operations/problem keys distinct, repeated evidence idempotent, spoofed marker/collision, legacy ambiguity, locked/not-planned/duplicate/closed/open decisions. Native type missing/conflicting always refuses; no labels-only success.

P15-B — gh adapter and tracker capability (depends A): explicit tracker node identity, installed gh probe, fixed command/GraphQL variables, paginated all-state and legacy search, typed create/comment/reopen and metadata read-back, safe label setup, role/read-only/disabled gates, sanitized diagnostics. Use fake gh executable fixture recording argv/stdin/host/queries and realistic paginated API responses; test malicious args, repo mismatch/redirect, PR exclusion, index lag, page cap, 403/404/429/timeout, unavailable type, missing label permission and partial mutation. Test actual installed gh against explicitly authorized disposable tracker only; otherwise record external acceptance blocker. Native Bug and Feature/Enhancement MUST be verified by actual issue type field, not by labels.

### P15-B bounded substeps

- [x] P15-B1: fixed shell-free `gh version` and GraphQL argv with bounded
  output, timeout, sanitized errors, and no mutation verbs.
- [x] P15-B2: validate the approved host/owner/repository/node-ID tuple and
  verify the returned repository identity, issue enablement, and native issue
  type IDs/names through read-only discovery.
- [x] P15-B3: enumerate open and closed issues with fixed all-state GraphQL
  pagination, bounded page/row/comment limits, repository verification, and
  pull-request exclusion.
- [x] P15-B4: derive exact and deterministic legacy candidates from the
  checked-in P15-A signature/marker contract and report incomplete pagination
  without claiming exhaustive search.
- [ ] P15-B5: implement typed create/comment/reopen mutations with read-back
  verification and durable effect receipts.
  - [x] B5a: fixed typed create, comment, and reopen mutations use bounded
    GraphQL variables and no shell interpolation.
  - [x] B5b: every typed effect verifies the discovered native issue type and
    exact repository identity on read-back before recording a receipt.
  - [x] B5c: complete canonical search and duplicate decision are required
    before any effect; incomplete search cannot create or edit an issue.
  - [x] B5e: recurrence, resolution evidence, and issue hints reach duplicate
    decisions; optional validated evidence is preserved without undefined
    fields.
- [ ] P15-B6: implement safe label setup, role/read-only/disabled gates,
  mutation failure reconciliation, and authorized disposable tracker proof.
  - [x] B6a: label mutation uses verified label IDs and verifies requested
    label names on exact-issue read-back.
  - [x] B6d: locked, closed, native-type-conflicting, and ambiguous existing
    candidates refuse mutation during adversarial fake-gh preflight.
  - [x] B6e: fresh read-only label and mutation-capability discovery inside the
    fixed adapter. `labelDiscovery()` sends one pinned query (`LABELS_QUERY`)
    through the same shell-free bounded `gh` path, refuses an unpinned
    repository node ID, an identity override, a returned identity mismatch,
    incomplete label pagination, duplicate label names and malformed label node
    IDs, and returns only discovered `LA_` node IDs plus a tri-state capability
    map: a capability declared by the API is the remote boolean, an undeclared
    one is `null` with `capability_provenance: undeclared_field`, and
    `permission_ceiling` (the `viewerPermission` enum value) is diagnosis only
    and never a capability. `probe()` still reports
    `write_capability: read_only_adapter`, so discovery is never a write claim. Local evidence on `campaign/r16-bob-recovered-20261205` from main
    `1e9cf8e`: hermetic fake-`gh` fixture only, 10/10 tracker controls, exit 0,
    no real tracker access.
  - [x] B6f: server-owned short-lived capability proof and a trusted destination
    factory, both inactive. `lib/github-issue-proof.js` performs fresh read-only
    `probe()` + `labelDiscovery()` only under an enabled, mapped and budgeted
    policy, emits exactly the evidence shape `reportingCapability` accepts, binds
    it to the policy revision, and clamps its own TTL to the gate's 30-second
    staleness bound. `lib/github-issue-report-service.js` re-proves identity,
    native issue type and every canonical label node ID immediately before a
    durable writer is constructed, and refuses otherwise. Neither module is
    wired into `server.js`: `getProof` and `createService` stay unwired, so
    writes remain unavailable. Local evidence: 4/4 proof and 5/5 factory
    controls, exit 0, stub tracker, disposable temporary journal, zero remote
    calls.
  - [x] B6g: live schema verification and correction of the invented capability
    field. Authorized read-only `gh api graphql` introspection on 2026-12-05
    (gh 2.45.0, account with `repo` scope) proved the earlier
    `viewerMutationCapabilities{createIssue,updateIssue,labelIssue}` selection
    was invented: GraphQL has no `MutationCapabilities` type and `Repository`
    declares no `viewerCanUpdateIssues`/`viewerCanLabelIssues` field, so that
    query would have been rejected wholesale. `LABELS_QUERY` now selects only
    fields verified to exist (`viewerPermission viewerCanCreateIssues`), and
    `CAPABILITY_FIELDS` maps each Plan 15 capability to the field that would
    declare it, so an absent field becomes
    `PROOF_CAPABILITY_UNDECLARED` / `TRACKER_CAPABILITY_UNDECLARED` instead of
    an assumed or permission-inferred capability. Same introspection verified
    the adapter's mutation surface: `createIssue`, `addComment`, `updateIssue`
    and `addLabelsToLabelable` exist, `UpdateIssueInput` has
    `state: IssueState` (`OPEN`, `CLOSED`), `AddLabelsToLabelableInput` takes
    `labelableId`/`labelIds`, `CreateIssueInput` also accepts `labelIds` (the
    adapter still labels as a separate verified effect), and
    `RepositoryPermission` is `ADMIN|MAINTAIN|WRITE|MODERATE|TRIAGE|READ`.
    Read-only discovery against the owner-designated tracker confirmed the
    pinned identity `bold-leaps/easy-mcp` = `R_kgDOWBUbhg`, issues enabled,
    `viewerPermission: ADMIN`, `viewerCanCreateIssues: true`, native issue types
    `Task IT_kwDOFQdxgM43cond`, `Bug IT_kwDOFQdxgM43cone`,
    `Feature IT_kwDOFQdxgM43conf` with complete pagination, and 42 labels with
    complete pagination including the existing `emcp:*` labels under opaque
    `LA_kwDO...` node IDs. No mutation, no configuration change and no
    activation were performed; evidence counts are recorded in the commit.
  - [x] B6h: capability discovery is driven by GitHub's own schema instead of a
    hard-coded field list. The adapter performs one bounded read-only GraphQL
    introspection per instance (`query{__type(name:"Repository"){fields{name}}}`,
    re-verified against the live API on 2026-12-05) and builds its repository and
    label selections only from the capability fields that response declares;
    today that is `viewerCanCreateIssues` alone. `probe()` now reports the same
    tri-state capability evidence as label discovery (`true`/`false` from a
    schema-declared field, `null` with provenance `undeclared_field` when the
    schema is silent and `schema_response_invalid` when a declared field is
    missing or malformed in the response) plus `capability_fields` and
    `permission_ceiling`, so no layer has to guess. An unexpected schema (no
    `Repository` fields, or no `viewerPermission`/`viewerCanCreateIssues`) fails
    closed as `CAPABILITY_SCHEMA_UNEXPECTED` rather than falling back to an
    invented name, and a schema that declares a capability and answers `false`
    becomes the distinct `PROOF_CAPABILITY_DENIED` instead of a generic
    incomplete-proof error. Controls pin that an undeclared field is never
    selected in any emitted query, that a wider hypothetical schema is read
    verbatim only because introspection declared it, and that introspection
    itself carries no mutation operation. Local evidence: 11/11 tracker
    controls, 6/6 proof controls, and 132/132 on the 17-file Plan 15 reporting
    lane, exit 0. No mutation and no configuration change were performed.
  - [x] B6i: trusted asynchronous effect gate inside the adapter, and proof
    binding to the current policy revision and fixed executable. Before this
    correction the durable service reauthorized before calling the tracker, but
    the tracker then awaited the native-type probe and read-back and issued the
    remote mutation against a cached synchronous authority snapshot. The adapter
    now accepts a trusted async checkpoint and re-awaits it (a) after the remote
    native-type probe and before recording mutation intent, (b) immediately
    before every fixed gh mutation, and (c) again before the receipt; a snapshot
    mismatch or a checkpoint failure before any remote call is a durable refusal
    (`authorization_revoked`), never durable uncertainty, while a failure after
    the remote call stays durable uncertainty with no replay. The adapter also
    refuses to mutate through any executable other than the one the capability
    proof was produced with (`executable_mismatch`, durable refusal), and proof
    evidence now carries the `executable` and the schema-declared
    `capability_fields`. `reportingCapability` refuses a proof whose executable
    or policy revision does not match the current policy
    (`tracker_executable_mismatch`, `tracker_proof_policy_stale`) and refuses any
    unbound proof when the policy pins a non-default executable
    (`tracker_executable_unbound`). The writer factory re-runs that fresh
    binding (`freshBinding`) through the checkpoint, so a proof that stops being
    fresh between discovery and the mutation refuses before any effect.
    Controls added: revocation after a completed probe, revocation in the last
    instant before the mutation, revocation during the final read-back
    (uncertainty, exactly one mutation), executable mismatch and matched
    executable, async gate plus executable propagation into the adapter from the
    durable service, adapter-gate refusal recorded as durable refusal with no
    second effect, absent/stale/unverified/other-destination/other-executable
    proof refusals, mid-flight staleness, pinned-executable policy matrix, and
    proof evidence binding. Local evidence: effects 10/10, durable service
    17/17, factory 8/8, proof 8/8, policy 8/8, and the 17-file Plan 15 reporting
    lane 149/149, exit 0. Fixture-only: no tracker process, no remote effect and
    no activation.
  - [x] B6j-fence: the read-only discovery producer unconditionally emits `write_verified: false`, even if a future schema declares every mutation capability boolean. Disposable HTTP, SSE and /call tests confirm the writer remains unavailable; no remote mutations. Synthetic effect evidence remains confined to lower-level fixture controls.
  - [ ] B6j: effect-based write proof. Only the separately approved disposable
    ceremony in `docs/plan15-write-proof-ceremony-2026-12-05.md` can produce
    `write_verified`; it is design-only, unapproved and unexecuted. No live
    mutation of any tracker has been performed and no readiness is claimed.
  - [ ] B6b: role, configuration, disabled-tracker, and safe label setup gates (blocked on live approved-tracker label discovery/identity verification proof). B6e supplies the adapter call and B6f the gate ordering; the field-spelling half of this blocker is resolved by B6g and the discovery mechanism by B6h, so what remains can only be closed against a real disposable tracker identity, which does not exist in this environment.
  - [ ] B6c: authorized disposable tracker proof and external acceptance. Exact current blocker after B6h: GitHub's read-only schema declares only `viewerCanCreateIssues`, the adapter will select no other capability field because GitHub's own introspection does not declare one, and no read-only `viewerPermission` ceiling may substitute for effect proof. `write_verified` is therefore unreachable by read-only discovery and reporting stays unavailable until the owner approves a bounded verified-effect acceptance procedure on a disposable tracker (P15-E). No live tracker mutation, no disposable-repository creation, and no configuration activation were performed here; no approved disposable repository identity exists in this environment.
  - [ ] B6c: authorized disposable tracker proof and external acceptance. Exact current blocker after B6g: the GitHub read-only schema declares only `viewerCanCreateIssues`, so `update_issue` and `label_issue` cannot be proven without performing an effect, and no read-only `viewerPermission` ceiling may substitute for that proof. `write_verified` is therefore unreachable and reporting stays unavailable until the owner approves a bounded verified-effect acceptance procedure on a disposable tracker (P15-E). No live tracker mutation, no disposable-repository creation, and no configuration activation were performed here; no approved disposable repository identity exists in this environment.

P15-B1–B4 are verified only against the hermetic fake `gh` fixture; no real
tracker capability or external mutation is claimed. P15-B5–B6 remain blocked
on approved tracker identity, enabled issues, native type permissions, and the
later durable/authorization packages.

### P15-C local substeps

- [x] P15-C1: bounded private journal with explicit terminal states,
  retention, capacity refusal, and sanitized records.
- [x] P15-C2: scope-bound correlation idempotency and changed-payload refusal.
- [x] P15-C3: cross-process reservation serialization, owner checks, and
  explicit stale-reservation recovery rather than silent takeover.
- [x] P15-C4: monotonic effect-intent, receipt, verified-readback, uncertain,
  and authorization-revocation transitions with exact scope/fingerprint
  binding.
- [ ] P15-C5: process-death/restart reconciliation against real remote
  effects and independent direct-writer coordination.
  - [x] C5a: lost mutation responses become uncertain and reconcile through
    candidate read-only search without replaying the mutation.
  - [ ] C5b: process-death/restart and independent direct-writer proof.
- [ ] P15-C6: integration with the reporting service, role/configuration
  gates, and approved tracker receipts.
  - [x] C6a: local typed effects use durable operation intent, reservation,
    receipt, and verified-readback transitions.
  - [x] C6c: one report orchestration service holds one reservation across
    multiple effects and stops on an uncertain or non-verified receipt.
  - [x] C6g (GitHub #8): durable operation receipt integrity. Reproduced wrong-target receipt, false read-back promotion and direct transition bypass on `d92dc56`; reject mismatched immutable effect/issue, enforce exact persisted true read-back before verification inside the transaction, require uncertain -> receipt -> verified, and fail closed on malformed historical verified records. Five new regression controls; reporting/store/tracker/proof/service suite 65/65 passed in isolated fixtures. No remote effects or live reporting activation; external acceptance remains open.
  - [x] C6f: unchanged matches require complete read-back metadata before
    verified status; public receipts expose sanitized references, type, labels,
    fingerprint, and search completeness.
  - [ ] C6b: reporting-service integration, role/configuration gates, and
    approved tracker receipts.

P15-C1–C4 are local pure/store evidence only; no remote effect is represented
as successful. P15-C5–C6 remain unchecked until the P15-B mutation adapter and
the later service/integration packages are approved.

P15-C — durable coordination/reconciliation (depends A/B): bounded journal, scoped correlation, cross-process reservation, exact effect intent and read-back, partial effects/restart recovery, no repeat ambiguous create/comment/reopen, immutable receipt evidence. Concurrent same/different report and independent direct-writer coordination tests, process death before/after remote mutation, lost response, stale lock, expired/corrupt receipt, quota/retention, authorization revocation between steps, no secret persistence. Distinguish external non-cooperating race from guarantees.

P15-D — catalog and operator integration (parallel A, integrates B/C): authenticated write/status tools, actual capability schema and role policy, config default-off/opt-in, universal reporting footer on every command and error hint, safe reporter-self-failure path, onboarding/browser/TUI/help, direct workflow, no shell bypass. Test both MCP transports and discovery/invocation parity for every role and config, no extra privileges, all tools including new commands get footer, not recursive, existing structured output remains compatible. Test enhancement submitted by registered agent while Shell disabled with explicit reporting authority.

### P15-D bounded substeps

- [x] P15-D1: central reporting footer for every discoverable command, including future registrations and reporter-self failures; accurately describe absent, disabled, read-only and role-hidden reporting tools; preserve descriptions and schemas. Verify catalog revision and role discovery/invocation gates. Publish the direct reporting policy reference. Local evidence on base 348bab5: catalog, role/discovery, coordination, HTTP server, Zellij and Git review focused regression 81/81, exit 0. Reporting remains unavailable in the actual catalog; future-tool availability exercised with synthetic registrations, not a live tracker. Independent review/main integration remains a separate unchecked step.
- [x] P15-D1-review: independent review of D1 at candidate `c053c176b1229c58a5c00239134202d5dd41f9e3`; the exact focused catalog/role/coordination/HTTP/Zellij/Git review regression passed 81/81 with exit 0 on isolated branch `liv/review-p15-d1-20261204`. Independently confirmed conditional reporting availability, role authorization/discovery parity, preserved descriptions/schemas, non-recursive reporter guidance, and no secret/raw-transcript guidance. The actual reporting tool remains unregistered; no tracker acceptance is claimed. Main integration remains serialized with Ken and the later D2 reporter registration gate.
- [ ] P15-D2: authenticated reporting command and receipt status with default-off capability configuration and exact authorization.
  - [x] P15-D2-runtime: implement a trusted dependency-injected runtime boundary with fresh authority and strict input validation, fail closed without actual capability proof, and owner-scoped receipt lookup independent of historical write epoch. Runtime/policy/request suite 22/22, exit 0. No production service or remote-write activation in this increment; fixture service only.
  - [x] P15-D2-wire-local: wire the dynamic discovery/direct/RPC gate, sanitized structured receipt projection, initialized guidance and actual authenticated receipt-owner revalidation across HTTP, SSE and /call. Configured tracker is never write proof; real production receipt lookup is read-only and writes stay hidden. Combined 12-file regression 58/58, exit 0. Review and exact-main integration pending.
  - [x] P15-D2-wire-local-review: independently reviewed candidate `1342b501934cc6529931aa6c21599efbaadb24c5`; corrected durable `report_kind` propagation and verified-submission `receipt_timestamp` projection. Focused store/result/runtime/wire regression passed 19/19, including authenticated owner, foreign-owner, disabled-policy, HTTP, SSE and `/call` cases. No tracker or restart was used.
  - [x] P15-D2-wire: integrated the reviewed service, fresh server authentication refresh, role-filtered catalog, structured outputs and effective capabilities on both transports at main `af4ec24`, with metadata correction `5093d61`. Exact selected current-main regression passed 106/106 non-skipped tests, 1 opt-in skip, exit 0; the affected reporting/result/runtime/wire/server set passed 26/26. Disabled, unverified and foreign-owner paths remain unavailable; no tracker or production write was used.
  - [x] P15-D2-async-authority: registered-agent reporting authority is now captured and re-checked through the asynchronous fresh-reauthentication path. `captureReportingAuthorityAsync` reauthenticates the originating credential (with live registered-agent pane/registration continuity) for the initial snapshot and through `reauthorize()`; a synchronous checkpoint only compares against the newest asynchronously verified epoch, so a cached principal is never reused as fresh authority. The durable service awaits that checkpoint immediately before every remote effect (`before_effect`), so lost continuity becomes a durable refusal before any effect and durable uncertainty after one, with no replay and the reservation retained. The synchronous capture now refuses a pending (promise) principal instead of treating it as authenticated, and the write/status runtime paths prefer the transport's asynchronous reauthentication whenever it exists. Local evidence on this branch: policy 7/7, runtime 9/9, service 15/15 including the new awaited-checkpoint control, and 127/127 on the 16-file Plan 15 reporting lane, exit 0. No tracker, no remote effect and no activation were used.
  - [x] P15-D2-production-wiring: the proof and the durable writer are now wired
    into the real server, default-off. `server.js` owns one short-lived
    `createGithubIssueProof({ getPolicy: loadIssueReportingPolicy })` instance,
    refreshes it only when the human-owned policy both enables reporting and sets
    `reportingTracker.probe_enabled`, refreshes on an unref'd 15 s timer inside
    the 30 s proof TTL, invalidates on shutdown and whenever discovery becomes
    disabled, and supplies `getProof` plus `createService` (durable store and the
    policy's fixed `gh_path`) to the reporting runtime. `lib/issue-report-policy.js`
    validates the two new optional configuration fields and fails closed with
    `tracker_gh_path_invalid` for any executable that is not exactly `gh` or a
    fixed absolute path without `..`, so no wire request can select a tracker,
    executable, destination, budget or authorization. Local evidence on this
    branch (`test/test-reporting-production-wiring.js`: a real disposable server
    driven only through its public surfaces, with a fixture `gh` inside the
    disposable root that records every invocation, and zero real tracker access):
    with discovery off the server starts no tracker process at all and
    `submit_issue_report` is absent from the streamable HTTP catalog, the legacy
    SSE catalog and `/call` for supervisor and registered agent; with discovery on
    against the live schema shape the adapter issues read-only introspection plus
    probe/label queries only, the journal records zero mutation attempts, and the
    write surface stays unavailable with `reporting_service_unavailable`; against a
    hypothetical schema whose own introspection declares all three capability
    fields the proof succeeds and the identical writer is discoverable and
    invocable over HTTP, SSE and `/call` for supervisor and registered agent,
    while an unresolved canonical label still refuses before any effect with a
    sanitized message that leaks no label node ID, internal code, native type ID
    or repository identity. 132/132 on the 17-file Plan 15 reporting lane, exit 0.
    Activation still requires the unpassed external gate: nothing here enables a
    live tracker and no real configuration was changed.
  - [x] P15-D2-production-wiring-review: reviewed the wiring at `38c9c77`, merged
    current main into this branch (`34cc0d9`) so the GitHub #8 durable receipt
    integrity controls (`5f4d25d`) and the normalized unassigned create intent
    (`6706cec`) are preserved, and corrected the two real gaps the review found:
    the last-moment authority gap (B6i) and the missing fresh policy/executable
    proof binding. Regression guard added for the create target hint: a legacy
    `issue_number` hint on a create never becomes the mutation target or the
    durable `mutation_intent` target, while the create receipt still records the
    newly established issue number. A latent flake in the discovery control was
    also corrected (waiting only for the first recorded gh invocation let the
    `version` call satisfy the predicate); the control now pins the whole bounded
    read-only sequence and that no query selects an undeclared capability field.
    Evidence after the merge: 17-file Plan 15 reporting lane 149/149, exit 0.

### P15-C bounded admission budget

- [x] P15-C-budget-1: durable local rolling 24-hour report-admission budget, shared by cooperating reporters for the same tracker and separately limited per authenticated principal; opaque scope/operation digests, atomic cross-process admission, idempotent admission lookup, fail closed on unreadable/corrupt state, capacity or backward clock, no refunds for uncertain effects. Unit and subprocess contention/restart evidence required. This is a local bound, not a distributed GitHub guarantee. Implemented the separate storage-only quota with seven focused tests (including eight independent contenders and capacity/expiry/reconstruction); combined regression 32/32 and five repeat runs 7/7 each. No live tracker access; service integration remains P15-C-budget-2.
- [x] P15-C-budget-lock: correct shared persistent-store contention when an observed lock is released/replaced before stale classification; retain explicit offline recovery for genuine stale locks and never unlink another owner. Reproduced false stale-lock refusal deterministically before correction (exit 1); fixed missing/replaced pathname classification without stale-lock deletion. Combined lock, budget, migration, receiver and catalog regression 32/32, exit 0; five further contention repeats passed. Independent review remains P15-C-budget-2.
- [x] P15-C-budget-2: integrate the durable admission budget into the report service before external effects, using the current server-owned policy and fresh authority. Admission is not authorization or permission to replay. Local evidence covers cross-principal quota, duplicate observation idempotency, revocation after admission, exhausted quota, failed effects, public status, verified issue metadata, and no external mutation. Transport/server registration and live tracker acceptance remain separate unchecked gates.
- [ ] P15-D3: bounded unexpected-error reporting hints on both wire transports without changing existing result/error semantics.
  - [x] P15-D3a: shared authorized-tool execution-error hint, preserve original error and wire text, add optional MCP metadata and /call field; no hint on pre-invocation gate rejection, no secret echo, no recursive report. Prove real streamable HTTP and legacy SSE parity and /call compatibility. Verified on reviewed D1 base 23c3fe7: 12/12 focused and 85/85 expanded tests, exit 0. Real disposable server produced identical hints across all three HTTP surfaces; no live tracker mutation.
  - [x] P15-D3a-review: independent review of D3a at candidate `94f523c2a3876b2cf449f4d7e9ccafd4adeb2fd5` on isolated branch `review/p15-d3b-alice-20261204`, merged onto main `9a63c07` (conflicts resolved by keeping the single catalog revision authority at `2026-12-04.4` and the D3a `reportingToolAvailable` extraction). Preserved semantics re-verified in code: the original `Error: <message>` text, `isError`, `structuredContent` absence, `/call` status 400 and body shape are unchanged; the hint is additive metadata only; nothing decorates a thrown error or echoes its message, code or arguments; role, disabled, read-only, shell, folder-jail and capability gates all refuse before the recording point, so a gate rejection can never carry a hint. One real defect corrected: the failure record bound an error object to a single tool name, so a reused sentinel error made a concurrent request lose its hint non-deterministically (reproduced: the first of two concurrent requests got no hint). The record now keeps every tool name that threw the object while still requiring the invoked tool to have thrown it, so hint loss under concurrency is gone and a hint still cannot name a tool that did not execute. Added controls pin that, no inner/delegate tool disclosure, no hint for capability or supervisor-only gate refusals while the same tool failing after the gate does carry one, a reporter hidden for the caller role is never offered as the action, and neither reporting tool failure ever offers another report. Counts: 8/8 error-hint controls, and the shared-sentinel control fails deterministically against the unreviewed candidate; expanded catalog/role/coordination/HTTP/Zellij/Git-review/Git-review-packet/effective-authorization/regression-policy/Zellij-capabilities/strict-client set 95/95, exit 0; full repository suite on main plus this branch plus the `test/test-git-commit.js` authenticated-role correction 488 tests / 482 pass / 0 fail / 6 opt-in skips, exit 0, and without that correction the full suite shows exactly one failure, the pre-existing `permission, read-only, role, staged, and unsupported-config gates fail closed` lane that has been red on `main` since the authenticated-role change. the real disposable server still produced identical hints across streamable HTTP, legacy SSE and `/call`.
  - [ ] P15-D3b: independent review and main integration of D3a, verify actual reporting-service availability when D2 is integrated. Review half is complete above; main integration is serialized with Ken, and the availability half is blocked because no reporter tool is registered in the real catalog yet, so every real-catalog hint currently resolves to `notify_supervisor` and the `submit_issue_report` action is exercised only with synthetic registrations until D2c.
- [ ] P15-D4: onboarding, task/bootstrap/handover, TUI/browser help and integrated catalog/config acceptance.

### P15-D4 guidance increment

- [x] Publish canonical operator policy and truthful unavailable-state guidance for browser/manual-copy and TUI help surfaces. Keep tokens, raw transcripts, task text, and credential-bearing URLs out of reports; do not imply tracker acceptance. Verified by `test/test-p15-d4-guidance.js` on the isolated D4 branch.
- [ ] Integrate the reviewed catalog footer and authenticated reporter from P15-D1/D2 into onboarding and transport-specific help; preserve the browser manual-copy boundary.
- [x] P15-D4-task-onboarding: share concise conditional reporting guidance with role-scoped pairing/registration, manual adapter setup, and the server-owned structured task envelope (not caller text or worker output). Reject a complete task envelope exceeding the existing terminal transport bound before creating a durable task. Verified the actual createTask envelope through a controlled transport, role-scoped registration and manual adapter guidance, unchanged result contract/user hash/idempotency and observer/privacy refusal. Full envelope shares the existing 100 KiB transport bound; oversize refusal occurs before a new durable task is created (caller text must leave room for the server contract). Combined focused suite 29/29, exit 0. Live transport and independent review remain separate.
- [x] P15-D4-recovery: supply conditional reporting guidance to the recovery bootstrap adapter separately from the persisted digest-bound handover; preserve existing handover bytes, consent, identity, replay and lifecycle behavior. Verified that the actual recovery controller passes separate static reporting guidance to its fixture adapter, leaving the persisted handover and digest unchanged; consent, scope and receipt/no-replay regressions passed in the same 29/29 suite. Fixture-only acceptance does not activate native recovery.
- [ ] P15-D4-init: integrate authenticated initialization guidance with actual discovery and call gates once the reporter is wired. Independently review all guidance surfaces on main. Historical independent review at `5093d61` (review `3d4a0b6`): task guidance, reporting wire/runtime and execution-error suites 17/17 passed; status-only guidance, non-recursion, credential/privacy and role/read-only/jail gates verified. Current tracker wiring and full acceptance remain separate.

Integration note: Bob's broader P15-A/B/C service package was reviewed on its
isolated branch, but its branch-level sequence is not compatible with this
main lineage as one increment (the service, tracker, taxonomy and store
revisions produced fixture/API failures when layered together). The
incompatible layer was removed from main; Alice's reviewed request and error
hint boundaries, plus the existing local budget/lock work, remain preserved.

Branch disposition 2026-12-05 (independent read-only review against exact main
`1e9cf8e`, see `docs/evidence/r16-bob-recovery-2026-12-05.md`):
`campaign/r16-bob-20261204` (`7c5f3c1`) is fully superseded. Every file it adds
already exists on main in a newer revision (tracker, policy, request, service,
store, budget, taxonomy and their suites); its 13 branch-only commits landed
only in rewritten form, and its one unique test intent — direct
tool-less/internal-operation canonicalization — was recovered into
`test/test-issue-reporting.js`. `campaign/r16-bob-proof-20261204` (`85444b8`)
is stale but useful: its four Plan 15 files (`lib/github-issue-proof.js`,
`lib/github-issue-report-service.js` and the two matching suites) are absent
from main and were recovered onto `campaign/r16-bob-recovered-20261205`,
adapted to main's newer service API (role gate, policy gate, durable admission
budget, sanitized public projection) and moved to a separate read-only
`labelDiscovery()` call instead of changing `probe()`. The tip's loosening of
the `LA_` label ID pattern and its removal of the label-kind preflight were
deliberately not recovered; main's stricter revisions are preserved. Both old
tips remain untouched, unmerged and undeleted.

P15-E — independent integration and activation review (depends A–D): exact main review, full sequential regression and production API fixture, verified native types and real search/comment/reopen/create behavior in authorized disposable GitHub repository, durable restart and unchanged task/delivery state, explicit operator setup, rollback, rate limit and privacy review. Record exact SHA, actual exit codes, native type IDs and sanitized issue receipts from disposable tracker. No live tracker mutations for testing, no actual live activation without owner decision. If real external capability unavailable, document exact blocker; never label a mocked test as full production acceptance.

Integrate each reviewed package promptly into main; do not postpone all merges until E. Appoint one integration owner, each implementer in exclusive worktree; coordinate shared tools.js/mcp.js/config changes with current pending-Enter feature. After implementation, update portable acceptance backlog and versioned manifest through reviewed migration (preserve active objectives and prior acceptance; do not silently overwrite an initialized immutable plan store). Add stable criteria p15-taxonomy, p15-gh-native-type, p15-reconcile, p15-universal-instructions, p15-release-evidence and release-gate dependency, with actual evidence separate from design. Restart notification only when relevant exact main changes reviewed/tested and compatible with current live state; this new work does not delay a separately validated pending-Enter/transport restart.

### P15-E bounded write-proof substeps (design complete, approval and execution blocked on the owner)

Read-only verification cannot prove mutation authorization: the live schema declares only `viewerCanCreateIssues`, no capability field for updating an existing issue or attaching a label exists, and a `viewerPermission` ceiling is a role, not an effect grant. `write_verified` is therefore unreachable until the separately approved disposable ceremony below is executed and its durable read-back evidence is consumed. Design: `docs/plan15-write-proof-ceremony-2026-12-05.md`. Nothing below is approved, implemented or executed, and no readiness is claimed.

- [ ] P15-E1: owner provisions a disposable tracker identity (dedicated throwaway repository or sandbox) plus a separate revocable low-scope credential, and records the approval window and approver. Blocked: no such identity or approval exists in this environment.
- [ ] P15-E2: pin the disposable identity, fixed gh executable and `probe_enabled` in human-owned configuration, then run bounded read-only preflight (schema introspection, repository probe, label discovery) with complete pagination and pinned node id.
- [ ] P15-E3: one effect ladder per approval, disposable identity only, no retries: create with canonical marker, attach deterministic canonical labels, add one marked comment, reopen once; each step is one fixed typed mutation plus verified read-back through the existing durable operation state machine, and any lost or unverified response ends the ceremony as durable uncertainty.
- [ ] P15-E4: bounded durable ceremony evidence (ceremony id, pinned identity and node id, policy revision, fixed executable, proof window, per-effect operation/effect ids, issue number, marker/fingerprint digests, read-back results, native type, canonical label names, final state) with no tokens, raw bodies or transcripts.
- [ ] P15-E5: human-owned `reportingTracker.write_proof` approval record (ceremony id, evidence digest, expiry no longer than 24 hours) folded into the policy revision so any edit invalidates it, consumed by the proof as the only permitted source of `write_verified`, with the existing fresh policy/executable/proof binding and the trusted asynchronous authority gate unchanged.
- [ ] P15-E6: revocation and closure: revoke the disposable credential, delete the disposable repository, retain the evidence, and leave no default-enabled write path.


### P15 portable backlog migration

- [x] P15-M1: validate exact operational manifest identities (not merely count/revision), bind new seeded stores to a canonical digest, and add an explicit revision-guarded append-only migration. Preserve all prior objectives, work-item state, acceptance evidence and custom items; reject criteria changes, removed definitions, dependency removal, collisions and malformed/cyclic manifests. Existing initialized stores are never silently reseeded. Disposable same-count identity, legacy exact-match, CAS and migration preservation/refusal tests passed; the new digest is operational rather than document-path identity. Expanded 12-file supervisor regression: 104/104, exit 0. Independent review remains M3.
- [x] P15-M2: add versioned v2 acceptance manifest with the five Plan 15 criteria and append the P15 release-evidence prerequisite to the existing release gate without removing its prior dependencies. Prove old accepted gate cannot project complete while new criteria are pending; preserve historical review evidence and existing manifest v1. This is design only, never automatic activation or acceptance. Version 1 remains unchanged. The v2 projection regression begins with all v1 criteria independently accepted, then proves the old gate requires reconciliation and only p15-taxonomy is eligible after explicit migration (same 104/104 run).
- [x] P15-M3: independently reviewed Agy `a3e0347`, including O_NOFOLLOW/fstat bounded reads, strict CLI flags, lease release and private output-parent checks. Integrated on current main as `04f3cde`; `node --test test/test-p15-m3-migration.js` passed 1/1, exit 0. No live initialized plan was mutated and no restart was performed.

Definition of done: all of A–E implemented and accepted, all commands instruct agents, correct native issue types enforced, exact deterministic labels/search and safe reopen/comment/create demonstrated, same direct-GitHub policy published, safe privacy/authorization/restart behavior proven. No claims of implementation or acceptance based on this plan alone.
