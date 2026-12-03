'use strict';

const fs = require('fs');
const path = require('path');

const DASHBOARD_HTML = fs.readFileSync(path.join(__dirname, 'dashboard.html'), 'utf8');

function renderDashboardHtml(adminSecret) {
  return DASHBOARD_HTML.replace('__EASY_MCP_ADMIN__', adminSecret);
}

function dashboardData({ state, stats, jobs, tools, sseSessions, port, token, version = '2.3.1', zellij = null }) {
  const { totalCalls, totalErrors, recentCalls } = stats;
  const disabledTools = Array.isArray(state.disabledTools) ? state.disabledTools : [];
  const visibleTools = tools.filter(t => !t.agentTool);
  const unavailable = tool => (tool.requiresGitCommit && state.gitCommitSupported === false) || (tool.requiresAgentTaskReporting && state.agentTaskReportingEnabled === false);
  const callable = tool => !unavailable(tool) && !disabledTools.includes(tool.name);
  // Dashboard rendering must never synchronously wait for a Zellij subprocess.
  // Actions continue to use fresh, synchronous observations through the controller.
  const zellijData = zellij ? zellij.snapshot({ displayOnly: true, enabledAgents: state.enabledAgents }) : { available: false, session: null, panes: [] };
  return {
    status: 'online',
    serverGeneration: `${process.pid}-${state.startedAt}`,
    version,
    project: state.projectRoot,
    recentProjects: state.recentProjects,
    readOnly: state.readOnly,
    disableShell: state.disableShell,
    gitCommitEnabled: Boolean(state.gitCommitEnabled),
    gitCommitSupported: Boolean(state.gitCommitSupported),
    agentTaskReportingEnabled: Boolean(state.agentTaskReportingEnabled),
    nativeAgentInterfacesSupported: state.nativeAgentInterfacesSupported === true,
    nativeGoalCapabilities: typeof state.nativeGoalController?.capabilities === 'function' ? state.nativeGoalController.capabilities() : { supported: false, operations: [], reason: 'native_goal_interface_unavailable' },
    browserWorkerBridgeEnabled: state.browserWorkerBridgeEnabled === true,
    codexModelPromptPolicy: state.codexModelPromptPolicy || '2',
    showToolArgumentPreviews: state.showToolArgumentPreviews !== false,
    allowUnknownReadiness: state.allowUnknownReadiness === true,
    skipJail: state.skipJail,
    rememberEnabledAgents: Boolean(state.rememberEnabledAgents),
    enablementRestore: state.enablementRestore || null,
    toolsCount: tools.filter(callable).length,
    toolNames: tools.filter(callable).map(t => t.name),
    tools: visibleTools.map(t => ({ name: t.name, description: t.description, enabled: callable(t), unavailable_reason: unavailable(t) ? (t.requiresGitCommit ? 'git_commit_transaction_unavailable' : 'agent_task_reporting_unavailable') : null })),
    zellij: zellijData,
    agentOnboarding: { policy: state.agentOnboardingPolicy || 'terminal_only', taskReportingSupported: state.agentTaskReportingEnabled === true, nativeInterfacesSupported: state.nativeAgentInterfacesSupported === true, manualConfiguration: state.agentTaskReportingEnabled === true ? 'Task-role pairing is explicit and scoped; native goal/telemetry control remains unavailable. Easy MCP does not install packages or edit persistent client configuration automatically.' : state.nativeAgentInterfacesSupported === true ? 'Explicit pairing only; Easy MCP does not install packages or edit persistent client configuration automatically.' : 'Task-role and native pairing, registration, credentials, reporting, and observer feeds are unavailable until explicitly enabled.' },
    sseSessions: sseSessions.size,
    uptimeSec: Math.floor((Date.now() - state.startedAt) / 1000),
    startedAt: new Date(state.startedAt).toISOString(),
    totalCalls,
    totalErrors,
    jobs: [...jobs.values()].map(j => ({
      id: j.id,
      command: j.command,
      status: j.status,
      startedAt: j.startedAt
    })),
    publicUrl: state.publicUrl || null,
    tunnelMode: state.tunnelMode,
    tunnelError: state.tunnelError || null,
    tunnelNotice: state.tunnelNotice || null,
    mcpUrl: state.publicUrl
      ? (state.publicMcpUrl || `${state.publicUrl}/mcp${token ? '/' + token : ''}`)
      : `http://127.0.0.1:${port}/mcp${token ? '/' + token : ''}`,
    dashboardUrl: `http://127.0.0.1:${port}/`,
    recentCalls
  };
}

module.exports = {
  renderDashboardHtml,
  dashboardData
};
