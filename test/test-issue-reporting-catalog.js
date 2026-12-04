'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const { createTools, toolList, callTool } = require('../lib/tools');
const { handleRpc, CATALOG_REVISION } = require('../lib/mcp');

const state = { projectRoot: path.resolve(__dirname, '..'), skipJail: false,
  disabledTools: [], readOnly: false, disableShell: true,
  gitCommitSupported: false, agentTaskReportingEnabled: false,
  nativeAgentInterfacesSupported: false };
const fake = (name, flags = {}) => ({ name, description: 'Original contract',
  inputSchema: { type: 'object' }, run: async () => 'ok', ...flags });

test('all current catalog roles preserve original descriptions and expose honest reporting fallback', async () => {
  const tools = createTools(state, () => {});
  for (const role of ['supervisor', 'agent', 'observer', 'browser_worker']) {
    const reply = await handleRpc({ id: 1, method: 'tools/list' }, { tools, state, role });
    assert.equal(reply.result._meta.easy_mcp_catalog_revision, CATALOG_REVISION);
    for (const entry of reply.result.tools) {
      const original = tools.find(t => t.name === entry.name);
      assert.ok(entry.description.includes(original.description));
      assert.deepEqual(entry.inputSchema, original.inputSchema);
      assert.equal(entry.description.split('Easy MCP reporting:').length, 2);
      assert.match(entry.description, /submit_issue_report .*currently unavailable/);
      assert.match(entry.description, /never bypass/);
    }
  }
});
test('future commands and reporting tools get appropriate role- and policy-aware instructions', () => {
  const tools = [fake('future_tool', { roles: ['supervisor','agent','observer'] }),
    fake('submit_issue_report', { roles: ['supervisor','agent'], write: true }),
    fake('issue_report_status', { roles: ['supervisor','agent'] })];
  const get = (s, role, name) => toolList(tools, false, s, role).find(t => t.name === name).description;
  assert.match(get(state,'agent','future_tool'), /Use submit_issue_report/);
  assert.match(get(state,'observer','future_tool'), /currently unavailable/);
  assert.match(get({...state,readOnly:true},'agent','future_tool'), /currently unavailable/);
  assert.match(get({...state,disabledTools:['submit_issue_report']},'agent','future_tool'), /currently unavailable/);
  assert.match(get(state,'agent','submit_issue_report'), /Do not recursively.*issue_report_status/);
  assert.doesNotMatch(get(state,'agent','issue_report_status'), /Use submit_issue_report/);
  assert.doesNotMatch(get({...state,disabledTools:['issue_report_status']},'agent','submit_issue_report'), /Reconcile the existing operation with issue_report_status/);
});
test('requiresSupervisor overrides broad registered roles using authenticated call role, not shared state', async () => {
  const tool = fake('future_supervisor', { requiresSupervisor:true, roles:['supervisor','agent'] });
  const s = {...state,role:'supervisor'};
  assert.equal(toolList([tool],false,s,'agent').length,0);
  await assert.rejects(() => callTool([tool],tool.name,{},s,'agent'),/not available to role/);
  assert.equal(await callTool([tool],tool.name,{},{...s,role:'agent'},'supervisor'),'ok');
});

test('supervisor capability inventory is not contaminated by mutable shared role metadata', async () => {
  const s = {...state,role:'agent'};
  const tools = createTools(s, () => {});
  const caps = JSON.parse(await callTool(tools,'get_capabilities',{},s,'supervisor'));
  assert.ok(caps.discoverable_tools.includes('supervisor_cycle'));
  assert.ok(caps.callable_tools.includes('supervisor_cycle'));
  assert.equal(caps.unavailable_reasons.supervisor_cycle,undefined);
});
