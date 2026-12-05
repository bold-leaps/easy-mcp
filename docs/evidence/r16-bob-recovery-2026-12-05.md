# Plan 15 R16-Bob branch reconciliation and recovery — 2026-12-05

Independent read-only review of the two remaining R16 Bob tips, plus a bounded
recovery of the only content that exact main did not already carry.

## Exact inputs

- Canonical main: `1e9cf8e` (`main`, 23 commits ahead of `origin/main`
  `f100b07`; the merge base with origin is `f100b07`).
- Reviewed tips:
  - `campaign/r16-bob-20261204` = `7c5f3c1`, worktree
    `/root/repos/ai/easy-mcp-r16-bob` (clean, no ignored content).
  - `campaign/r16-bob-proof-20261204` = `85444b8`, worktree
    `/root/repos/ai/easy-mcp-r16-bob-proof` (clean; only ignored
    `playground/logs/2026-12-04_*.log` runtime artifacts, left untouched).
- Recovery worktree: `/root/repos/ai/easy-mcp-r16-bob-recovery-20261205` on the
  new branch `campaign/r16-bob-recovered-20261205`, created from `1e9cf8e`.
  `main`, `origin/*`, `refs/review/*`, `refs/stash` and both old tips were not
  modified, merged, deleted, pushed or restarted.

## Disposition of `campaign/r16-bob-20261204` (`7c5f3c1`) — superseded

13 branch-only commits since merge base `adbc898`; 105 commits behind main. The
branch touches 22 files, and every one of them already exists on main:
`lib/github-issue-tracker.js`, `issue-report-budget.js`,
`issue-report-policy.js`, `issue-report-request.js`, `issue-report-service.js`,
`issue-report-store.js`, `issue-reporting.js`, `issue-report-taxonomy.json`,
`persistent-store.js`, plus their suites. Blob comparison against main shows
`lib/issue-reporting.js`, `lib/issue-report-budget.js`, `lib/issue-report-policy.js`,
`lib/config.js`, `test/test-github-issue-effects.js` and
`test/test-github-issue-tracker.js` identical, and every differing file is a
strictly older revision of what main integrated (main's service adds the role
gate, policy gate, durable admission budget and sanitized projection; main's
taxonomy adds the restart operation; main's request/store/lock suites are
supersets). The eight differing suites hold 66 branch test titles against 77 on
main, and only one branch title is absent from main,
`internal operations and exact operation components canonicalize directly`,
which no main suite pins. Its older
`docs/issue-reporting.md` (P15-A contract prose) was intentionally replaced on
main by the operator reporting policy; the contract prose lives in Plan 15
sections 4-5. Nothing else is unique, so nothing else was recovered.

Recovered item: the direct internal-operation canonicalization control
(`recovery.context` canonicalizes for a direct writer, is never a catalog tool,
and a mismatched component refuses with `CANONICAL_METADATA_CONFLICT`).

## Disposition of `campaign/r16-bob-proof-20261204` (`85444b8`) — stale but useful

8 branch-only commits since merge base `0b633dc`; 28 commits behind main; 6
commits are not patch-equivalent in main. Four files exist nowhere on main and
were the only useful gap: `lib/github-issue-proof.js`,
`lib/github-issue-report-service.js`, `test/test-github-issue-proof.js`,
`test/test-github-issue-report-service.js`. Its
`lib/github-issue-tracker.js` and reporting suites are older revisions of main
(main additionally carries `issue-report-runtime.js`, `issue-report-result.js`,
`issue-report-guidance.js`, `issue-report-tools.js`, `server-restart.js`), so
they were not recovered.

Adaptations required by main's newer policy, applied during recovery:

- Capability discovery moved out of `probe()` into a separate fixed read-only
  `labelDiscovery()` query. `probe()` keeps
  `write_capability: 'read_only_adapter'` and `label_capability:
  'unprobed_read_only'`, so main's existing pinned probe assertion and the
  truthful "adapter never writes" statement stay intact.
