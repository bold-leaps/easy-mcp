# Plan 06 — dedicated safe local Git commit tool

Status: proposed, 2026-11-30. Independent of the bidirectional agent protocol. Base inspected: main b6a78c6. No implementation or live settings changes authorized by this document.

## Motivation and scope

Easy MCP exposes git_status, git_log and git_diff, but cannot create a commit without generic shell execution. Shell is intentionally disabled in the current deployment. Provide a narrow, local-only Git commit capability independently authorized by the human, so ChatGPT can save its own reviewed changes while shell remains off. Support nested repositories and worktrees beneath the selected project root. Do not implement push, arbitrary Git subcommands, amend, reset, checkout, force update, branch creation, merge, or remote access as part of this feature.

Existing relevant code: lib/tools.js (Git tools near lines 404–437, read-only/tool policy near 675–704), lib/security.js (folder jail and metadata protection), lib/config.js, lib/tui.js, server.js, dashboard, MCP catalog/schema machinery, existing tests. Reinspect after concurrent integration. Ordinary write_file/edit_file must still be unable to modify actual Git metadata.

## Permission and configuration

Add a distinct human-controlled Git commit permission (suggest git_commit_enabled, off by default for upgrades and new installs), independent of disableShell. Expose in TUI/dashboard with explicit description: permits local history changes to authorized repositories, no push. The generic tool toggle can still disable git_commit. Mark tool write:true, not shell:true, and never include it in READ_ONLY_TOOLS. Honor read-only, tool disablement, supervisor role, project binding and folder jail on every operation. No agent or observer role gets it automatically. Check effective policy immediately before mutation, including after any preview. Include stable capability reason codes (git_commit_disabled, read_only, disabled_by_user, etc.) and catalog change notification. Do not auto-enable shell or use a pane to circumvent the gates. The dedicated Git subprocess path is deliberately limited to reviewed built-in operations; it is not a generic command runner.

## Proposed MCP contract

Prefer a two-phase preview/commit workflow so exact paths and contents are bound to the reviewed commit. Both phases resolve a repository explicitly, not the enclosing project by accident.

git_commit_preview:
- repository: project-relative repository/worktree directory, required
- paths: explicit nonempty list of repository-relative regular-file paths (including explicit tracked deletions); no directory recursion, globs, pathspec magic, implicit all-files selection or ignored/untracked bulk adds
- message: proposed nonempty commit message; bounded UTF-8 bytes, no NUL or unsafe control characters
- expected_head: optional full object ID from prior read
- returns: preview_id, expires_at, repository identity, branch, HEAD, selected file statuses, content/diff fingerprints, bounded diff summary, staged/unrelated change warnings, effective permission, and refusal reason where applicable

git_commit:
- preview_id: required, short-lived, bound to authorized client/project/repo/branch/head/paths/content/message
- correlation_key: optional bounded client-generated identifier, scoped to operation and payload
- returns: operation_id, state (committed, refused, no_changes, unknown), repository, branch, previous_head, commit_hash if confirmed, exact committed paths, remaining change counts, receipt UTC, evidence, error code. Do not report a commit hash as successful until independently read back and verified.
- message and selected paths are bound to preview, not freely substituted at execution.

A preview is read-only and does not stage files. Its success is not a reservation. The commit call is a mutation and requires explicit user authorization in the surrounding workflow; a preview alone must not trigger a commit. No automatic committing on file write. A subsequent read-only git_commit_status(operation_id or scoped correlation key) may reconcile an ambiguous response; never retry the side effect automatically.

Example proposed workflow: preview repository "easy-mcp", paths ["docs/plans/00-agent-coordination-roadmap.md", "docs/plans/06-safe-git-commit.md"], message "Document agent coordination and safe Git commit plans"; review exact preview; call git_commit with returned preview_id; verify git_log and git_status. To commit all six earlier plans plus this plan, explicitly enumerate all seven files. Do not stage other agents' changes.

## Safe execution design

