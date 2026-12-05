# Plan 14 — Reliable Zellij agent transport using unmodified upstream Zellij

Status: proposed engineering roadmap, 2026-12-03. Target baseline: upstream Zellij 0.46.1 (released 2026-11-24), verified against the official release listing and user guide on 2026-12-03. This is a new plan, not an assertion that the installed versions or new transport are already accepted. The human requested no changes to Zellij itself. No fork, patches, embedded custom distribution, private IPC protocol, or replacement of upstream binaries with modified builds. A separately built optional Easy MCP Rust/WASM plugin may use public upstream APIs only.

## 1. Objective and scope

Make Easy MCP terminal-agent dispatch reliable, measurable and recoverable under ordinary load, slow redraw, concurrent agents, transient disconnects and changing TUI layouts. Eliminate unnecessary subprocesses and repeated screen polling by adopting upstream event streams. Distinguish a message that was never submitted, a transport-level submission, agent acceptance, execution, terminal result and supervisor verification. Preserve manual human control and existing authority. Avoid both lost work and duplicate work.

This plan complements Plans 02, 04, 07, 09, 10, 11 and 12; browser delivery remains Plan 05/13. Prefer authenticated client-native task acceptance when implemented and authorized; terminal transport remains useful for clients without a supported native API. Keep Zellij as the human-visible terminal multiplexer. The initial solution is Node.js and official CLI commands, not a mandatory plugin.

## 2. Current baseline and hypotheses

Inspection of main's lib/zellij.js on 2026-12-03 shows the existing transaction: check authorization/identity/readiness; persist instruction file and delivery; invoke action paste; persist paste_accepted; run action dump-screen (up to three attempts, 100 ms delay between attempts); match the agent-family-specific visible composer; revalidate target; persist enter_attempted; invoke action write with byte 13; persist enter_accepted and submitted. The three capture attempts also have separate command timeouts, so the nominal 100 ms delay is not an end-to-end deadline. Current limits include a 100 KiB instruction, 1 s status cache, 1 h ordinary instruction-file retention and 24 h unresolved retention. Confirm current implementation at the start of work; these are inspected defaults, not new requirements.

Previously observed Codex and Antigravity failures had paste_accepted with no enter_attempted. Wrapped drafts, hint-free footers and delayed/incomplete observations caused composer verification to fail. Live Codex deliveries succeeded after the earlier Easy MCP correction and service restart. That is evidence of a verification/control-path defect, not proof of a Zellij defect. Other plausible causes are subprocess startup/IPC queuing, PTY delivery, agent event-loop and paste processing, render throttling, host contention, human edits, and stale identity or authorization. Measure before attributing blame.

Zellij 0.46.1 upstream provides:
- action paste (bracketed paste), action send-keys Enter, targeted pane IDs, structured list-panes/list-tabs;
- subscribe --format json: initial rendered viewport, changed viewport updates, pane close notifications;
- events: initial session state and structured lifecycle/focus/mode events (introduced in 0.46.1);
- plugin pipes, pane-render events and run_action/ActionComplete with correlation context. Pane-render reports are periodic, not a byte-level PTY stream. Plugin action completion is NOT application-level acceptance.

No claim of atomic paste+Enter or guaranteed agent consumption from any of these APIs. Session events are not a durable journal. A silent unchanged viewport is normal, not itself proof of a disconnected stream. A pane ID/title alone is not stable process or agent identity.

## 3. Non-negotiable invariants

1. Easy MCP remains the sole authority for role, workspace, enabled agent, supervisor lease/fence, target identity, draft safety, mode, task and effective policy. No plugin or worker can expand grants, enable Shell, bypass folder jail, approve menus, override permissions or run arbitrary commands.
2. Pin installation, explicit Zellij session, session-server lifetime/epoch, terminal pane ID, tab/agent binding, verified process lifetime where available, client family/session and workspace generation. Resolve changes conservatively. Never choose the currently focused pane or a similarly named replacement.
3. New autonomous assignments require strict idle/start semantics (no active/background work, human draft, interactive menu, compacting or unknown state). Steering is a separately authorized and tested action, not an idle-start substitute. Existing explicit human overrides are not silently expanded by this plan.
4. Serialize effects per exact target across cooperating processes/transport implementations. Use existing supervisor lease and durable attempt reservation plus a process-safe lock; recheck fence and effective policy immediately before each effect. Different independent panes may proceed concurrently within bounded host capacity.
5. Persist intent before paste and before Enter. Never automatically repeat an ambiguous effect, fall back to another transport mid-attempt, clear a human draft, force focus, inject Ctrl-C, or press Enter merely because a timer elapsed. Do not inject a trailing newline as a substitute for proof of safe composer ownership.
6. Exact own-paste verification uses the currently bound client-specific composer, not global text occurrence in scrollback, transcript or rendered tool output. Handle physical wrapping and Unicode safely; no normalization that changes meaningful content or accepts truncation, appended text, a second prompt or a conflicting draft.
7. Human input can race any external terminal automation. A per-pane Easy MCP lock does not lock the human out. Re-observe immediately before Enter; if evidence is stale, ambiguous or changed, stop. Document the residual time-of-check/time-of-use gap. Stronger guarantees require cooperative client-native acceptance or exclusive disposable test input, not a claim that upstream Zellij has an atomic compare-and-submit primitive.
8. Transport success is not task completion; no supervisor verification from idle, render, attention or ActionComplete alone. Native acknowledgment must bind the same task, request, agent and attempt under existing authenticated policy.
9. No secret-bearing payloads, terminal contents or credentials in logs, metrics, plugin diagnostics or committed fixtures. Bounded storage; redact/strip control sequences for display; treat all terminal output as untrusted data.
10. No software installation, live session restart, enabling plugin permissions or production cutover by an agent without applicable human authorization. Ordinary tested local merges into main are already authorized; every agent works in its own worktree and merges reviewed checkpoints regularly.

### 3.1 Explicit owner-authorized force-submit exception (GH-20)

The owner explicitly requests a separate manual recovery operation when paste
succeeds but terminal composer observation prevents submission. This narrow
exception supersedes the composer/readiness precondition and single-Enter
rule in invariants 3, 5, 6 and 7 **only** for the separately confirmed
`agent_force_submit` operation; ordinary automated sends and strict
`agent_submit_pending_message` remain unchanged.

Contract: `agent_force_submit({ agent_id, request_id, confirmation: true })`.
One explicitly confirmed call authorizes a bounded sequence of up to three
fixed Enter (byte 13) actions on the exact enabled target of the current
durable pending-paste request. The first Enter does not depend on a composer,
readiness or execution-state observation. Observe status after each attempt;
stop on a positive indication that the draft cleared or execution began;
otherwise send the next Enter, including when observation is inconclusive,
until three attempts have been made. Observation is not agent acknowledgement.
Report the actual transport outcome and observation for each attempt, and
whether submission was observed or remains unconfirmed. Never repaste or send
other keys. The owner accepts the possibility of an extra Enter, submission
of an unexpected current draft or interaction with the current UI under this
manual override. Do not silently use this override for autonomous delivery.

