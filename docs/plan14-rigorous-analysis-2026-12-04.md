# Plan 14 rigorous-run analysis — 2026-12-04

Source evidence: `/tmp/easy-mcp-ken-rigorous-1000-1-20261204.json` and its
retained checkpoint. The run used one disposable Zellij pane (`pane 0`) and
the inert receiver. It was not a release pass.

The first two eligible attempts that did not submit were:

1. Index 1, request `b6badaef-682d-9145-5e0d-290b1717b225`: the target became
   `unknown` before delivery. No Enter/read receipt exists. The independent
   screen captured after refusal was the bounded prompt footer (`Ask Codex to
   do anything`, `GPT-5 medium · /tmp`) with no verified composer payload.
2. Index 16, request `fd77e0b7-647c-25f9-dc94-f131ff1ea597`: the target was
   eligible initially, but the post-paste composer remained a partial own paste
   and never reached verifiable ownership. No Enter/read receipt exists.

The intervening cascade was indexes 2–5 (`unknown`), indexes 6–15 submitted
successfully, then index 16's partial-paste refusal. Indexes 17–999 contain
983 ordinary `draft` refusals. The receiver independently recorded 12 paste
events, 11 Enters, and 11 instruction reads for 11 exact receipts. Therefore
the missing Enter/read is an observed effect mismatch, not a healthy refusal
or a successful consumption. The old harness's `consumed:false` flags were
also caused by unnormalized pane/session identity comparison and are corrected
in the follow-up candidate.

The corrected gate no longer treats accidental refusal-category counts as
independent negative acceptance. Deliberate negative cases must be supplied as
per-case records with `status: "passed"`, `unexpected_effect: false`, exact
target/session provenance, and independent receipt totals. Missing cases keep
the release gate failed.

