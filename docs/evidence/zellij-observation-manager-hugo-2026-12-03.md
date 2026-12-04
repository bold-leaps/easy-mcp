# Plan14 observation-manager candidate

Date: 2026-12-03
Branch: `campaign/final-hugo-20261203`
Base: `0ba82ba440a984d7acbb9e974fc75bd4a6ee5efe`

This candidate replaces per-capture subscriptions with one bounded stream per
pane. A delivery establishes an initial viewport baseline, records a local
monotonic sequence and epoch, and accepts only a later changed viewport from
the same pane binding and after the paste effect began. Wrong-pane events,
stale frames, disconnected sources, replaced bindings, and revoked delivery
attempts are not accepted. Physical row folding is performed only when the
reported pane width proves a full-width wrap; flattened screen dumps remain
strict and do not receive whitespace normalization.

## Verification

Focused command:

```text
node --test test/test-zellij-capabilities.js test/test-agent-observation.js test/test-zellij.js
```

Result: 50/50 passed. The opt-in real upstream test also passed against
`/usr/local/bin/zellij` 0.44.1:

```text
PLAN14_RUN_REAL_ZELLIJ=1 EASY_MCP_ZELLIJ_BIN=/usr/local/bin/zellij \
  node --test test/test-plan14-zellij-integration.js
```

The manager tests cover stale first viewport, foreign pane events, reconnect
epochs, slow/partial redraws, binding invalidation, concurrent waiters, and
measured ASCII/Unicode row folding. The existing matcher regression continues
to reject the literal collapsed token `summarizethem`.

## Disposable strict measurements

These are small diagnostic samples, not the 1000-attempt release campaign.
They use `scripts/plan14-production-volume.js`, the actual production
controller, private Zellij sockets, and inert Codex-shaped workers.

| panes | attempts | result | paste-to-Enter | resources |
| ---: | ---: | --- | --- | --- |
| 1 | 1 | 1/1 submitted, exact receipts, 1 Enter | p50/p95/p99/max 625 ms | 2 application processes; app RSS 148956 KiB |
| 2 | 10 | 10/10 submitted, exact receipts, 10 Enters | p50 966; p95/p99/max 1192 ms | 3 application processes; app RSS 220976 KiB |
| 4 | 10 | 10/10 submitted, exact receipts, 10 Enters | p50 1448; p95/p99/max 5640 ms | 5 application processes; app RSS 355992 KiB |
| 7 | 10 | 8/10 submitted; 2 safe unknown-readiness refusals; 8 exact receipts; 2 receipt timeouts | p50 2095; p95/p99/max 8318 ms | 8 application processes; app RSS 555220 KiB |

The 7-pane result is not a 10/10 healthy pass: two attempts were safely
refused as unknown readiness, two worker receipts timed out, and the harness
reports those missing receipts as bounded outcomes. No unsafe Enter was
observed. The updated harness no longer throws at the all-receipts barrier,
so per-pane refusals and resources remain visible. These are small diagnostic
samples, not the 1000-attempt release target. Liv should hold integration of
`0ba82ba` until this freshness and measurement review is accepted by the
strict-harness owner.