Keep all role, read-only, tool-disable, workspace, target identity and
authorization boundaries, and stop if these boundaries are no longer valid.
Claim the sequence once in the canonical delivery journal under CAS and the
per-target lock, recording each intentional key attempt durably before the
effect. A repeated call or process restart must not replay the sequence.
Record transport timeouts and observation uncertainty distinctly; no claim of
task consumption or exactly-once agent execution. No alternative shell action
or focus fallback.

- [x] P14-FORCE-20.1: owner-authorized contract reviewed and committed as planning baseline.
- [x] P14-FORCE-20.2: supervisor-only MCP operation, taxonomy, schema and capability revision; explicit confirmation, exact request and target binding.
- [x] P14-FORCE-20.3: durable sequence/attempt fencing; no duplicate or concurrent replay; authorization before every fixed Enter.
- [x] P14-FORCE-20.4: unconditional first Enter regardless of composer/readiness; observe after each; early stop or maximum three attempts, with bounded receipts.
- [x] P14-FORCE-20.5: disposable Linux and Windows tests for unknown/wrapped composer, three attempts, early stop, observation/transport uncertainty, repeat call, revocation, replacement and journal failures; do not run unsafe Windows home-mutating fixtures until GH-19 is addressed.
- [x] P14-FORCE-20.6: independent review, required integration tests, main integration and task branch retirement.
- [x] P14-FORCE-20.7: separately authorized deployment and harmless live acceptance; distinguish transport, observed submission and agent acknowledgment.
- [x] P14-FORCE-20.8: correct live Windows missing optional process-lifetime evidence: matching session/tab/pane/workspace still required; positively detected replacement or loss of previously known lifetime refused. Native Windows focused suite 12/12 passed twice, including absent PID/lifetime and changed workspace regressions. Independent review, committed integration and live acceptance are complete.

Verification to date: the Windows force-submit/catalog/policy lane passes 25
tests, including the GH-19 `HOME`/`USERPROFILE` and `os.homedir()` isolation
assertion. The dedicated force-submit tests pass 12/12 twice, covering three bounded
attempts, early positive observation, authorization revocation, process
replacement, concurrent callers, restart fencing, transport timeout and
journal failure, post-Enter replacement, and missing optional process lifetime.
The Windows Zellij lane passes 54 tests with one existing `/proc` fixture
skip; pending-enter corrections pass 6/6, coordination passes 8/8, and
locking plus retention passes 22/22. The Linux force/catalog/policy lane
passes 25/25 and its Zellij lane has the same 54-pass/one-skip result. These
are bounded lanes; the unsafe full-suite invocation was not run. The
owner-authorized live canary used prior request
`499624e7-27e2-4ff5-9746-e6a08f3d9dae`: one Enter was accepted, the result was
`submitted_observed`, and independent terminal readback returned the exact
harmless reply `RF-WIN-FORCE-7084860-OK`. This proves transport and observed
terminal response, not agent acknowledgement. Clean-machine, power-loss and
managed-restart acceptance remain open.

Integration verification: the corrected commits were independently reviewed
with an approved-for-integration verdict, fast-forwarded into local `main` at
`d3283c4bfd2ec8cd59912f922e75de9cb9d7e555`, and rerun there in the same
bounded lanes. The owner-authorized live canary then passed independently.
The force-submit task worktree and branch are retired after this verification.
Clean-machine, power-loss and managed-restart acceptance remain open.

## 4. Version discovery and upgrade runbook

### 4.1 Inventory each actual agent host and account

Run as the OS account that owns the Zellij session (and separately inspect the Easy MCP service account/environment). On Linux/Bash:

    hostname
    id
    uname -srm
    type -a zellij
    command -v zellij
    readlink -f "$(command -v zellij)"
    zellij --version
    zellij list-sessions
    printf 'session=%s\n' "${ZELLIJ_SESSION_NAME:-<outside>}"
    ps -u "$(id -un)" -o pid,ppid,lstart,args | grep '[z]ellij'

For each identified session-server PID, inspect the actual executable and its version (do not guess which process is the server):

    readlink /proc/SERVER_PID/exe
    /proc/SERVER_PID/exe --version

Replace SERVER_PID with the identified numeric PID. A deleted executable or a different version/path signals a running old process; if inspection is denied, record unknown, not verified. Do not read or print all process environment variables (they can contain secrets). Record the real service unit/launcher, configured binary, session and effective account; for a confirmed systemd unit inspect only selected nonsecret fields, e.g.:

    systemctl show ACTUAL_UNIT --property=MainPID,FragmentPath,User

Use --user for user services. Easy MCP must report the absolute executable it actually launches, its observed version, session capability results, and where verified the active server version/epoch. Do not trust interactive shell PATH, a package-manager listing, or zellij --version alone.

On Windows (only if Zellij runs natively there):

    Get-Command zellij -All | Select-Object Source,Version
    zellij --version
    zellij list-sessions
    Get-Process zellij -ErrorAction SilentlyContinue | Select-Object Id,Path,StartTime

For SSH or WSL agents, inventory inside the remote Linux host or WSL distribution instead; updating the Windows laptop will not upgrade a remote session. On macOS use command -v/type -a, zellij --version, ps and appropriate process executable inspection. Keep a per-host matrix with OS/architecture, install method, CLI path/version/hash, session server PID/start/version, agent clients/versions, Easy MCP commit, probe outcomes and date. Missing evidence is explicitly unknown.

### 4.2 Minimum and pinning policy

Reference release and preferred initial deployment: 0.46.1. Full event transport requires subscribe JSON, events NDJSON, targeted paste, targeted send-keys, complete structured inventory, and correct server behavior. Require all needed functional probes; a numeric version alone does not grant capabilities. Existing pre-0.46.1 sessions may stay on the reviewed legacy fallback. A 0.46.0 or vendor backport may support a subset; record individual support instead of assuming parity. Future releases are candidates only after regression/compatibility testing. No floating latest in production. Pin absolute binary path and hash; avoid accidental PATH changes. Do not require Rust installation on deployment hosts for the CLI-only stages.

### 4.3 Stage an unmodified official Linux binary side by side

