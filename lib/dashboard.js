'use strict';

const fs = require('fs');
const path = require('path');

const DASHBOARD_HTML = fs.readFileSync(path.join(__dirname, 'dashboard.html'), 'utf8');

function renderDashboardHtml(adminSecret) {
  return DASHBOARD_HTML.replace('__EASY_MCP_ADMIN__', adminSecret);
}

function dashboardData({ state, stats, jobs, tools, sseSessions, port, token, version = '2.3.1' }) {
  const { totalCalls, totalErrors, recentCalls } = stats;
  return {
    status: 'online',
    version,
    project: state.projectRoot,
    recentProjects: state.recentProjects,
    readOnly: state.readOnly,
    disableShell: state.disableShell,
    skipJail: state.skipJail,
    toolsCount: tools.length,
    toolNames: tools.map(t => t.name),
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
    mcpUrl: state.publicUrl
      ? `${state.publicUrl}/mcp${token ? '/' + token : ''}`
      : `http://127.0.0.1:${port}/mcp${token ? '/' + token : ''}`,
    dashboardUrl: `http://127.0.0.1:${port}/`,
    recentCalls
  };
}

module.exports = {
  renderDashboardHtml,
  dashboardData
};
