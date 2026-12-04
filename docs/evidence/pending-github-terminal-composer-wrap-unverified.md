# send_agent_message leaves a wrapped instruction unsubmitted after successful paste

**GitHub submission: verified — https://github.com/bold-leaps/easy-mcp/issues/1 (native Bug, all four canonical labels verified).**

Approved development tracker: bold-leaps/easy-mcp (repository node ID R_kgDOWBUbhg). Read-only GitHub verification on 2026-12-04: hasIssuesEnabled=false; native Bug type exists (IT_kwDOFQdxgM43cone); authoritative all-state GraphQL listing returned zero issues with no next page. Canonical label and relevant legacy searches returned zero matches. Do not treat this as authorization to create while Issues are disabled. Recheck capability, all-state candidates, labels and reservation immediately before any mutation. No issue number or external write claimed.

Native issue type: Bug

Canonical labels: `emcp:report:v1`, `emcp:area:terminal`, `emcp:op:send-agent-message`, `emcp:key:57ca69b5ff4d08de09ff5a38da702481`

<!-- easy-mcp-report:v1;fingerprint=57ca69b5ff4d08de09ff5a38da70248124e5ca0350193e9a908388649d708b83;kind=bug;component=terminal;operation=terminal.send_agent_message;problem_key=composer-wrap-unverified -->

<!-- easy-mcp-observation:v1;digest=c5e9f8d0240a9cb848940bc3092ea37a8f013347b07010b46f7c0f01ea1c6886 -->

tool: send_agent_message
error_code: OBSERVATION_DEADLINE_EXCEEDED
summary: Repeated live delivery failures persist after an incremental restart and passing disposable acceptance tests.
expected: For an enabled idle agent with an empty composer, paste the exact instruction, verify the current draft and send exactly one Enter. Retain safe refusal for genuinely ambiguous evidence.
observed: Two independent deliveries reached paste_accepted but ended in uncertain transport with failed_phase paste_accepted and enter_attempted false. The exact instruction was visibly present in each current composer. Manual Enter remained necessary. No retry or second paste was attempted.
reproduction: Use a supported shell-launched agent with an idle empty composer in an authorized Zellij pane. | Call send_agent_message in auto mode with a file-backed instruction. | Observe successful paste followed by observation deadline exceeded; inspect read-only delivery evidence.
evidence: Both post-restart observations had no Enter attempt. Prior focused disposable tests did not capture the actual live viewport and timing. Root cause of the live observation timeout is not yet established.
client: Antigravity and Codex
os: Linux
transport: Zellij 0.44.1
version: 2.3.1; catalog 2026-12-04.6
commit: 5093d61

Verified receipt: report-afa7848b67c1ec830f2f19c5; complete all-state search and native type/label/marker readback after creation.