- The tip's label capability fields (`viewerCanCreateIssues`/`Update`/`Label` on
  `Repository`) were replaced by
  `viewerMutationCapabilities{createIssue,updateIssue,labelIssue}`. Neither
  spelling is verified against a live API here; both fail closed — an unknown
  boolean stays `false` and a rejected field becomes `GH_API_ERROR`.
- The tip's `LA_[A-Za-z0-9]+` narrowing and its deletion of the `label`-kind
  preflight validation were rejected; main's `^LA_[A-Za-z0-9_-]+$` requirement
  and its create/label preflight checks are preserved unchanged.
- The factory now hands main's `createIssueReportService` the discovered label
  node IDs and passes through the durable `budget` and `allowed_roles`, so main's
  policy gate, native-type mapping, role gate and admission budget all still run.
- Proof TTL is clamped to the capability gate's own 30-second bound and proof
  evidence is policy-revision bound; a local longer TTL cannot outlive
  `reportingCapability`.
- The tip's `server.js` wiring (`createGithubIssueProof` refresh timer plus
  `createService`) was **not** recovered. `server.js` is untouched: `getProof`
  and `createService` remain unwired, so `reportingCapability` stays
  unavailable and no tracker is activated. Activation stays Plan 15 P15-E
  (owner decision) work.
- The tip's factory-level `status()` path was dropped: main already serves
  owner-scoped receipt reads through the runtime's `readReceipt`.

## Verification (fixture-only, targeted)

Every tracker used is an in-process stub or a hermetic fake-`gh` `execFile`; the
journal and budget live in a `mkdtemp` directory via
`EASY_MCP_AGENT_STORAGE_DIR`. No `gh` process, no network call, no repository
access, no real tracker state, and no server or supervisor restart.

- `node --test test/test-github-issue-tracker.js` → 10/10, exit 0 (2 new label
  discovery controls).
- `node --test test/test-github-issue-proof.js` → 4/4, exit 0 (new suite).
- `node --test test/test-github-issue-report-service.js` → 5/5, exit 0 (new suite).
- `node --test test/test-issue-reporting.js` → 18/18, exit 0 (1 recovered control).
- Combined 16-file reporting lane (`test-github-issue-tracker`,
  `test-github-issue-effects`, `test-github-issue-proof`,
  `test-github-issue-report-service`, `test-issue-report-budget`,
  `test-issue-report-policy`, `test-issue-report-request`,
  `test-issue-report-result`, `test-issue-report-runtime`,
  `test-issue-report-service`, `test-issue-report-store`, `test-issue-reporting`,
  `test-issue-reporting-catalog`, `test-issue-reporting-errors`,
  `test-issue-reporting-wire`, `test-persistent-store-locks`) → 120/120, exit 0.

## Blockers (not worked around)

- P15-B6b/B6c: no owner-approved disposable tracker identity or enabled native
  issue types are available in this environment, so live capability proof, label
  bootstrap and effect acceptance remain unproven; the GraphQL capability field
  spelling is unverified against a live API.
- P15-C5b/C6b and P15-D3b/D4 integration remain open as recorded in Plan 15;
  none of that is claimed here.
- Activating the recovered proof/factory in `server.js` is deliberately left to
  an owner decision (P15-E). Recovery does not make reporting available.

## Final integration review

Integrated against main `add2bf8` with the proof-cache correction at
`244799f`. Failed refresh, superseded refresh, expiry and clock rollback
discard cached proof. Reporting remains unwired; no live tracker was queried.

- Focused reporting tests: 38 passed, exit 0.
- Initial full run (concurrency 2): 661 passed, one failed, 12 skipped.
  The existing exact-process restoration test lacked an initial durable grant.
- Isolated restoration rerun: 2 passed, exit 0.
- Complete serial rerun at `244799f`: 662 passed, zero failed, 12 opt-in
  skipped, exit 0 (674 total). The initial transient failure is retained
  in the local cleanup evidence logs, not hidden.
