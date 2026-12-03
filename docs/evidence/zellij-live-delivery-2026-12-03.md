# Zellij live delivery acceptance — 2026-12-03

This evidence is for the installed, unmodified Zellij 0.44.1 transport. All
campaigns used private temporary socket directories and disposable PTY workers.
No live session, account, credential, or permission was touched.

## Completed acceptance

- `EASY_MCP_RUN_ZELLIJ_ACCEPTANCE=1 node --test test/test-supervisor-runtime-zellij.js`
  passed. The real supervisor assigned workers, survived replacement, and
  completed dependent continuation work without replay.
- Strict production profile, one worker, 10 attempts: 10/10 pasted, 10/10
  entered, 10/10 exact receipts, zero refusals and zero safety negatives.
- Strict production profile, two workers, 10 attempts: 10/10 pasted, 10/10
  entered, 10/10 exact receipts, zero refusals and zero safety negatives.

## Concurrent boundary found

The four-worker and seven-worker 10-attempt strict profiles each encountered a
single safe refusal after a current own paste was rendered with the merged
token `summarizethem`. The receiver showed the pasted text, but the post-paste
composer proof was not exact, so Enter was not attempted. The seven-worker
profile recorded 9/10 submitted, 10 pastes, 9 Enters, exact receipts for the
accepted requests, and no duplicate or wrong-pane effects. This is the known
Liv-owned flattened/merged Codex parser boundary from the release plan; it was
not bypassed or reimplemented in the Ken harness workstream.

After Liv's `36cb3d3` parser/settling correction, the sequential four-worker
profile still recorded 9/10 submitted, 10 pastes, 9 Enters, and one safe
`partial_own_paste` refusal on the same merged `summarizethem` rendering. The
correction improved bounded recognition and redraw settling but did not yet
make this exact concurrent layout pass.

The attempted 1,000-attempt one-worker strict campaign reached 300/1,000 with
no reported delivery failures before the disposable job was externally
terminated with exit 143; it produced no valid final campaign result and is not
claimed as a pass.

## Harness correction

`scripts/plan14-production-volume.js` now reaps only processes whose command
line contains that campaign's private temporary root or socket directory. It
also performs an exact-PID hard cleanup when Zellij loses the session registry,
preventing failed concurrent startup from contaminating later profiles. No
broad name-based process kill is used.

## Remaining acceptance boundary

The strict transport and continuation harness is restart-ready for the proven
profiles, but the concurrent flattened-render case remains release-blocked
until Liv's parser correction accepts only a safely proven current composer.
The safe refusal behavior is preserved: no blind Enter, retry, or historical
substring match is introduced.
