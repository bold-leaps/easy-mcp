# Remembered authorization cannot bind shell-launched foreground agents

**GitHub submission: verified — https://github.com/bold-leaps/easy-mcp/issues/2 (native Bug, all four canonical labels verified).**

Approved development tracker: bold-leaps/easy-mcp (repository node ID R_kgDOWBUbhg). Read-only GitHub verification on 2026-12-04: hasIssuesEnabled=false; native Bug type exists (IT_kwDOFQdxgM43cone); authoritative all-state GraphQL listing returned zero issues with no next page. Canonical label and relevant legacy searches returned zero matches. Do not treat this as authorization to create while Issues are disabled. Recheck capability, all-state candidates, labels and reservation immediately before any mutation. No issue number or external write claimed.

Native issue type: Bug

Canonical labels: `emcp:report:v1`, `emcp:area:restoration`, `emcp:op:remember`, `emcp:key:22ad1d6c374c0ab830203a60a006f570`

<!-- easy-mcp-report:v1;fingerprint=22ad1d6c374c0ab830203a60a006f5702ea903e91741c563a83e6f8e32e7cef1;kind=bug;component=restoration;operation=restoration.remember;problem_key=shell-launched-agent-identity-unavailable -->

<!-- easy-mcp-observation:v1;digest=7bfaa61f1ae4ecdd600d6e22c3ba8d156716b47571ad685e1d7356492884ab18 -->

summary: After restart, all seven enabled agents remained session-only with unsupported_identity.
expected: Remembered opt-in grants bind an independently verified foreground agent lifetime and restore only the identical surviving process after an explicit human rebind.
observed: Zellij reports shell metadata and omits the pane PID; matching the child process against the parent shell command and cwd fails. Stale same-name session processes and suspended jobs make a naive fallback unsafe.
reproduction: Launch supported agent clients as foreground children of shells in a Zellij session. | Enable the panes and opt in to remembered enablement. | Restart Easy MCP and inspect the restoration state.
evidence: A candidate foreground discovery correction verified seven of seven live identities in a read-only observation and passed 72 focused and 32 restoration/onboarding tests. Candidate a3d504b is not yet integrated or independently restart-verified.
os: Linux
transport: Zellij 0.44.1
version: 2.3.1; catalog 2026-12-04.6
commit: 5093d61

Verified receipt: report-e7899d902f75b29a29b17437; complete all-state search and native type/label/marker readback after creation.
