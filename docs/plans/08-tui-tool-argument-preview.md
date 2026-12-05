# Plan 08 — TUI recent activity argument previews

Status: proposed, 2026-11-30. Independent UI enhancement. No source changes, live configuration changes or server restart are authorized by this document.

## Objective

Use the remaining horizontal space in each Recent Activity row to display a useful compact preview of the tool arguments. Preserve the existing time, tool name, success/error status and duration. Keep exactly two terminal display cells reserved as minimum padding inside each border, left and right. Fit every row on one line; append three literal ASCII dots (...) whenever the preview cannot fit in full. Recompute the available space when the terminal is resized.

## Current implementation (inspected)

- lib/stats.js: recordCall(tool, ok, ms) retains the latest 100 calls as { ts, tool, ok, ms } and writes a tool_call log containing name, outcome and duration. There is currently no argument preview.
- lib/tools.js: callTool records successful and failed calls around tool.run. Existing permission failures before this block are not recorded in the same way.
- lib/tui.js: renderTuiView calculates boxW and innerW and formats Recent Activity around lines 409–424. Existing row(content) wraps content with one space beside each border, measures terminal width using stringWidth, and truncates overflow with a single Unicode ellipsis after stripping ANSI. It currently prepends two additional spaces to activity rows. Do not rely on this generic overflow behavior for the new preview.
- server.js: getStats() is passed to dashboardData for /api/dashboard and /api/status. Inspect the complete dashboard/TUI data flow before exposing any additional field. Argument previews must not become an accidental public API or log disclosure.
- Existing test/test-tui.js includes recentCalls fixtures. Extend those tests rather than introducing a separate renderer.

## Target layout

Examples, using safe illustrative arguments (not actual live data):

```text
│  21:40:01  read_file    ✓ OK   (12ms)  path=lib/zellij.js lines=118-135  │
│  21:40:02  git_status   ✓ OK    (8ms)  path=easy-mcp                    │
│  21:40:03  agent_task   ✓ OK  (901ms)  agent=Ken text=[1240 bytes]      │
│  21:40:04  search_files ✗ ERR  (18ms)  path=docs/plans query=registr...  │
```

These illustrate ordering, not fixed field widths. Use the existing time format, status colors/icons and duration format; do not make a breaking change to their meaning. The argument preview follows duration, separated by two spaces when present. Arguments should be visually secondary (e.g. gray/dim, while remaining legible). Do not add a separate row per tool or reduce the existing activity row budget.

## Width and truncation rules

Measure terminal display cells, not JavaScript UTF-16 length, bytes or ANSI sequence length. Let W be the actual box width (including borders). Usable activity content is W - 2 border cells - 4 padding cells = W - 6. The existing row helper already supplies one interior space on each side; account for this rather than adding two more on both sides. Construct a row with one additional reserved leading and trailing space inside the helper, or introduce a dedicated activity-row formatter. Left padding is exactly two spaces after the left border. Right padding is at least two spaces before the right border; unused space remains blank. Retain the outer terminal margin and avoid last-column autowrap.

Algorithm:
1. Build metadata prefix with time, tool, status and duration; compute its visible width ignoring ANSI.
2. Let remaining = max(0, W - 6 - visibleWidth(prefix) - 2 separator cells).
3. If safe preview is empty or remaining is zero, omit the separator and preview.
4. If full sanitized preview fits, render it unchanged. If longer and remaining >= 3, reserve exactly three cells for ASCII "...", then take the longest whole-grapheme prefix fitting remaining - 3. If there are exactly three cells, "..." alone is sufficient. If fewer than three cells remain, omit preview rather than displaying incomplete truncation marker.
5. Account for upstream summary truncation as well: retain a boolean preview_truncated if generation hit its storage budget, and append "..." when any safe displayable text was omitted, even on a wide terminal. Redacted fields are not truncation; show their explicit placeholders.
6. Pad the assembled row to the exact box width without letting row(content) add a second ellipsis or cut status colors. Color/style only after clipping plain text and reset before padding/border.
7. For narrow terminal sizes prioritize the existing metadata. Omit the preview first. If metadata alone cannot fit, use a compact existing-metadata layout (shorter spacing/time as needed, preserving status and duration where feasible), then safely truncate only the tool name with "..." if necessary. Preserve borders and padding. Keep existing minimum-window behavior; verify no width overflow at minimum accepted sizes.

