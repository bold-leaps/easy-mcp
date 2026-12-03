# Plan 14 production-coordinator volume evidence

Date: 2026-12-03 UTC
Zellij baseline: `zellij 0.44.1`
Fixture: `fixtures/plan14-codex-worker.js` in one isolated, full-width disposable Zellij pane
Command:

```text
PLAN14_RUN_PRODUCTION_VOLUME=1 PLAN14_VOLUME_COUNT=1000 \
  NODE_PATH=/root/repos/ai/review-liv-delivery-inventory/node_modules \
  node scripts/plan14-production-volume.js
```

The campaign exercised the real `createZellijController.sendMessage` transaction,
including pane identity verification, instruction-file creation, paste, current
composer verification, Enter, durable delivery evidence, and receipt inspection.
The worker treats the delivered instruction as inert test data; it does not
execute the payload. The campaign used the explicitly authorized
`allow_unknown_readiness` path when the terminal adapter reported uncertainty,
while retaining every refusal in the result.

Result:

```json
{
  "count": 1000,
  "eligible": 1000,
  "submitted": 1000,
  "refused": 0,
  "receiver": { "pasted": 1000, "entered": 1000, "read": 1000 },
  "latency_ms": { "p50": 332, "p95": 571, "p99": 791, "max": 2262, "samples": 1000 }
}
```

The campaign is intentionally single-pane for statistical delivery measurement;
concurrent pane targeting is covered separately by the installed-Zellij
supervisor acceptance test. The harness also supports controlled concurrent
panes with `PLAN14_VOLUME_WORKERS=2`; a 10-trial two-pane run completed with
10/10 submitted, 10/10 pasted, entered, and read, and `exact_receipts: true`.
Each accepted request now retains its request ID, instruction reference, and
transport evidence, and the final wait compares the complete set of expected
instruction references with the receiver's set before the run can pass.
The campaign uses a disposable socket, session, project, and storage root and
removes them on completion.

Browser/TUI acceptance boundary: the bounded browser worker, HTTP, queue,
restart, revocation, packaging, and DOM/VM suites pass, and the headless TUI
suite passes with the installed `@xterm/headless` dependency. Chrome is
installed, but the repository has no browser automation harness and the
browser contract deliberately has no real ChatGPT composer or Send path;
therefore no live browser-account or automatic-prompt acceptance is claimed.
