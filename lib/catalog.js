'use strict';

// One authority for initialization, discovery, and capability revision.
const CATALOG_REVISION = '2026-12-04.8';

function assertUniqueToolNames(tools) {
  const seen = new Set();
  for (const tool of tools) {
    if (typeof tool.name !== 'string' || !tool.name || seen.has(tool.name)) {
      throw new Error('Invalid or duplicate MCP tool name: ' + String(tool.name));
    }
    seen.add(tool.name);
  }
}

module.exports = { CATALOG_REVISION, assertUniqueToolNames };