Use existing width functions where correct; extend with grapheme-safe segmentation (Intl.Segmenter if supported, verified fallback) and terminal cell width support for CJK, combining marks, emoji/ZWJ and variation selectors. Ensure width accounting for ANSI-colored metadata matches actual terminals. Never split a surrogate pair, grapheme or ANSI sequence. Sanitize tabs, CR/LF, ANSI/OSC/control sequences and directional controls before measuring; render all previews as inert single-line text.

## Useful and safe argument summaries

Generate a compact per-tool allowlisted summary before calling tool.run, and record only the sanitized result. Keep it bounded (proposed maximum 512 UTF-8 bytes / 256 display cells, plus truncation flag). Do not serialize arbitrary arguments wholesale or retain a reference to the original mutable argument object. Prefer stable field order and clear compact labels. Examples:

| Tool | Suggested preview |
| --- | --- |
| read_file | path=lib/tools.js lines=400-437 |
| read_files / write_files | files=3 first=docs/plan.md |
| write_file | path=docs/plan.md content=[2100 bytes] |
| edit_file | path=lib/stats.js old=[80 bytes] new=[120 bytes] |
| delete_file | path=docs/old.md |
| list_directory / git_status / git_log / git_diff | path=easy-mcp limit=10 (when applicable) |
| search_files | path=docs query=[redacted by default; optional approved short query] |
| agent_status / agent_task / send_agent_message | agent=tab:7/pane:7 mode=auto text=[1240 bytes] |
| agent_task_status | task=<bounded ID> |
| binary tools | path=assets/icon.png data=[base64 omitted] |
| execute_command / start_job | command=git status --short (bounded owner-visible preview) |
| fetch_url | host=example.org (only verified safe public hostname, no path/query/token) |
| get_capabilities | no arguments; blank preview |
| new or unclassified tools | args=N or no preview; no raw values |

Paths may themselves reveal sensitive data. Use project-relative paths when safe; suppress protected/credential-like paths, external absolute paths and suspicious secret-bearing values. Explicitly redact passwords, tokens, authorization headers, cookies, credentials, private keys, signed URLs, full prompts, instructions, file contents, agent summaries, pairing secrets and base64. Future role/registration/observer tools and Git commit tools must have their own allowlist or safe default; never reveal token, pairing proof or commit message by default. Display placeholders/lengths where useful. Bound recursive processing, large arrays, invalid input and malformed values. Unknown arguments never become visible just because their name is not on a blacklist. Owner correction (2026-12-05): show actual shell command text in the authenticated local management activity preview, including for failed calls. This supersedes blanket command omission. Command previews can contain sensitive text; do not copy them into persistent audit logs or public/MCP responses. Keep existing terminal-control sanitization, size bounds and visibility toggle. Preview generation must never alter argument values or cause an otherwise valid tool call to fail; on formatter failure use no preview.

## Data flow and configuration

- Add a pure buildToolArgumentPreview(toolName, args) helper with unit tests and explicit allowlist. Prefer project-local sanitized context supplied by existing gate where necessary.
- Extend recordCall with optional safe preview string and truncation flag; retain backwards compatibility with existing call sites and old recentCalls records.
- Build the sanitized preview once at dispatch (before execution), then record same preview for success/failure. Preserve existing counters, timestamps, order and duration semantics. Do not change tool permissions or log previously rejected operations merely as a side effect of this feature.
- Add a human-visible TUI setting "Show tool argument previews", proposed default on for sanitized non-sensitive previews; off yields the old metadata-only feed. If detailed search queries are desired, require a separate explicit opt-in and retain secret redaction. Avoid storing raw arguments even when disabled; do not introduce a raw-debug mode in this feature.
- Keep previews in bounded in-memory recent activity, not persistent playground logs by default. Existing logger continues to receive tool, ok, duration only. If dashboard/API transport is needed to deliver preview to TUI, expose sanitized previews only via the authorized local management data path; audit access and response caching. No MCP supervisor/agent/observer or public status endpoint should expose unrelated tool arguments as a result of this change. Preserve older TUI compatibility when field is absent. Dashboard can optionally reuse the sanitized preview later; no dashboard layout changes are necessary for initial implementation.

