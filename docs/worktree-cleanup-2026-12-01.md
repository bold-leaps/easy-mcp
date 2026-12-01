# Easy MCP worktree cleanup — 2026-12-01

Audit scope: registered Git worktrees under `/root/repos/ai/easy-mcp` and
`/root/repos/ai/easy-mcp-*` only. `/tmp/easy-mcp-*`, PiG repositories, BOS
repositories, private backups, branches, services, and settings were not
modified.

## Removed

| Original path | HEAD/ref | Rationale | Action | Recovery |
| --- | --- | --- | --- | --- |
| `/root/repos/ai/easy-mcp-browser-release-final` | `0de7677a0c6f` / `release/browser-manual-v1.2-final` | Clean tracked tree; no untracked or ignored data; no active process cwd; HEAD is an ancestor of `main`. | Removed with plain `git worktree remove`; branch preserved. Apparent disk space saved: 914 KiB. | `git worktree add /root/repos/ai/easy-mcp-browser-release-final release/browser-manual-v1.2-final` |

## Explicitly retained

These are protected by the task or contain active/recovery work:

- `easy-mcp` (`main`, `39103f61fae7`), including all existing untracked `docs/plans/*.md`.
- `easy-mcp-state-detection-review` (`39103f61fae7`), Liv’s active working tree with tracked and untracked changes.
- `easy-mcp-browser-tui-review` (`4fbceb5df24d`), the corrected Browser TUI candidate; it has active test/tunnel processes and ignored generated data.
- `easy-mcp-native-adapters-review` (`08bc60611bb7`), unmerged checkpoint.
- `easy-mcp-browser-server-next` (`88a2bda2006e`), unmerged unique server work.
- `easy-mcp-plan04-reliability` (`58cf3ddfaed5`), unmerged checkpoint.
- `easy-mcp-baseline-575556a`, `easy-mcp-main-recovery-review`, and `easy-mcp-plan07-review`, retained recovery/review snapshots.

## Retained unique or unreviewed work

The following remain because ancestry/patch checks show unique or unreviewed
commits, or because they are named active workstreams:

`easy-mcp-browser-delivery-followup`, `easy-mcp-browser-delivery-next`,
`easy-mcp-browser-manual-candidate`, `easy-mcp-browser-manual-hardening`,
`easy-mcp-browser-manual-hotfix`, `easy-mcp-browser-manual-onboarding-ui`,
`easy-mcp-browser-manual-release-blocker`, `easy-mcp-browser-onboarding`,
`easy-mcp-browser-release-a0da`, `easy-mcp-codex-prompts`, `easy-mcp-hugo-fix`,
`easy-mcp-hugo-footer-413`, `easy-mcp-plan01-candidate`,
`easy-mcp-plan01-dashboard`, `easy-mcp-plan01-integrated`,
`easy-mcp-plan01-recovery`, `easy-mcp-plan08`, `easy-mcp-release-candidate-review`,
`easy-mcp-release-packaging`, `easy-mcp-release-packaging-final`,
`easy-mcp-ui-integration-review`, and `easy-mcp-unknown-readiness-review`.

The detached `easy-mcp-unknown-readiness-review` was not removed because it
has six unique commits and no archival ref was created without stronger proof
that the superseding candidate fully preserves its value.

## Retained integrated trees with uncertain ignored data

These have no tracked changes and their commits are integrated or patch-equivalent,
but they contain ignored logs, dependencies, or other generated data. They were
left in place because the audit could not prove those ignored contents were
disposable user data:

`easy-mcp-browser-candidate`, `easy-mcp-browser-delivery-candidate`,
`easy-mcp-browser-extension`, `easy-mcp-browser-feed`,
`easy-mcp-browser-release-final2`, `easy-mcp-browser-release-verification`,
`easy-mcp-codex-footer-fix`, `easy-mcp-corrective-gates`, `easy-mcp-integrate`,
`easy-mcp-integrate-recovery`, `easy-mcp-integrate-registration`,
`easy-mcp-integrate-session-clock`, `easy-mcp-integrate-tui`, `easy-mcp-ken`,
`easy-mcp-ken-live`, `easy-mcp-ken-session`, `easy-mcp-liv`,
`easy-mcp-liv-lifecycle`, `easy-mcp-liv-previews`, `easy-mcp-liv-recovery`,
`easy-mcp-liv-registration`, `easy-mcp-liv-tui`, `easy-mcp-pig-browser-release`,
`easy-mcp-release-candidate`, `easy-mcp-safe-git-commit`, and
`easy-mcp-unknown-readiness-final`.

## Second pass

Patch equivalence was checked with `git cherry main <branch>`, not ancestry alone. Retired branches were preserved under `refs/archive/worktree-cleanup-2026-12-01/` before their worktrees and original branch refs were removed. Meaningful uncommitted planning documents were committed into their archive refs; disposable `playground/` and `node_modules/` contents were not archived.

The saved Codex prompt-policy persistence change was integrated into `main` while preserving the existing atomic config writer. An older stale-base integration attempt was detected before finalization; its complete tip is archived at `refs/archive/worktree-cleanup-2026-12-01/unsafe-integration-attempt`, and `main` was restored to the verified checkpoint before the safe integration.

Liv’s active `easy-mcp-state-detection-review` worktree was explicitly skipped. The corrected Browser TUI, native adapters, browser-server-next, and plan04 worktrees also remain registered.

No force removal, push, restart, live setting change, or external contact was performed.

## Final consolidation pass

The corrected Browser TUI commits `cbaaa6a` and `4fbceb5` were integrated into `main`. Plan04 diagnostics and tests from `58cf3dd`, plus browser-server-next’s fail-closed enrollment requirements and negative tests from `05262b3` and `88a2bda`, were integrated before retiring both source worktrees and branches.

The only registered worktrees remaining are `easy-mcp`, `easy-mcp-state-detection-review`, and `easy-mcp-native-adapters-review`. The state-detection worktree had an uncommitted `test/test-tui-headless.js` change and was not touched.
