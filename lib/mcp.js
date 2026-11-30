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
        capabilities: { tools: {} },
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

module.exports = {
  handleRpc,
  sseSessions,
  sseSessionTokens,
  mcpSessions
};
