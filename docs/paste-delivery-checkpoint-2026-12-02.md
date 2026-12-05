> Historical branch evidence, not current operating instructions. Source: `8d2a303`. Later main integration supersedes this snapshot.

# Paste delivery checkpoint — 2026-12-02

Review branch: `review/ken-paste-verification` from main `ffcebed`.

This checkpoint hardens the shared Zellij paste transaction without contacting
agents or enabling live service behavior. After Zellij accepts paste, the
controller performs at most three bounded, read-only pane/screen recaptures,
waiting 100 ms between attempts for a client redraw. It never retries paste or
Enter. Each recapture revalidates authorization, complete target inventory,
session/pane/process continuity, and the pre-paste client family. The exact
file-backed instruction is matched against the current composer, including
bounded wrapped Codex rows; menus, conflicting drafts, work, background work,
replacement, revocation, family changes, and uncertain captures fail closed.

Delivery records now distinguish `paste_accepted` with `enter_attempted: false`
from `enter_attempted`/unknown outcomes. The instruction file is retained for
24 hours while its delivery remains unresolved, versus the normal one-hour
retention, and is then removed. Diagnostics record only request/agent IDs,
attempt number, detector, readiness, composer state, and match outcome; no
instruction text or screen content is logged.

Validation:

- `node --test test/test-agent-observation.js test/test-zellij.js`: 54 passed, 0 failed.
- `node --test test/test-zellij.js`: 40 passed, 0 failed.
- `node --test --test-concurrency=1`: 351 passed, 1 failed because `@xterm/headless` is unavailable for `test/test-tui-headless.js`; the browser negative fixture's intentional build error is enclosed by a passing test.
- New production-shaped regressions cover changing Agy footer, delayed wrapped Codex redraw without process identity, exact own-text mismatch, no Enter after paste verification failure, and bounded unresolved-file retention.

No main work, active agent, service, credential, permission, or remote state
was changed. Main's uncommitted controller/Liv changes remain outside this
branch for reconciliation.
