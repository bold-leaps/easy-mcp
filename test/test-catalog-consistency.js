'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { createTools, toolList, callTool } = require('../lib/tools');
const { handleRpc, CATALOG_REVISION } = require('../lib/mcp');
const { assertUniqueToolNames } = require('../lib/catalog');

function state(overrides = {}) {
  return { projectRoot: path.resolve(__dirname, '..'), recentProjects: [],
    disabledTools: [], enabledAgents: [], readOnly: false, disableShell: true,
    skipJail: false, gitCommitEnabled: false, gitCommitSupported: false,
    agentTaskReportingEnabled: false, nativeAgentInterfacesSupported: false,
    startedAt: Date.now(), ...overrides };
}

test('duplicate tool registration is rejected, not silently shadowed', () => {
  assert.throws(() => assertUniqueToolNames([{name:'supervisor_status'}, {name:'supervisor_status'}]), /duplicate MCP tool name/);
  const s = state();
  const tools = createTools(s, () => {});
  assert.equal(new Set(tools.map(t => t.name)).size, tools.length);
  for (const role of ['supervisor', 'agent', 'observer', 'browser_worker']) {
    const names = toolList(tools, s.skipJail, s, role).map(t => t.name);
    assert.equal(new Set(names).size, names.length);
  }
  assert.equal(tools.filter(t => t.name === 'supervisor_status').length, 1);
  assert.equal(tools.filter(t => t.name === 'supervisor_cycle').length, 1);
  assert.equal(tools.find(t => t.name === 'supervisor_cycle').write, true);
});

test('wire capability inventory agrees with discovery across safety settings', async () => {
  for (const overrides of [{}, {readOnly: true, disabledTools:['read_file']},
    {skipJail:true, gitCommitEnabled:true, gitCommitSupported:true, agentTaskReportingEnabled:true, nativeAgentInterfacesSupported:true},
    {gitCommitEnabled:true, gitCommitSupported:false}]) {
    const s = state(overrides);
    const tools = createTools(s, () => {});
    const wire = await handleRpc({id:1,method:'tools/list'}, {tools,state:s});
    const init = await handleRpc({id:2,method:'initialize'}, {tools,state:s});
    const caps = JSON.parse(await callTool(tools,'get_capabilities',{},s));
    const names = wire.result.tools.map(t => t.name);
    assert.deepEqual(caps.discoverable_tools, names);
    assert.ok(caps.callable_tools.every(name => names.includes(name)));
    assert.equal(caps.catalog_revision, CATALOG_REVISION);
    assert.equal(wire.result._meta.easy_mcp_catalog_revision, CATALOG_REVISION);
    assert.equal(init.result.serverInfo.catalog_revision, CATALOG_REVISION);
    assert.ok(!names.includes('browser_worker_fetch'));
    assert.equal(caps.unavailable_reasons.browser_worker_fetch, 'role_unavailable');
    if (!s.gitCommitSupported) {
      assert.ok(!names.includes('git_commit_preview'));
      assert.equal(caps.unavailable_reasons.git_commit_preview,
        s.gitCommitEnabled ? 'git_commit_transaction_unavailable' : 'git_commit_disabled');
    }
    if (!s.skipJail) assert.equal(caps.unavailable_reasons.set_project,'hidden_by_folder_jail');
    if (s.disabledTools.includes('read_file')) assert.equal(caps.unavailable_reasons.read_file,'disabled_by_user');
  }
});