Preferred for existing remote Linux sessions: download the upstream release artifact, verify its published checksum, install into a versioned user-owned directory, keep the old binary untouched. Check release assets at https://github.com/zellij-org/zellij/releases/tag/v0.46.1. The Linux GNU archive is the normal glibc build; musl is the static alternative if the host requires it. Confirm architecture, ABI, asset names and checksum before proceeding. Example for Linux x86_64/glibc, Bash, with curl, tar and sha256sum available:

    set -euo pipefail
    VERSION=0.46.1
    ARCH=x86_64
    test "$(uname -m)" = "$ARCH"
    ASSET="zellij-$ARCH-unknown-linux-gnu.tar.gz"
    BASE="https://github.com/zellij-org/zellij/releases/download/v$VERSION"
    STAGE=$(mktemp -d)
    cd "$STAGE"
    curl --fail --location --show-error --output "$ASSET" "$BASE/$ASSET"
    # Obtain the release's published archive digest (requires existing jq).
    curl --fail --location --show-error \
      "https://api.github.com/repos/zellij-org/zellij/releases/tags/v$VERSION" \
      -o release.json
    DIGEST=$(jq -er --arg asset "$ASSET" --arg tag "v$VERSION" '
      select(.tag_name == $tag and .draft == false and .prerelease == false)
      | [.assets[] | select(.name == $asset and .state == "uploaded")]
      | select(length == 1) | .[0].digest
      | select(type == "string" and test("^sha256:[0-9a-f]{64}$"))
    ' release.json)
    printf '%s  %s\n' "${DIGEST#sha256:}" "$ASSET" | sha256sum -c -
    # If the digest is unavailable, STOP and obtain the exact matching
    # published checksum manually; verify which artifact it covers.
    tar -tzf "$ASSET"
    tar -xzf "$ASSET" zellij
    ./zellij --version
    DEST="$HOME/.local/opt/zellij/$VERSION"
    install -d -m 0755 "$DEST"
    # Refuse to overwrite an existing version with different bytes.
    if test -e "$DEST/zellij"; then
        cmp "$STAGE/zellij" "$DEST/zellij"
    else
        install -m 0755 "$STAGE/zellij" "$DEST/zellij"
    fi
    "$DEST/zellij" --version
    sha256sum "$DEST/zellij"

The checksum step uses the release metadata's asset digest when available; alternatively obtain the exact matching upstream checksum asset and verify the artifact it names. No guessed checksum or assumption about checksum filename/content. The GitHub REST API documents the release asset digest field (https://docs.github.com/en/rest/releases/assets). A checksum distributed by the same upstream protects against accidental corruption, not every supply-chain threat; verify publisher/release provenance and signatures/attestations when available. For aarch64 use the corresponding official asset after checking uname -m. For musl use the matching documented archive and checksum. Inspect archive members before extraction; do not extract unexpected paths. Clean the temporary directory after recording the approved artifact/hash.

Alternative existing installation methods: use the same OS package manager (e.g. check dnf info zellij / apt-cache policy zellij / brew info zellij before selecting the exact available version). Do not assume repositories offer 0.46.1. If Cargo is already installed and authorized, the source-build alternative is:

    cargo install zellij --locked --version 0.46.1 --root "$HOME/.local/opt/zellij/0.46.1-cargo"
    "$HOME/.local/opt/zellij/0.46.1-cargo/bin/zellij" --version

For Windows native, choose the official versioned ZIP or MSI from that same release, verify SHA-256 using Get-FileHash, stage ZIP into a separate version directory or upgrade through the existing installer/package channel after checking exact version. Prefer side-by-side testing rather than globally overwriting an active installation. No unpinned curl-to-shell installer. No sudo or global replacement needed for side-by-side Linux staging.

### 4.4 Isolated smoke test against the actual candidate server

Use an authorized disposable test account or unique isolated socket/config directory and session, never the active agent session. Example Bash commands (run outside a live Zellij pane, or remove inherited ZELLIJ/ZELLIJ_SESSION_NAME only in this test shell):

    Z="$HOME/.local/opt/zellij/0.46.1/zellij"
    "$Z" --version
    "$Z" subscribe --help
    "$Z" events --help
    "$Z" action paste --help
    "$Z" action send-keys --help
    "$Z" action list-panes --help
    export ZELLIJ_SOCKET_DIR="$(mktemp -d /tmp/easy-mcp-zj.XXXXXX)"
    unset ZELLIJ ZELLIJ_SESSION_NAME
    S="easy-mcp-plan14-test"
    "$Z" attach --create-background "$S" -- /bin/cat
    "$Z" --session "$S" action list-panes --json

Confirm the actual command syntax from candidate help, explicit session name, unique socket directory and terminal pane ID before proceeding. /bin/cat is only a disposable echo fixture, not evidence of agent acceptance; use a purpose-built raw/bracketed-paste fixture for the benchmark. In two separate terminals with the same test socket environment, set Z and S as above and replace terminal_N with the discovered test pane ID:

    "$Z" --session "$S" events
    "$Z" --session "$S" subscribe --pane-id terminal_N --format json

Then in a third test shell with the same environment:

    "$Z" --session "$S" action paste --pane-id terminal_N "plan14-smoke-unique-id"
    "$Z" --session "$S" action send-keys --pane-id terminal_N Enter

Observe initial_state, initial pane_update, updated viewport and the test program's response; verify server PID/version and that the session and selected pane match. Use bounded timeouts in automation, check exit codes, stdout schemas, stderr and actual fixture acceptance. Test two panes without focus switching, one close event, subscription reconnect and session termination. Stop streams, then terminate ONLY the named disposable test session using the candidate CLI's documented kill-session command; remove only its own temporary directory after verifying no server still uses it. Never use kill-all-sessions or remove shared sockets. If an option is absent or a probe fails, leave production unchanged and record unsupported capability.

### 4.5 Production rollout and rollback

1. Record current binary hash/path, active session-server versions, configuration/layouts, pending tasks, uncertain delivery attempts and effective permissions. Back up configuration and Easy MCP's supported durable stores; do not copy credentials into logs or repo. Checkpoint worktrees and instruct existing agents to stop at a safe boundary before any session migration.
2. Test the candidate side by side, including actual installed agent client versions in disposable sessions. Compare baseline and candidate before changing the service. Run Plan 10 independent review.
3. A client upgrade is NOT a server upgrade. Upstream documents cross-version attach where IPC contract versions match, but older installed releases may not share that contract and an existing server does not acquire new code/features when its binary on disk is replaced. Do not assume a new client can use events against an old server. Probe actual running session. Leave active old sessions and their original binary alone when necessary.
4. Prefer a new candidate session under the same approved account and a distinct explicit name, with staged configuration and isolated test socket initially. Move agents only after authorized handover/checkpoint and revalidate grants; no automatic migration or duplicate assignment. A resurrected layout does not restore an arbitrary live process or prove task continuation.
5. After human approval, change Easy MCP launcher/config to the verified absolute candidate binary and explicit approved session/socket context. Restart Easy MCP only when required; do not kill Zellij or agent processes just to restart MCP. Re-run service-context probes and live synthetic smoke. Keep fallback selectable, preserve durable receipts and suspend unresolved targets.
6. If regression occurs, disable event/plugin dispatch for new attempts, drain/reconcile existing attempts, restore previous binary/path/config and legacy mode; no silent cross-version attach. Keep old sessions if still running. If a candidate session must be replaced, perform the same explicit task handover. Never replay a delivery whose paste/Enter outcome is ambiguous. Rollback must not discard task, grant, journal or result evidence.

## 5. Target architecture

    Easy MCP tool/role gates + task authority + supervisor fence
                          |
              Durable delivery coordinator
                          |
         +----------------+----------------+
         |                                 |
    Zellij CLI effect adapter        Observation manager
    paste / send-keys               events + subscribe (NDJSON)
         |                                 |
         +---------- upstream Zellij ------+
                          |
             Agent PTY / TUI / native adapter
                          |
         authenticated receipt / result (where supported)

Keep Node.js orchestration and existing tool interfaces. Introduce a versioned transport adapter, not a parallel task registry. Candidate modes: legacy_poll, stream_observe (shadow read-only), stream_dispatch, optional_plugin. Configuration names are proposals; map them to existing settings and catalogue conventions. Default legacy behavior unchanged until reviewed activation. Never use a fallback to repeat an effect already attempted.

### 5.1 Capability and identity module

Proposed lib/zellij-capabilities.js: discover pinned executable, version/hash, available commands, runtime session feature probes, process identity evidence and diagnostic reasons. Cache immutable binary data by path/hash; session evidence by session-server epoch. Invalidate on process replacement, config change, socket context change or stream reconnect. Use execFile/spawn with fixed argv and an explicit sanitized environment, no shell interpolation. Use explicit session on every CLI action. No raw undocumented sockets. Missing proof disables enhanced mode, not the existing safe fallback.

### 5.2 Event-driven observation module

Proposed lib/zellij-observer.js: one lifecycle stream per approved session (scope/filter as supported) and one multiplexed content subscription for the approved terminal panes, not all unrelated panes. Validate NDJSON with bounded byte/line buffers, schema version adapter, UTF-8/control-sequence handling, monotonic arrival times and per-connection epoch. Keep only the latest necessary viewport in memory; no scrollback collection by default. Deduplicate identical snapshots. Record local sequence, not a fabricated upstream event ID. Treat events and pane streams as independently ordered; reconcile against a fresh complete inventory and process identity before mutations.

Spawn nonblocking children; bounded stderr, restart with jittered exponential backoff (initial proposal 250 ms to 10 s), abort on revoke/shutdown, avoid orphan children. On disconnect, mark source stale immediately, invalidate prepared observations and block new writes from that source. Require initial_state plus initial pane snapshots and fresh authorization/identity checks on reconnection. Unknown event types never imply readiness; known malformed or overflowing streams quarantine/reconnect. Quiet viewports are normal; use process-liveness checks and a bounded periodic authoritative read-only reconciliation (initial 5 s; tune from measurements). A fresh safe mutation check may still need a dump-screen; streams reduce repeated polling but don't prove freshness just by being connected.

Route existing statusResult/composerMatchesInstruction through normalized observations. Keep existing native telemetry precedence where verified. Do not split UI and dispatch into inconsistent readiness definitions. Publish source, age, confidence, stream health and capability availability additively to existing TUI/MCP status; no event-per-keystroke remote disclosure.

### 5.3 Delivery state machine and correlation

Use existing delivery-store and task IDs, per-target process-safe serialization and supervisor lease reservation. Before any terminal side effect, persist request_id, task_id/attempt_id if any, target binding, policy/fence generation, transport, instruction reference/hash, adapter version, owner and attempt timestamps. Short generated instruction-reference wrapper stays inside existing size limits. Use unique request token bound to the exact instruction, not a token the model can forge as authoritative acknowledgment. Persist files with appropriate owner-only access.

    prepared -> paste_attempted -> paste_accepted
             -> composer_verified -> enter_attempted -> enter_accepted
             -> submitted (transport)
             -> agent_acknowledged (separate authenticated evidence)
             -> task running / result / independently verified (existing task protocol)

Record terminal outcomes as refused_before_effect, paste_unverified, pasted_not_submitted, enter_outcome_unknown, submitted_unacknowledged, or accepted, as additive reasons/evidence rather than breaking existing enums. A crash after persisted paste_attempted or enter_attempted but before a receipt is uncertain, not proof of no effect. If a persisted receipt proves no Enter was invoked, report that precisely; legacy records without proof remain unknown.

Algorithm:
1. Reserve and fence attempt, ensure exact scope and strict readiness, subscribe before paste and establish baseline snapshot/epoch. Obtain fresh complete inventory and composer proof; use legacy safe observation if enhanced mode has not been selected for this attempt.
2. Recheck authorization, target and draft; persist paste_attempted. Issue upstream action paste once, explicit terminal ID, session and binary. Persist outcome. A timeout is ambiguous, not permission to retry.
3. Wait asynchronously for a new relevant composer observation, including events that arrive before the paste process exits (buffer bounded observations during the call). Initial or pre-paste snapshots alone cannot verify the paste. Use exact current composer proof and unique instruction wrapper. Accept a later safe full snapshot with matching identity if the stream changes are coalesced; never accept stale generation. Transient incomplete redraw may trigger bounded read-only recapture. Definitive conflicting text, menu, background work, replacement, revocation or ambiguous ownership stops. Initial configurable monotonic deadline 5 s (test/tune; cap 15 s) for post-paste verification; no sleep-only Enter. Independent command and total attempt deadlines.
4. Immediately before Enter, acquire final fresh composer/target/authority proof and compare generation/digest. If it changed or freshness cannot be established, pause with evidence. Persist enter_attempted, then call upstream action send-keys --pane-id terminal_N Enter exactly once. Compare to legacy byte 13 on disposable fixtures; retain legacy only if tested and pinned for that client.
5. Persist enter_accepted only when upstream reports success. Watch for post-submit observation (composer clears, current run begins) as heuristic, separately from authenticated agent acceptance. If composer remains, do not automatically press Enter again. Update phase/reason and show operator-visible pending state.
6. On terminal-stream failure, process death, lost lease or restart: recover durable attempt, read-only re-observe and reconcile task receipts. No silent resend. A safe explicit resume operation for a proven own pasted draft may be designed later: same immutable request, no prior Enter attempt proven, exact target/composer/fence and current authorization, explicit human confirmation unless a separately reviewed policy authorizes it. Never resume unknown Enter outcome automatically.
7. Retain unresolved instruction file and ledger evidence until adjudicated within a defined quota and retention policy; do not let routine cleanup make an outstanding request unreadable. If retention expires, surface a tombstone/unavailable reference and block replay; never delete active unresolved evidence silently. Bound quotas by denying new work rather than evicting needed recovery evidence. Coordinate with existing one-hour/24-hour cleanup and task authority.
   - Recovery review/implementation (2026-12-05, rebased onto main `3384d89` as `dd3b469`): quota pressure and refused retention writes are operator-visible without weakening the fail-closed gate. A journal that cannot admit an expiry tombstone keeps the instruction file, records why, and the sweep reports the stall instead of discarding the evidence and returning as though cleanup succeeded; when capacity is relieved the tombstone is written durably before the file is reclaimed and the recovery is recorded. Both operator status surfaces (`/api/status`, `/api/agent-status`) expose a bounded `delivery_retention` block - record totals by class, byte usage, caps, pressure state, refusal count with last reason, sweep stall reason and recovery state - carrying no instruction text, storage path, request identifier or pane identity. The sweep integration was adapted to main's async reconciliation and restart-aware HTTP admission: the original controls run unchanged against the current controller, main's three `cleanInstructionFiles()` call sites and the authenticated `authorizationScope()` guard on `/api/agent-status` are preserved intact. Verified on exact tested commit `dd3b469`: `test/test-delivery-retention-signal.js` 5/5 pass (originally demonstrated failing 5/5 against base `5093d61` on `campaign/plan14-capacity-signal-alice-20261204`); focused adjacent set `test-delivery-retention.js`, `test-zellij.js`, `test-zellij-capabilities.js`, `test-server.js`, `test-zellij-reconciliation-responsiveness.js`, `test-effective-authorization.js`, `test-supervisor-reconcile.js`, `test-pending-enter-corrections.js` 103 tests total across the four lanes, 103 pass, 0 fail, 0 skipped. Full suite intentionally not rerun on this recovery base (task scope); the two full-suite failures recorded on the original base are no longer representative: the stale `test-git-commit.js` role gate is corrected on main (`6a7035a`) and the help-overlay headless lane is integrated (`2c75352`).
   - Remaining for this criterion (unchanged, not closed): quota relief still needs a human to adjudicate or retire rows. Plan 14 keeps evidence "until adjudicated" but no reviewed automatic adjudication authority exists, so exhaustion is now visible rather than silent, and still not self-healing. §10's per-agent transport diagnostic surface and the Easy MCP restart versus Zellij server replacement distinction remain open, so this criterion is not closed.

## 6. Measurement and root-cause experiment

Implement an instrumented fixture before switching live dispatch. Use a disposable PTY/TUI receiver (Node or Python with existing dependencies) that enables bracketed paste, records receipt of bracket markers and payload, stages its composer, supports configurable delayed/partial redraw, and counts Enter and unique accepted IDs. Fixture never executes received instructions. Use separate read-only observation and trusted test-channel timestamps; no claim that fixture behavior equals real Codex. Validate with installed agent TUIs using harmless synthetic work in isolated projects, with owner approval for provider usage and native receipt tools where supported.

For each request capture UTC for audit, local monotonic deltas for timings: queued, lease acquired, precheck complete, paste process spawned/exited, fixture PTY paste received, first changed render, first exact composer proof, final precheck, Enter process spawned/exited, fixture Enter received, first post-submit observation, native acknowledgment. Cross-process timestamps require an explicit comparable host clock or calibrated correlation; don't subtract arbitrary clocks. Report p50/p95/p99/max, sample size, error/timeout count, CPU/RSS and subprocess count. No raw prompts, paths with secrets or transcript in metrics. Native acknowledgment latency is not model completion latency.

Run baseline and candidate in same host/account, same agent versions and pane geometry, fixed input and comparable load. Compare:
- existing dump-screen + raw write 13;
- stream observation shadow + existing effect path;
- stream observation + send-keys Enter;
- optional plugin only if remaining measured benefit justifies it.
Test warm/cold subprocess, idle/loaded CPU, multiple agents (1/2/4/7 or actual capacity), narrow/wide/resized panes, ASCII/Unicode/wrapped instruction reference, slow redraw, partial render, hidden/unfocused panes, human draft/typing, modal, active work/background, context compaction, agent exit and pane replacement. Inject command timeout, nonzero exit, malformed NDJSON, dropped/coalesced observations, disconnect/reconnect, restart before/after paste and Enter, stale lease, revoke and file cleanup. Randomize delays and preserve deterministic seeds. Measure original and new Zellij versions side by side, not simultaneous against same pane.

Classify failures: precheck refused, paste IPC error, paste not received by fixture, composer not rendered, composer parser mismatch, authorization/identity invalidated, Enter never attempted, Enter attempted but unconfirmed, Enter arrived but receiver did not submit, submitted without application receipt, or unknown when durable effect state is insufficient. Only evidence from the instrumented receiving fixture or actual native integration can isolate PTY/application-level loss. A Zellij subprocess returning success is not sufficient. Host bottleneck claims require measurements from the actual agent host, not inferred from inference-server hardware.

### §6 bounded evidence checklist

- [x] Deterministic receiver measurement preserves split UTF-8, paste and
  independent Enter evidence; the fixture never executes payloads.
- [x] Production campaign output publishes total, eligible and confirmed
  denominators plus bounded failure classes, without terminal text in metrics.
- [x] Merged Codex completion, wrapped composer and delayed redraw proofs are
  covered by the production observation/controller tests; merged real-Zellij
  proof records exactly one paste, one Enter and one application read.
- [x] Incomplete inventory recovery remains read-only before one terminal
  effect; transient retry and complete replacement refusal are regression-tested.
- [x] One bounded strict one-worker production trial completed with exact
  fixture receipts and no duplicate terminal effects.
- [x] P14-GATE-WIRE (testable infrastructure, 2026-12-05, `task/strict-transport-20261205`): the strict release gate is now integrated into the production-volume campaign output path, not just defined. `scripts/plan14-production-volume.js` evaluates `evaluateReleaseGate` per run and emits `release_gate`, `execution_completed`, `receipt_validation` counts and the negative-case evidence status in both result file and stdout summary; strict-profile runs exit 10 on a completed-but-failed gate and 11 on incomplete execution (baseline exit semantics unchanged). Evidence is verified fail-closed through the exported pure `assembleGateEvidence`: session-bound five-field receipt identities reject duplicate, foreign and cross-run/pane receipts (`receiver.received_count`/`consumed`/`independent_receipts`), the strict denominator requires every attempt terminal with zero receiver timeouts, latencies use rank-based `nearestRank` with null/NaN/negative refusals, and `PLAN14_NEGATIVE_CASES_FILE` loads only at invocation (import stays side-effect-free; unreadable evidence fails closed). A wiring bug (array-vs-count `receiver.received`) was caught and fixed by the new controls. Tests: `test-plan14-harness-isolation.js` gained gate-assembly vectors (clean, duplicate, cross-session, timed-out, non-terminal, unreadable evidence) - suite 16/16 pass with `test-plan14-production-harness.js` and `test-plan14-production-volume.js`, 0 fail, 0 skipped, on the tested commit. This is harness/gate wiring only: it does not run, claim or close the 1,000-attempt campaign.
  - Review round (2026-12-05, `task/strict-transport-20261205` commits `77de660`, `1462c17`, `f1c4b51` on merged main `2c9d851`): the gate now enforces the plan's actual p14-delivery criterion - >=99.9% confirmed-of-eligible via integer arithmetic, all failures classified, exact per-confirmed effect counts - instead of the wrongly-equal eligible===count/submitted===count. Fail-closed evidence validation added end to end: duplicate negative-case names can no longer be masked by the last Map entry (they fail with unexpected_effect), malformed source envelopes produce no usable cases, receiver counters must be non-negative safe integers, receipt identities on BOTH sides are checked for usable non-empty path/digest/worker/pane (no empty-key collisions), and a self-declared conflicting worker/pane/session binding is preserved for audit and disqualifies independent_receipts rather than being overwritten by the enclosing worker. Fixture-cleanup investigation: the current stalled-inventory lanes were verified leak-free by repeated post-run scans; the host's two multi-hour orphaned shims and stale roots trace to pre-hardening fixtures, and the one reproducible remaining defect - harness stopServer resolving after its grace without escalation, letting a stubborn server outlive rmSync and recreate roots - is fixed with SIGKILL escalation plus a dedicated regression lane (test-plan14-fixture-cleanup.js, 3/3). The historic orphan processes themselves were NOT killed (no live effects without owner authorization; pids 62376, 63454 for supervisor cleanup). Issue #5 deterministic repro extended: a field-name invariant lane reruns PiG idle/draft/busy/menu readiness through terminal_command-only pane records (the installed 0.44.1 wire shape; all prior #5 controls fed pane_command only) and pins identical admit/refuse/effect-count behavior (test-zellij.js +52). Counts on exact tested tip f1c4b51: gate/harness trio 17/17 pass, 0 skipped (new vectors: ratio boundary 999/1000 pass vs 998/1000 fail, invalid denominators, duplicate names, six malformed envelope forms, string/negative counters, empty and conflicting identities, unclassified failures); fixture-cleanup 3/3; stopServer consumers (responsiveness, restoration-lifecycle, effective-authorization, delivery-retention-signal) 11/11; test-zellij + test-agent-observation 71/71. No live Zellij, no campaigns run, no pushes, no main edits.
- [x] P14-PI-05 ([#5](https://github.com/bold-leaps/easy-mcp/issues/5)): recognize the current Pi/Pig editor footer outside Git repositories. Preserve strict current footer adjacency and draft, active work, menu, partial-frame and contradictory-evidence refusals. Add sanitized branchless idle and draft fixtures, negative controls and run the observation and Zellij controller regressions before independent review and main integration.
- [x] P14-TEST-HYGIENE (testable infrastructure, 2026-12-05, `task/strict-transport-20261205`): reproduced and fixed two nondeterministic test-infrastructure defects in the restoration/reconnect lanes. `test-restoration-lifecycle.js` killed its disposable server without awaiting exit before removing the roots (orphaned `/tmp/easy-mcp-restoration-home-*` reproduced on this host) and used a blind 5s timeout on a fixed random port range; it now uses the `disposable-agent-harness` primitives (`freePort`, `startServer` ready-line/early-exit detection, `stopServer` awaited exit) and asserts the server process is reaped and the home directory stays removed - a direct regression for the orphan race. `test-effective-authorization.js` replaced fixed random-range ports and an unfounded `portB = portA + 1` adjacency assumption with `freePort()` per server. `test-plan14-zellij-integration.js` subscribe/reconnect child transports are now reaped (awaited SIGTERM, escalating SIGKILL) before the private root is removed. Verified on this branch: the two server lanes repeated 3x, 4/4 pass every run, zero leaked `server.js --no-tunnel` processes, zero new orphaned restoration-home directories; combined run with the integration lane = 6 tests, 4 pass, 0 fail, 2 skipped (installed-Zellij opt-in lanes never executed).
- [x] P14-GATE-INTEGRATION: supervisor reconciliation tightened strict gate denominators (nonzero eligible, no count overflow, unique attempt IDs, measurement invariants, zero unclassified failures), rejects nonfinite/negative latency samples instead of dropping them, preserves receiver binding during failure classification, and returns the strict gate result without falling through to baseline exit criteria. Both installed pane command field names are supported. Focused gate suite 17/17; actual isolated Zellij 0.44.1 one-attempt smoke confirmed exact one paste/Enter/read, 617 ms paste-to-Enter, completed=true, exit 10 solely for insufficient campaign count and absent negative-case evidence. No full volume claim.
- [x] P14-TEST-ISOLATION: cleanup review identified disposable tests inheriting live kept-tunnel state and a TUI fixture mistakenly killing wrapper objects instead of their child processes. Isolate fixture server environment from live tunnel, credentials and managed launch, use private log/project paths, and await fixture child reaping. Focused fixture, production reporting and TUI tests 9/9. No live agent or tunnel is exercised by these controls.
- [ ] p14-delivery 1,000-attempt release campaign remains outstanding; no
  resource-intensive volume run is authorized while the restart matrix is
  active. The gate that will adjudicate it is now wired and unit-verified
  (see P14-GATE-WIRE); remaining prerequisites are the campaign
  authorization itself and live `PLAN14_NEGATIVE_CASES_FILE` evidence from
  the isolated negative runner.

The first bounded trials produced eligible=1, confirmed=0, one paste and zero
Enter because the campaign reused deterministic request IDs against stale
delivery reservations; the failure was correctly classified as
`enter_never_attempted`, and those attempts remain in the evidence. The
campaign now scopes request IDs to its private session and closes the
observation controller. Corrected trial `r7` produced eligible=1, confirmed=1,
one paste, one Enter, one Enter byte and one application read, with a 809 ms
paste-to-Enter sample. Follow-up `r8` records explicit durable
`enter_attempted=true` alongside independent receiver counters and completed
1/1 with a 644 ms paste-to-Enter sample. An uncertain transport state without
durable Enter evidence remains `enter_attempted=null` and is classified
`unknown`; it is not treated as an attempted Enter. This is bounded evidence
only, not the 1,000-attempt release gate.

## 7. Optional upstream plugin (conditional later phase)

Only if CLI streams plus send-keys leave a demonstrated material bottleneck or observation gap, evaluate a repository-local plugin, e.g. plugins/easy-mcp-bridge (Rust compiled to WASM). No custom Zellij build. Pin matching public zellij-tile SDK version and toolchain/target from upstream template/docs; commit Cargo.lock and reproducible build instructions; verify release hash and compatibility. Use available build tools; installation of missing Rust target/deps is separately approved. Keep plugin optional, default off and scoped to one approved session.

Candidate public APIs: pane subscriptions/PaneRenderReport, PaneUpdate, run_action and ActionComplete with request correlation metadata, targeted input commands where verified, private-directed plugin pipes for external integration. Proof-of-concept must verify exact action types, pane targeting, bracketed paste semantics, permission names, output and correlation on 0.46.1; do not invent methods or assume ActionComplete for every raw write. Use existing Easy MCP coordinator and durable authority; plugin is transport executor/observer, not a second supervisor or independent queue owner. Bound per-pane command queues and ensure all cooperating input shares one fence/lock. Use a versioned narrow typed pipe schema, correlation IDs, no arbitrary action passthrough. Private-directed pipe routing is not authentication; assess local-user threat model and prevent bypass of current Easy MCP tool gates. If safe authorization cannot be established with supported APIs, restrict plugin to read-only observation or reject it.

Request only necessary explicit permissions: ReadApplicationState/ReadPaneContents for observation; RunActionsAsUser or WriteToStdin only if required by proven targeted action. Verify any pipe permission required by actual SDK. No blanket FullHdAccess, RunCommands, InterceptInput, Reconfigure, clipboard, environment-variable read, network or web-server authority. Never suppress permission dialogs. No credentials in plugin configuration or pipe args/logs. Human manual input remains possible. ActionComplete is upstream action evidence only, not a guarantee of PTY consumption or agent acceptance. Benchmark against stream_dispatch; retain CLI as preferred if benefit is marginal. Plugin failure cannot cause a second paste/Enter.

## 8. Implementation stages and workstreams

| Phase | Deliverable | Exit condition |
| --- | --- | --- |
| A | Inventory, pinned binary/version diagnostics, baseline timing | Per-host evidence and reproducible failure taxonomy; no change to dispatch |
| B | Disposable receiver and fault-injection benchmark | Reproduce delayed redraw and distinguish transport from application failures; baseline report |
| C | Capability module and shadow observer | Both streams validated; reconnect, scope, epoch and stale-source tests; compare readiness with legacy |
| D | Durable event-driven delivery coordinator | Exact composer, fenced per-pane serialization, once-only effects, typed phase receipts, crash/restart tests |
| E | Client matrix and acceptance | Real fixture benchmark, installed agent disposable smoke, independent review, rollback drill |
| F | Controlled live rollout | Human-approved canary, compare metrics, no lost/duplicated task, staged expansion |
| G | Optional plugin feasibility | Only after measured justification; public API proof, security review, measurable improvement over F |

Parallel work: one agent owns capability/inventory, observation and benchmark receiver; another owns delivery coordinator, state/recovery, task authority integration and tests. Independent reviewers cover adapter-specific composer proof and upgrade/rollback. Coordinate existing Plan 02/04/07/09/11/12 owners, shared paths and schema revisions. Develop in isolated worktrees, merge reviewed local checkpoints into current main without separate approval; do not overwrite unrelated changes or block on a single integration owner. Keep older plans' unresolved acceptance visible. Review actual source and tests after every checkpoint; do not stop after documentation or passing mocks when additional fixture-testable engineering is available. Suggested paths are not mandatory; follow existing modules/conventions and avoid duplicated state stores. Integrate additive acceptance IDs into the existing backlog after reviewing its schema/revision; do not silently relabel old criteria.

## 9. Acceptance criteria (proposed measurable thresholds)

These are engineering targets, not already measured performance or absolute guarantees. Record results per client, host, version, mode and load; no averages hiding a failing client. Use actual CLI and real upstream session in integration tests, not only mocked execFile.

| ID | Criterion |
| --- | --- |
| p14-version | Pinned CLI path/hash/version and actual session-server identity/capability evidence; old/new mixed-version and unavailable-feature behavior tested; no implicit upgrade |
| p14-observe | Initial snapshots, changed render and pane lifecycle events correctly scoped; bounded NDJSON parser, backpressure, reconnect, epoch invalidation; no unrelated panes or secrets exposed |
| p14-own-paste | Exact current own draft verified across wrapped/narrow/wide Unicode and changing footers; every conflicting or ambiguous fixture stops without Enter |
| p14-delivery | At least 1,000 safe deliveries per tested fixture configuration under normal/load profiles; zero duplicates, wrong targets, draft overwrites or unsafe submissions; at least 99.9% confirmed fixture acceptance on eligible healthy attempts, with all failures classified |
| p14-latency | Initial target p95 <= 1 s and p99 <= 3 s from paste acceptance to Enter acceptance on healthy local eligible fixture attempts; compare to baseline, report host/load and exclusions; model acknowledgment separately; tune/review if not met rather than weaken safety |
| p14-faults | Deterministic adversarial tests for every effect boundary, real process death/restart and revocation, no blind replay; durable receipt and usable recovery path for all injected uncertain attempts |
| p14-native | Installed Codex, Antigravity, Pi, PiG and any enabled Claude/other client individually inventoried and disposable smoke-tested; target >= 20 benign eligible attempts per installed family/version initially, expand if failures; unavailable clients explicit unsupported/not tested; no claims of authenticated receipt absent supported native API |
| p14-parallel | Seven or actual maximum approved concurrent workers; correct fencing, no target leakage or global head-of-line blocking, bounded queue/process/memory use; UI remains responsive |
| p14-policy | Real MCP wire tests with disabled shell/tools, read-only, scope changes, revocation and expired supervisor lease; no authorization escalation through CLI/plugin |
| p14-rollout | Reviewed full regression, upgrade and rollback drill, legacy mode intact, user-approved live canary with exact delivery and task evidence, then gradual expansion |
| p14-plugin | Conditional only: public upstream API, narrow permission model, reproducible artifact, no bypass and a measured material benefit (proposed >=20% p95 improvement or verified removal of an otherwise unresolved transport defect); otherwise document decision to omit |

For statistical context, zero failures in 1,000 independent trials does not establish a true zero failure rate (approximate 95% upper bound 0.3%). Expand campaigns when claiming tighter reliability. Safety failures are release blockers regardless of rates. Separate legitimate refusals from eligible delivery failures; publish both denominators. Do not perform thousands of paid model calls to reach fixture sample counts; use instrumented local receivers for volume and approved bounded real-client smoke tests.

## 10. Operator diagnostics and completion

Expose per-agent current transport, verified binary/session capability, last observation age/source, queue and lock owner, request ID, exact last phase, whether paste/Enter were attempted and accepted, acknowledgment source, uncertainty reason, and safe manual recovery status. Display e.g. "pasted; Enter not attempted: composer changed" rather than a generic message failure. Do not expose instruction text, secrets or unrelated terminal content. Add structured nonsecret metrics and a documented command/reference for checking versions without requesting unrestricted Shell through MCP. Health view must distinguish Easy MCP restart from Zellij server replacement.

Close Plan 14 only when independently reviewed acceptance evidence is committed, current full regression passes, applicable live acceptance is explicitly recorded, known unsupported clients/limitations are documented and rollback has been demonstrated. A passing fixture, visible draft, process exit or idle prompt alone is insufficient. If deployment is not authorized, mark engineering complete only for proven criteria; live gate remains outstanding.

## 11. Upstream references (checked 2026-12-03)

- Releases and pinned artifacts: https://github.com/zellij-org/zellij/releases and https://github.com/zellij-org/zellij/releases/tag/v0.46.1
- Installation and binary variants: https://zellij.dev/documentation/installation.html
- Upgrade/IPC compatibility and socket namespaces: https://zellij.dev/documentation/faq.html
- Programmatic control and CLI recipes: https://zellij.dev/documentation/programmatic-control.html and https://zellij.dev/documentation/cli-recipes.html
- Content subscriptions: https://zellij.dev/documentation/zellij-subscribe.html
- Lifecycle events (0.46.1): https://zellij.dev/documentation/zellij-events.html
- Targeted actions: https://zellij.dev/documentation/cli-actions.html
- Plugin SDK commands/events/permissions: https://zellij.dev/documentation/plugin-api-commands.html ; https://zellij.dev/documentation/plugin-api-events.html ; https://zellij.dev/documentation/plugin-api-permissions.html
- Plugin pipes and compatibility: https://zellij.dev/documentation/plugin-pipes.html ; https://zellij.dev/documentation/plugin-upgrading.html

Current installed versions, exact checksum asset name/content, actual server feature probes, latency distribution and plugin benefit have not yet been measured/verified locally. Resolve them in Phases A/B before implementation-dependent activation. Upstream documentation describes available mechanisms, not a guarantee of our agent-level delivery.

- [x] GH-17 bounded pre-paste observation correction: reuse the exact verified inventory for the fresh status capture, and permit one read-only recapture when an initially ready Codex target produces only insufficient-evidence/unknown during pre-paste. Revalidate exact pane identity and authorization; no stale readiness promotion, no input replay, final paste proof unchanged. Synthetic regression: ready recovery writes one paste and Enter, repeated unknown/draft/working recovery writes neither. Observation and Zellij suites 71/71. The original live intermediate frame was not captured; actual-client root cause and post-deployment acceptance remain open.

- [x] GH-1 current scrollback footer regression: the observed Codex layout pairs the exact Back to bottom indicator before the current draft with the exact esc latest hint following the model/workspace footer. Recognize this grammar only as draft evidence, retaining exact instruction comparison; refuse missing paired indicator, edited text, extra prompts or unrecognized trailing notices. Added a sanitized fixture and negative controls. Original pending live request remains unresolved; no repaste or Enter replay.

- [ ] P14-WINDOWS-JOURNAL: Native Windows metadata publication must preserve file flush, same-directory replacement, locking and fail-closed effect reservation without attempting the unsupported POSIX directory fsync. Candidate uses the documented Win32 MoveFileExW write-through replacement via fixed Windows PowerShell code, with literal path arguments and no fallback on failure. Native Windows regression must cover new/replaced journals, fresh-process readback, failure before publication, one file-backed delivery and refusal after ambiguous paste. Before live rollout: independent review, integrated gates, Windows power-loss and concurrent admission semantics assessed explicitly; helper startup overhead must be measured against the latency target. No Windows ACL/permission or pending-Enter parity claim follows from metadata publication alone.

Independent review evidence (2026-12-05): Node 24.18.0 on native Windows reproduced the original directory `fsync` failure as `EPERM`; the candidate publication tests and nine locking tests passed. Fresh-process Unicode replacement and file-backed delivery passed. Ten measured journal writes took 1.14–1.42 s each on this host because PowerShell is started for every update. Microsoft documents `MOVEFILE_WRITE_THROUGH` as waiting for the move to be flushed to disk before return, but this review does not treat it as a stronger or universal power-loss guarantee than that documented contract; same-directory operation avoids the documented cross-volume copy path. Native-helper failure, timeout, termination and unconfirmed completion are tested as fail-closed with no fallback. Pending-Enter still has a separate Windows incompatibility because it assumes POSIX permission bits; live native terminal delivery and power-loss testing remain outstanding.

P14-WINDOWS-JOURNAL follow-up (2026-12-05, issue #18):

Threat model for controlled single-user Windows development: the Easy MCP
server account, its configured storage root, its instruction root, and the
installed package directory are trusted installation boundaries. SYSTEM and
local Administrators are trusted host principals. Other local users are
untrusted and must not read or modify journal/instruction contents. Same-user
interference, administrator compromise, a writable package installation, and
malware with equivalent user privileges are outside this bounded engineering
acceptance; they remain production-security concerns. No Windows ACL is
weakened by this change, and existing unsafe storage/instruction directories
fail closed rather than being repaired in place.

- [x] P14-WJ-SOURCE: checked-in Rust source and lockfile build the helper with
  no third-party crates on native Windows.
- [x] P14-WJ-DISTRIBUTION: the release executable is packaged at a fixed
  package-relative path, so end users do not need Rust.
- [ ] P14-WJ-PROVENANCE: runtime rejects missing, symlinked, non-regular, or
  SHA-256-mismatched helpers; two clean builds produced the identical pinned
  hash `acee552c5beefa59b495a96f47923c6192d8925d12a64609de98ce65860a9484`.
  Toolchain pinning and static CRT packaging are implemented, but the pinned
  Windows SDK/MSVC build environment still needs a maintained clean-machine
  acceptance gate.
- [ ] P14-WJ-PATHS: native and Node boundaries reject unsafe source/destination
  paths and do not permit cross-volume copy or shell/PATH resolution. A
  pathname TOCTOU window and complete ancestor-reparse test matrix remain open.
- [x] P14-WJ-BOUNDS: helper execution uses a fixed executable, bounded output,
  hidden window, no shell, and a 15-second timeout.
- [x] P14-WJ-FAIL-CLOSED: failure, timeout, termination, missing confirmation,
  and unsafe path cases preserve the existing no-fallback journal semantics.
- [ ] P14-WJ-ACL: pending-Enter now establishes and verifies a protected
  Windows DACL for the instruction directory/file and retains POSIX checks on
  POSIX hosts. Hostile callback/object ACE and malformed-ACL regressions remain
  open.
- [x] P14-WJ-CREATE: new Windows instruction directories and files receive
  their private DACL through native security attributes before creation/write;
  unsafe existing directories are rejected. The maintained creation test
  passes.
- [x] P14-WJ-JOURNAL-ACL: configured Windows durable storage roots are created
  with private ACLs, journal temporary files are private before content is
  written, and existing journal destinations must already pass private ACL
  verification. The maintained journal privacy test passes.
- [ ] P14-WJ-HANDLES: ACL checks use the opened handle and native handle
  reparse metadata, but adversarial hardlink, substitution and concurrent-race
  tests remain open.
- [x] P14-WJ-REGRESSION: metadata, locking, delivery, pending-Enter and
  Zellij focused lanes pass 100 tests with one documented skip (the Windows
  `/proc` fixture; the opt-in live matrix is reported separately).
- [x] P14-WJ-RECOVERY: bounded concurrent lock writers pass 9/9, retention
  crash/recovery lanes pass 5/5, and managed restart/crash scenarios pass 9/10
  with the one real-server failure reproduced on clean main as a baseline.
- [x] P14-WJ-LATENCY: complete journal writes measured 20/20, median 30.43 ms,
  p95 36.21 ms, max 41.29 ms on this host.
- [ ] P14-WJ-LIVE: native installed-agent delivery, Windows crash/power-loss
  testing, and managed restart continuity remain outstanding.
- [x] P14-WJ-INTEGRATION: independent review accepted engineering integration
  for the bounded single-user threat model; the branch synchronized with
  current main and fast-forwarded main to `01bfd46`.
- [ ] P14-WJ-DEPLOYMENT: controlled local deployment, managed restart and live
  delivery canary remain pending explicit deployment approval.

- [x] P14-NARROW-FOOTER: preserve measured physical wrap boundaries in merged Codex footer proof (`38d313f`); the 48-column disposable Zellij 0.44.1 snapshot split `shortcuts` over two rows. Exact instruction matching and unsafe-footer checks remain required. Captured regression and 8/8 capability tests passed; the actual merged observation-manager test passed after the correction. Additional opt-in production-controller cases passed individually across runs but were not consistently green: intermittent disposable inventory/session disappearance refused delivery before authorization could be established. Do not mark the full live acceptance, rollback or 1,000-attempt release gate complete on this evidence.

Six-worktree integration (2026-12-05): tested source `38d313f` passed all bounded lanes (headless TUI 1, browser 100, core 620; 721 passed, 0 failed, 12 opt-in skips), plus PiG Python outbox 19/19. Final separately isolated real-Zellij runs: 4/6 pass, two pre-delivery fresh inventory refusals; earlier combined runs demonstrated successful receipts for those cases but also intermittent session loss. The real merged-footer observation regression passes. Engineering integration is authorized by the owner; live release acceptance remains open and no service restart, remote push or production report mutation was performed. No subagents were used; supervisor self-reviewed its own additional corrections, rather than claiming an additional independent reviewer.
