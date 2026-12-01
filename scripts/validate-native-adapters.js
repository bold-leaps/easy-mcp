'use strict';

const fs = require('fs');
const path = require('path');

const root = path.join(__dirname, '..', 'integrations', 'codex-native-telemetry');
const manifest = JSON.parse(fs.readFileSync(path.join(root, 'plugin.json')));
const hooks = JSON.parse(fs.readFileSync(path.join(root, 'hooks', 'hooks.json')));
if (manifest.name !== 'easy-mcp-native-telemetry' || manifest.extensions?.['com.openai']?.hooks !== './hooks/hooks.json') throw new Error('Codex manifest does not declare the documented hooks path');
for (const [event, groups] of Object.entries(hooks.hooks || {})) {
  if (!Array.isArray(groups) || groups.length !== 1 || !Array.isArray(groups[0].hooks) || groups[0].hooks.length !== 1) throw new Error(`invalid nested hook group: ${event}`);
  const command = groups[0].hooks[0];
  if (command.type !== 'command' || command.command !== 'node ${PLUGIN_ROOT}/emit.js') throw new Error(`invalid hook command: ${event}`);
}
for (const file of ['emit.js', 'mapper.js', 'outbox.js']) {
  if (!fs.statSync(path.join(root, file)).isFile()) throw new Error(`missing Codex adapter file: ${file}`);
}
console.log(JSON.stringify({ valid: true, manifest: manifest.name, hook_events: Object.keys(hooks.hooks).length }));
