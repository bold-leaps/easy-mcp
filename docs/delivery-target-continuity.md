# Delivery target continuity decision

## Decision

Delivery authorization is bound to the Zellij session, tab ID, pane ID, and—when Zellij or `/proc` provides it—the target process lifetime (`pid` plus `/proc/<pid>/stat` start-time ticks). Pane titles, tab names, commands, and working directories are observation metadata and are not identity.

The transport location (`tab:N/pane:N`) and the authorization identity are kept as separate concepts. A pane-location change is a replacement. A process-lifetime change at the same location is also a replacement. If process evidence is absent or temporarily missing, the result is unproven continuity, not proof of replacement; delivery requires a complete fresh inventory and bounded revalidation before each terminal effect. Remembered grants still require stable process evidence and are not silently restored from a location alone.

## Incident finding

Both Ken records (`776d56ec-295b-47d2-b12b-2b6e68f9065f` and `b5b365ee-51f2-40cf-aa36-affc8f3ad232`) contain only `prepared` evidence and stopped before paste. The persisted records do not include the intermediate pane snapshots, so they cannot prove which metadata field changed. The live reproduction showed Ken as `bash` with no reported pane PID; the previous `paneIdentity` nevertheless hashed `command`, `cwd`, and `title`. That implementation made ordinary mutable Zellij metadata changes look like replacement. The correction removes those fields from identity and records explicit continuity evidence for future diagnosis.

## Unknown readiness

Unknown readiness remains an explicit, human-policy opt-in for authorized upstream callers. After paste, Enter is permitted only when a fresh target check succeeds and the current adapter can match the complete instruction in the current composer. A substring or historical transcript match is insufficient. A pre-existing draft, menu, approval prompt, background work, revoked policy, changed target, or incomplete inventory remains a refusal. A paste that was accepted but cannot be verified remains uncertain and is never blindly retried.

## Git probe

The MCP Git helpers used the bare executable name `git`, relying entirely on the server process `PATH`. The local shell currently resolves Git and the child probe succeeds, so the reported remote failure is consistent with a different/sanitized server environment rather than a repository failure. The helper now records a privacy-safe probe event and uses `EASY_MCP_GIT_PATH`, then `/usr/bin/git` or `/bin/git`, before falling back to `git`. It does not install or invoke a shell.

## Limits

Zellij’s pane inventory does not always expose a process PID, and pane IDs can be reused. Without process lifetime evidence, the implementation deliberately reports continuity as unproven and relies on complete fresh observations; an operator rebind is still required for durable remembered enablement. Native agent telemetry can later supply stronger identity without changing this terminal fallback contract.
