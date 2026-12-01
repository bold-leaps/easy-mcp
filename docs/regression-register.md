# Permanent regression register

This register records production failures as durable acceptance cases. Each
entry names the mechanism, the reproducing test, the correction, and the
remaining limitation.

| Failure | Mechanism | Reproducing test | Correction | Remaining limitation |
| --- | --- | --- | --- | --- |
| Idle/working oscillation | Screen fingerprints changed while the visible state did not. | `test/test-agent-observation.js`: interval/history invariance. | Reconcile structural evidence and retain privacy-safe labels instead of fingerprint meaning. | Terminal evidence remains heuristic. |
| Poll-interval-dependent classification | State changed only when a poll happened to land on a transient frame. | `test/test-agent-observation.js`: current-anchor tests. | Require current anchors and bounded fresh captures. | A missed transient cannot be reconstructed. |
| Historical report read as active execution | Old transcript prose was mistaken for current work. | historical-report observation tests. | Ignore historical prose; use current terminal anchors or verified native events. | Native events are unavailable until opt-in. |
| Liv false compaction detection | Generic context text was treated as active compaction. | context-recovery and observation negative fixtures. | Require exact current compaction evidence and scoped recovery facts. | Provider-specific UI can still be unknown. |
| Ken false working detection | Spinner/title or stale report overrode current editor evidence. | `test/test-agent-observation.js` current-footer cases. | Bottom-anchor current UI and separate title metadata from execution evidence. | Unrecognized UI remains unknown. |
| Hugo footer parsing failure | Structured footer variants were not recognized. | `test/test-zellij.js` structured footer fixtures. | Add exact Hugo/footer parser cases. | New footer variants require fixtures. |
| Antigravity identified as Claude | Mutable title/command heuristics overlapped. | Antigravity observation tests. | Prefer verified process family and explicit Antigravity anchors. | Pane metadata is not immutable identity. |
| Mutable pane metadata changed target identity | PID/command/cwd/title changed between prepare and paste. | delivery target-replacement tests; request `346b5c08-9e3c-41b2-83df-7eb98b1c72c8`. | Revalidate target immediately before terminal side effect; report uncertainty instead of sending. | Liv owns delivery-reliability changes. |
| Unknown-readiness delivery failure | Safe readiness could not be established from the current pane. | unknown-readiness delivery tests. | Keep unknown explicit; only human-policy opt-in can use bounded fallback. | No fallback proves readiness. |
| Incorrect delivery outcome | Paste/Enter outcome was ambiguous after transport failure. | delivery lifecycle uncertainty tests. | Persist prepared/attempted/unknown states and never fabricate submission. | Human reconciliation may be required. |
| Browser task selection changed on reorder | UI stored array indices instead of stable task IDs. | `test/test-tui.js` browser reorder test. | Store UUID selection and revalidate the current option. | Removed tasks require refresh. |
| Late browser response restored closed-panel credentials | Async provisioning completion mutated closed UI state. | `test/test-tui.js` late provisioning test. | Invalidate request generation on close and ignore late responses. | Browser clients can still be disconnected. |
| Native telemetry misattributed an agent | Project/client family did not prove Zellij identity. | `test/test-native-telemetry.js` verified-binding test. | Unbound by default; only human pairing with a current verified pane target can bind. | Native clients cannot independently prove pane identity. |
| Native epoch replay | Reconnect accepted old fields/events. | native telemetry epoch/replay tests. | Increment epoch, clear old events, require current instance/session/epoch. | In-memory registrations disappear on server restart. |
| Native HTTP fallthrough | `sendJson()` returned undefined, so matched routes could fall through. | `test/test-native-production-dispatch.js`. | Native handler has an explicit boolean handled contract. | Other handlers retain the existing response helper contract. |