## Implementation steps

1. Inspect current renderer width helpers, TUI/dashboard polling and authorization, and call recording integration after ongoing branch merges.
2. Implement bounded safe preview formatter and stats field; wire both successful and failed tool calls.
3. Implement a pure activity-row renderer respecting actual box width and two-cell interior padding, reuse existing theme and row budget.
4. Add show/hide setting and documentation, integrate with existing config and TUI controls without changing shell/file/agent permissions.
5. Run isolated unit, rendering, data exposure and regression tests; verify interactive resizing in a disposable terminal. Commit locally in a separate branch/worktree, then integrate normally.

## Acceptance and regression tests

- Exact row widths, left/right two-cell minimum padding, no wraps at terminal widths 45, 50, 60, 80, 100, 120, 160 and resize transitions; use display-cell assertions, not .length.
- Fit exactly, short preview, long preview, exactly three remaining cells, fewer than three, no arguments, metadata-only row, very long tool name/duration, and upstream truncation flag. ASCII "..." exactly once when truncated, never the existing Unicode ellipsis for argument previews.
- Status icons/colors and duration visible when space permits; valid ANSI resets and no style leaks into borders. Old recentCalls fixture without preview remains readable.
- Unicode paths, combining characters, CJK, emoji and control sequences; no broken graphemes, malformed UTF-8 or terminal injection. Newlines/tabs never add rows.
- Correct useful allowlisted summary for read/write/edit/search/agent/Git/binary tools; unknown/new tools, oversized payload, secret-bearing URL/path, authorization/pairing fields and sensitive nested data never leak.
- Tool success/error counts, latency and dispatch unchanged; formatter errors do not fail valid operations; disabled display mode hides previews; recentCalls bounded to existing retention.
- No raw arguments in logger, MCP results, public status or unauthorized observer feed. Verify management transport is appropriately scoped. No live credentials or real repository data in fixtures.
- Full Node suite and syntax/diff checks. Manual TUI smoke with safe fixture calls in narrow and wide terminal sizes.

Acceptance: the operator can tell what each tool was operating on from a useful bounded single-line argument preview, with literal three-dot truncation, minimum two-cell interior padding on both sides, no loss of existing metadata at ordinary widths, and no secret disclosure.

## Owner correction — shell command visibility (2026-12-05)

- [x] P08-CMD-01: Display bounded actual command text for execute_command and start_job, preserve inert single-line rendering and truncation; verify success/failure, visibility toggle, and local-admin-only delivery.
- [x] P08-CMD-02: Verify focused and integrated regression tests and independent review before live restart.

Local HTTP acceptance (2026-12-05): an isolated server executes a bounded command and starts/reaps a disposable short job. Exact previews appear only in the authenticated local management feed; unauthenticated, MCP-token-only and forwarded requests are refused. The feed is no-store, the disabled preview setting returns activity metadata only, and persistent tool-call logs contain neither command. Focused TUI/HTTP tests 19/19. Independent review, integrated verification and live applicability remain P08-CMD-02.

Reconciliation review (2026-12-05): the supervisor personally reviewed the branch against integrated main, including the authenticated local-admin boundary, `no-store` response, disabled-preview metadata projection and persistent-log exclusion. The integrated HTTP/TUI regression passes. No live restart or live command-preview acceptance was performed in this reconciliation.
