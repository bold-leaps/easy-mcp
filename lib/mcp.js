'use strict';

const { toolList, callTool, toolFailureHint } = require('./tools');

const sseSessions = new Map(); // sessionId -> res (legacy SSE transport)
const mcpSessions = new Map(); // sessionId -> { createdAt } (Streamable HTTP)
const { CATALOG_REVISION } = require('./catalog');

function schemaType(value, type) {
  if (Array.isArray(type)) return type.some(item => schemaType(value, item));
  if (type === 'null') return value === null;
  if (type === 'array') return Array.isArray(value);
  if (type === 'object') return value !== null && typeof value === 'object' && !Array.isArray(value);
  if (type === 'integer') return Number.isInteger(value);
  if (type === 'number') return typeof value === 'number' && Number.isFinite(value);
  return typeof value === type;
}

function conforms(value, schema, root = schema) {
  if (!schema || typeof schema !== 'object') return true;
  if (schema.$ref) return conforms(value, root.$defs?.[schema.$ref.replace('#/$defs/', '')], root);
  if (schema.type && !schemaType(value, schema.type)) return false;
  if (schema.enum && !schema.enum.some(item => JSON.stringify(item) === JSON.stringify(value))) return false;
  if (schema.minimum !== undefined && !(value >= schema.minimum)) return false;
  if (schema.maximum !== undefined && !(value <= schema.maximum)) return false;
  if (schema.type === 'object' && value && !Array.isArray(value)) {
    for (const key of schema.required || []) if (!Object.prototype.hasOwnProperty.call(value, key)) return false;
    if (schema.additionalProperties === false) for (const key of Object.keys(value)) if (!schema.properties?.[key]) return false;
    for (const [key, child] of Object.entries(schema.properties || {})) if (Object.prototype.hasOwnProperty.call(value, key) && !conforms(value[key], child, root)) return false;
  }
  if (schema.type === 'array' && (!Array.isArray(value) || (schema.items && value.some(item => !conforms(item, schema.items, root))))) return false;
  return true;
}

async function handleRpc(msg, { tools, state, role = 'supervisor', principal = null, executionContext = null, version = '2.3.1', catalogRevision = CATALOG_REVISION }) {
  const { id, method, params } = msg || {};
  const reply = (result) => ({ jsonrpc: '2.0', id, result });
  const fail = (code, message) => ({ jsonrpc: '2.0', id, error: { code, message } });

  switch (method) {
    case 'initialize':
      return reply({
        protocolVersion: params?.protocolVersion || '2025-03-26',
        capabilities: { tools: { listChanged: true } },
        serverInfo: { name: 'Easy MCP', version, catalog_revision: catalogRevision },
        instructions: require('./issue-report-guidance').reportingGuidance(role)
      });
    case 'notifications/initialized':
      return null;
    case 'ping':
      return reply({});
    case 'tools/list':
      return reply({ _meta: { easy_mcp_catalog_revision: catalogRevision, role }, tools: toolList(tools, state.skipJail, state, role) });
    case 'tools/call': {
      try {
        const visibleTools = toolList(tools, state.skipJail, state, role);
        if (!visibleTools.some(candidate => candidate.name === params?.name)) throw new Error('Tool is not available to role: ' + role);
        const text = await callTool(tools, params?.name, params?.arguments, state, role, principal, executionContext);
        const tool = tools.find(candidate => candidate.name === params?.name);
        const result = { content: [{ type: 'text', text }], isError: false };
        // Keep the legacy text block for old clients. New clients can use the
        // structured value when the tool advertised an outputSchema. Tool
        // implementations return JSON strings for these structured tools, so
        // malformed output is omitted rather than presented as false structure.
        if (tool?.outputSchema) {
          try {
            let structured = JSON.parse(text);
            if (tool.structuredContentKey && Array.isArray(structured)) structured = { [tool.structuredContentKey]: structured };
            const expected = tool.outputSchema.type;
            if (conforms(structured, tool.outputSchema)) {
              result.structuredContent = structured;
            }
          } catch {}
        }
        return reply(result);
      } catch (err) {
        const hint = toolFailureHint(err, tools, params?.name, state, role);
        return reply({ content: [{ type: 'text', text: `Error: ${err.message}` }], isError: true,
          ...(hint ? { _meta: { easy_mcp_reporting_hint: hint } } : {}) });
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
  mcpSessions,
  conforms,
  CATALOG_REVISION,
  notifyToolsChanged
};
