#!/usr/bin/env node
'use strict';

const fs = require('fs');
const path = require('path');
const { state } = require('./lib/config');
const { createZellijController } = require('./lib/zellij');
const { SupervisorRuntime, initializeManifest } = require('./lib/supervisor-runtime');

const args = process.argv.slice(2);
const command = args.find(arg => !arg.startsWith('--')) || 'status';
function value(name, fallback) { const i = args.indexOf(name); return i >= 0 ? args[i + 1] || fallback : fallback; }
function configure() {
  state.projectRoot = path.resolve(value('--project', state.projectRoot));
  state.supervisorInstallationId = value('--installation-id', state.installationId);
  state.supervisorScope = value('--scope', `local:${path.basename(state.projectRoot)}`);
  state.enabledAgents = String(value('--agents', '')).split(',').map(item => item.trim()).filter(Boolean);
  state.supervisorPilotEnabled = args.includes('--dispatch');
  state.agentTaskReportingEnabled = args.includes('--dispatch');
}
async function main() {
  configure();
  const zellij = createZellijController({ workspaceGeneration: () => state.workspaceGeneration || `runtime:${state.supervisorScope}` });
  if (command === 'init') {
    const file = value('--manifest', ''); if (!file) throw new Error('init requires --manifest PATH');
    const manifest = JSON.parse(fs.readFileSync(path.resolve(file), 'utf8'));
    console.log(JSON.stringify(initializeManifest({ state, manifest }), null, 2)); return;
  }
  const runtime = new SupervisorRuntime({ state, zellij, intervalMs: Number(value('--interval-ms', '5000')) });
  if (command === 'status') { console.log(JSON.stringify(await runtime.adapter.status(), null, 2)); return; }
  if (command === 'reconstruct') { console.log(JSON.stringify(runtime.adapter.reconstruct(), null, 2)); return; }
  if (command === 'stop') { console.log(JSON.stringify(runtime.stop(), null, 2)); return; }
  if (command === 'once') { console.log(JSON.stringify(await runtime.start({ dispatch: args.includes('--dispatch'), once: true }), null, 2)); return; }
  if (command === 'start') {
    process.on('SIGINT', () => { runtime.stop(); process.exit(0); }); process.on('SIGTERM', () => { runtime.stop(); process.exit(0); });
    console.log(JSON.stringify(await runtime.start({ dispatch: args.includes('--dispatch') }), null, 2));
    await new Promise(() => {});
    return;
  }
  throw new Error(`unknown supervisor command: ${command}`);
}
main().catch(error => { console.error(JSON.stringify({ error: error.message })); process.exitCode = 1; });