// The supervisor tools are prepended outside the literal catalog, so a future
// edit could drop them back into duplication or quietly lose a safety flag.
test('the prepended supervisor tools keep their role, write and annotation gates', async () => {
  const s = state();
  const tools = createTools(s, () => {});
  const byName = new Map(tools.map(t => [t.name, t]));
  assert.equal(byName.get('supervisor_cycle').requiresSupervisor, true, 'the surviving cycle tool keeps the supervisor gate');
  assert.equal(byName.get('supervisor_cycle').write, true, 'the surviving cycle tool stays mutating');
  assert.ok(!byName.get('supervisor_status').write && !byName.get('supervisor_status').shell, 'status stays observation-only');
  assert.ok(!byName.get('supervisor_reconstruct').write, 'reconstruction stays observation-only');

  const supervisorNames = toolList(tools, s.skipJail, s, 'supervisor').map(t => t.name);
  for (const name of ['supervisor_status', 'supervisor_cycle', 'supervisor_poll', 'supervisor_reconstruct']) {
    assert.ok(supervisorNames.includes(name), `${name} stays discoverable to the supervisor`);
  }
  for (const role of ['agent', 'observer', 'browser_worker']) {
    const names = toolList(tools, s.skipJail, s, role).map(t => t.name);
    for (const name of ['supervisor_status', 'supervisor_cycle', 'supervisor_poll', 'supervisor_reconstruct', 'get_capabilities']) {
      assert.ok(!names.includes(name), `${name} is not discoverable to role ${role}`);
    }
    await assert.rejects(() => callTool(tools, 'supervisor_cycle', {}, s, role), /not available to role/, `role ${role} cannot invoke a supervisor cycle`);
  }

  const wire = await handleRpc({ id: 1, method: 'tools/list' }, { tools, state: s });
  const annotations = new Map(wire.result.tools.map(t => [t.name, t.annotations]));
  assert.equal(annotations.get('supervisor_status').readOnlyHint, true, 'status is annotated read-only');
  assert.equal(annotations.get('supervisor_reconstruct').readOnlyHint, true, 'reconstruction is annotated read-only');
  assert.notEqual(annotations.get('supervisor_cycle').readOnlyHint, true, 'a cycle can dispatch, so it is never annotated read-only');
});

test('force-submit is supervisor-only, confirmation-gated and safety-gated', async () => {
  const s = state({ enabledAgents: ['tab:1/pane:2'] });
  const tools = createTools(s, () => {}, { available: true, forceSubmit: async () => ({}) });
  const force = tools.find(tool => tool.name === 'agent_force_submit');
  assert.ok(force);
  assert.equal(force.requiresSupervisor, true);
  assert.equal(force.requiresEnabledAgent, true);
  assert.equal(force.inputSchema.properties.confirmation.const, true);
  assert.ok(toolList(tools, s.skipJail, s, 'supervisor').some(tool => tool.name === 'agent_force_submit'));
  for (const role of ['agent', 'observer', 'browser_worker']) {
    assert.ok(!toolList(tools, s.skipJail, s, role).some(tool => tool.name === 'agent_force_submit'));
    await assert.rejects(() => callTool(tools, 'agent_force_submit', {}, s, role), /not available to role/);
  }
  await assert.rejects(() => callTool(tools, 'agent_force_submit', {
    agent_id: 'tab:1/pane:2', request_id: 'request', confirmation: false
  }, s), /explicit confirmation/);
  await assert.rejects(() => callTool(tools, 'agent_force_submit', {
    agent_id: 'tab:1/pane:2', request_id: 'request', confirmation: true
  }, { ...s, readOnly: true }), /read-only/);
  await assert.rejects(() => callTool(tools, 'agent_force_submit', {
    agent_id: 'tab:1/pane:2', request_id: 'request', confirmation: true
  }, { ...s, disabledTools: ['agent_force_submit'] }), /disabled/);
});

// Capability reason codes are a published contract: an emitted code that the
// tool description does not name is invisible to clients.
test('every emitted capability reason code is documented in the tool contract', async () => {
  const s = state({ readOnly: true, gitCommitEnabled: true, gitCommitSupported: false });
  const tools = createTools(s, () => {});
  const caps = JSON.parse(await callTool(tools, 'get_capabilities', {}, s));
  const description = tools.find(t => t.name === 'get_capabilities').description;
  const emitted = new Set(Object.values(caps.unavailable_reasons));
  assert.ok(emitted.size >= 5, `expected several refusal reasons, saw ${[...emitted].join(', ')}`);
  for (const code of emitted) {
    assert.ok(description.includes(code), `capability reason ${code} must be named in the get_capabilities description`);
  }
});
