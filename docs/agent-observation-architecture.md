# Agent observation architecture

## Decision

Easy MCP now treats a terminal capture as one observation of several independent
state dimensions. It does not derive execution state from elapsed time,
fingerprint changes, or words found anywhere in scrollback.

The pipeline is:

1. Zellij supplies pane metadata and a bounded current screen capture.
2. `identifyClient` identifies the client from current pane metadata only.
3. A family adapter interprets current interface anchors: composer/footer,
   active progress markers, menus, drafts, and background indicators.
4. The reconciler produces independent execution, readiness, composer, menu,
   background, task, source, and freshness fields.
5. Delivery policy consumes those fields and preserves the explicit
   `allow_unknown_readiness` escape hatch for authorized, freshly verified
   targets.

The previous observation may still be retained for cache invalidation and
diagnostics, but it is not an input to semantic classification. Therefore the
same screen and pane identity have the same semantic result at any polling
interval.

## State dimensions

`execution_state`, `input_readiness`, `composer_state`,
`interactive_menu_state`, and `background_activity` are deliberately separate.
An agent can be working and interruptible, idle but not ready, or unknown while
still eligible for the authorized unknown-readiness policy. A task lifecycle is
not inferred from a live terminal state.

Every result also reports `client_family`, `client_identity_source`,
`observation_source`, `observation_freshness`, confidence, and sanitized
evidence labels. No raw terminal capture is written to the readiness log.

## Adapters

The current terminal adapters are Codex, Pi/PiG, Antigravity, and a conservative
generic fallback. Antigravity recognizes its current CLI footer, accept-edits
mode and composer. Permission menus are not treated as ordinary input. Codex
model-selection menus and flattened completion footers remain distinct from
ordinary prompts. Pi/PiG editor recognition is anchored to the active usage and
project footer, including a zero-token fresh session.

Native telemetry can later supply individual dimensions with its own source and
freshness. It must not be a blanket override: stale or unsupported native
fields fall back independently to terminal evidence, as described in Plans 04,
07, 09 and 11.

## Safety and limitations

Historical reports and model names cannot establish current activity or client
family. Missing or contradictory current anchors remain explicit uncertainty.
Unknown readiness is never silently upgraded to ready. The terminal fallback
cannot prove task completion, intent, or all forms of background work; those
facts require client-native evidence or an explicit task protocol.
