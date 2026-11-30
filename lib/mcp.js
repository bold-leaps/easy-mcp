'use strict';

const { toolList, callTool } = require('./tools');

const sseSessions = new Map(); // sessionId -> res (legacy SSE transport)
const sseSessionTokens = new Map(); // sessionId -> per-session token sent in SSE endpoint URLs (never the master TOKEN)
const mcpSessions = new Map(); // sessionId -> { createdAt } (Streamable HTTP)

async function handleRpc(msg, { tools, state, version = '2.3.1' }) {
  const { id, method, params } = msg || {};
  const reply = (result) => ({ jsonrpc: '2.0', id, result });
  const fail = (code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });

  switch (method) {
    case 'initialize':
      return reply({
        protocolVersion: params?.protocolVersion || '2025-03-26',
        capabilities: { tools: { listChanged: true } },
        serverInfo: { name: 'Easy MCP', version }
      });
    case 'notifications/initialized':
      return null;
    case 'ping':
      return reply({});
    case 'tools/list':
      return reply({ tools: toolList(tools, state.skipJail, state) });
    case 'tools/call': {
      try {
        const text = await callTool(tools, params?.name, params?.arguments, state);
        return reply({ content: [{ type: 'text', text }], isError: false });
      } catch (err) {
        return reply({ content: [{ type: 'text', text: `Error: ${err.message}` }], isError: true });
      }
    }
    default:
      return id === undefined ? null : fail(-32601, `Method not found: ${method}`);
  }
}

function notifyToolsChanged() {
  const message = `event: message\ndata: ${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/tools/list_changed', params: {} })}\n\n`;
  for (const res of sseSessions.values()) {
    try { res.write(message); } catch {}
  }
}

module.exports = {
  handleRpc,
  sseSessions,
  sseSessionTokens,
  mcpSessions,
  notifyToolsChanged
};
