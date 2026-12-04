# Packaging test results

- Browser-focused regression suite: passed (55 tests)
- Full repository bounded suite: 400 passed, 3 failed, 2 skipped; failures are outside this browser change (`test/test-git-review.js` and an unrelated server-version assertion under concurrent dirty work)
- Optional headless TUI suite: passed
- Per-process timeout: 120000 ms