1. Resolve repository root, actual Git directory and common directory using trusted Git metadata checks. Verify worktree/repository identity against the project boundary and expected worktree. Reject bare repos, ambiguous nested repos, unapproved external metadata, symlink escapes, submodule/gitlink changes, special files, and unsafe ownership. For linked worktrees, explicitly validate their trusted metadata relationship before support; otherwise fail closed with reason. Ensure explicit file paths belong to exactly this repo, not a nested one; reject .git and other protected metadata, path traversal, absolute paths and alias escapes. Use literal path handling on all platforms, including Windows case/drive semantics.
2. Use fixed argv via execFile/spawn with shell:false, bounded timeout/output, controlled environment, no user-provided flags or commands. Review Git config sources, environment, attributes, and extension mechanisms before mutating. Disable hooks, pagers, signing, external diff/textconv, credential prompts, fsmonitor, remote helpers, and any executable clean/smudge/process filters or config-driven integrations. Git add/commit may execute repository-configured programs even without a shell; do not assume argv alone is safe. For MVP refuse repositories/configurations/attributes whose execution safety cannot be established. Do not globally rewrite user config; document compatibility. No network operations, no automatic Git identity changes. If author identity is missing, return actionable error and require human configuration.
3. Preview tracked/untracked/deleted status with machine-readable bounded output; validate path count/size caps (proposed 100 paths, 64 MiB total selected content, configurable bounded ceilings). Reject conflict/unmerged index, in-progress merge/rebase/cherry-pick, detached/unborn HEAD unless explicitly supported and tested. Initially refuse any pre-existing staged changes rather than risking inclusion or modification; unrelated unstaged/untracked work remains untouched. Detect no-op and report it, never allow empty commits. Include a bounded review summary for newly created files (ordinary git diff omits untracked files). Bind exact content/mode/deletion fingerprints to reviewed preview. Warn about potentially sensitive filenames/content; never stage secrets or ignored files automatically.
4. Serialize Easy MCP commit operations per canonical repository/worktree and coordinate with Git's actual index/ref locks. A server-only mutex cannot stop external agents or humans. Recheck HEAD, branch, index, content fingerprints, permissions and repository identity under appropriate transaction boundaries. Prefer a reviewed isolated-index or equivalent Git plumbing design that can construct exactly the selected tree and atomically compare-and-update the intended ref without disturbing unrelated index entries. Define how the ordinary index is reconciled after successful commit; reject unsafe concurrent states rather than clobbering changes. If transactional consistency cannot be established for MVP, refuse concurrent/dirty staged states and require isolated worktree. Never reset, stash, clean or overwrite other work. No silent broadening of selected paths.
5. Persist prepared operation and expected parent/tree/message binding before mutation. Record commit/ref/index evidence, including ambiguous crash/timeout states. Use atomic compare-and-swap ref update or an equivalently verified Git-native concurrency mechanism. Once a commit exists, verify parent, tree delta, selected paths and branch/ref state; distinguish object creation from successful branch update. If failure happens after ref update, report actual outcome, do not roll back history automatically. Recovery must reconcile safely and never duplicate a commit. Return bounded safe diagnostics without raw credentials or file contents in logs.
6. Keep author identity from approved Git configuration and standard timestamps; no caller spoofed authors, arbitrary environment overrides or signing prompts. Preserve normal Git metadata protection for generic file tools; only the narrow audited commit operation can create objects/update refs through Git.

## Implementation milestones

A. Add permission/config/capabilities and typed preview/status contracts; refactor current runGit read-only path only as needed. Build a separate audited mutating Git runner with fixed operations, no arbitrary argv from callers.
B. Implement repo resolution, explicit path validation, safe config/attribute policy, preview fingerprint and short-lived scoped records. Tests for nested repos and worktrees, unrelated changes, unsupported config and untracked/deletion review.
C. Implement transactional commit with durable operation IDs, expected ref/index checks, exact tree verification and replay reconciliation. Refuse ambiguous states. Add structured output schemas, tool descriptions, TUI/dashboard and docs.
D. Full regression and wire tests in temporary fixture repos, isolated config and storage. Confirm shell remains disabled. Verify MCP list/capability changes and connector rediscovery. Manual test on disposable nested repo before production use.

## Required tests

- Shell disabled + commit permission enabled: approved local commit succeeds; shell stays disabled. Read-only, disabled tool, denied role or commit permission off: no changes or subprocess side effects.
- Explicit files only: selected new/modified/deleted files committed; other unstaged/untracked files remain unchanged; pre-existing staged/unmerged changes refused; no implicit staging of ignored files.
- Nested repository/worktree correct root, wrong repo, symlink/metadata aliases, malicious pathspecs, filenames starting with hyphen, spaces/Unicode, traversal, case/sibling-boundary tests.
- Malicious or unsupported Git config, hook, filter, signing, pager, fsmonitor, external diff and environment fixtures: marker programs never execute; no network access. No config/hook modifications.
- Preview expires, content/branch/index/permission changes, concurrent human/agent commit, duplicate requests, changed payload, process death before/after ref update, lost response, disk/lock failure, and no-op. No destructive cleanup or duplicate commits.
- Verify commit parent/hash/tree and remaining index/worktree state; outputSchema matches actual results. Run full Node suite and syntax/diff checks, with no live repo modifications.
- Confirm Git metadata still inaccessible through generic file operations and role permissions remain independent of agent onboarding.

## Acceptance and rollout

A human can explicitly enable local commit permission while leaving Shell off. A supervisor can preview and commit exactly its own reviewed files within the selected repository, including nested repositories, then verify the resulting local commit. The server never executes arbitrary commands, alters unrelated work, or pushes. Unsupported or uncertain Git states fail closed with actionable reasons. Document how to disable the feature and recover an ambiguous operation without retrying.

The current seven plan documents are deliberately left uncommitted because this tool does not exist yet and Shell is off. This plan does not authorize bypassing that restriction.
