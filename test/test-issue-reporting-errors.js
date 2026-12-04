'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { callTool, toolFailureHint } = require('../lib/tools');
const { handleRpc } = require('../lib/mcp');
const harness = require('./disposable-agent-harness');

const state = { projectRoot: '/tmp', disabledTools: [], skipJail: false,
  readOnly: false, disableShell: true, nativeAgentInterfacesSupported: false };
const fake = (name, flags = {}) => ({ name, description: 'fixture tool',
  inputSchema: { type: 'object' }, run: async () => 'ok', ...flags });
const rpc = (name, args = {}) => ({ jsonrpc: '2.0', id: 8, method: 'tools/call',
  params: { name, arguments: args } });

test('execution failures preserve original text, code and object; hints have no argument or error echo', async () => {
  const failure = Object.freeze(Object.assign(new Error('private-fixture-message'), { code: 'ENOENT' }));
  const tools = [fake('read_fixture', { run: async () => { throw failure; } })];
  let thrown;
  try { await callTool(tools, 'read_fixture', { secret: 'private-fixture-argument' }, state); }
  catch (e) { thrown = e; }
  assert.equal(thrown, failure);
  assert.equal(thrown.code, 'ENOENT');
  const reply = await handleRpc(rpc('read_fixture', { secret: 'private-fixture-argument' }), { tools, state });
  assert.equal(reply.result.isError, true);
  assert.deepEqual(reply.result.content, [{ type: 'text', text: 'Error: private-fixture-message' }]);
  assert.equal(reply.result.structuredContent, undefined);
  const hint = reply.result._meta.easy_mcp_reporting_hint;
  assert.equal(hint.action, 'notify_supervisor');
  assert.match(hint.guidance, /Intended policy refusals are not bugs/);
  assert.doesNotMatch(JSON.stringify(hint), /private-fixture|ENOENT/);
  assert.equal(toolFailureHint(failure, tools, 'other_tool', state), null);
});

test('authorization refusals and successful outputs never gain execution hints', async () => {
  const tools = [fake('write_fixture', { write: true }), fake('read_fixture')];
  for (const [name, s, role] of [
    ['write_fixture', {...state,readOnly:true}, 'supervisor'],
    ['read_fixture', {...state,disabledTools:['read_fixture']}, 'supervisor'],
    ['read_fixture', state, 'observer'],
    ['private-unregistered-tool', state, 'supervisor']
  ]) {
    const reply = await handleRpc(rpc(name), {tools,state:s,role});
    assert.equal(reply.result.isError,true);
    assert.equal(reply.result._meta,undefined);
  }
  const success = await handleRpc(rpc('read_fixture'), {tools,state});
  assert.deepEqual(success.result,{content:[{type:'text',text:'ok'}],isError:false});
});

test('reporting errors reconcile without recursion and honor role, readonly and disable gates', async () => {
  const fail = async () => { throw Error('fixture error'); };
  const roles = ['supervisor','agent'];
  const tools = [fake('read_fixture',{roles,run:fail}),
    fake('submit_issue_report',{roles,write:true,run:fail}),
    fake('issue_report_status',{roles,run:fail})];
  const action = async (name,s=state,role='agent') => (await handleRpc(rpc(name),{tools,state:s,role})).result._meta?.easy_mcp_reporting_hint?.action;
  assert.equal(await action('read_fixture'),'submit_issue_report');
  assert.equal(await action('read_fixture',{...state,readOnly:true}),'notify_supervisor');
  assert.equal(await action('read_fixture',{...state,disabledTools:['submit_issue_report']}),'notify_supervisor');
  assert.equal(await action('submit_issue_report'),'issue_report_status');
  assert.equal(await action('submit_issue_report',{...state,disabledTools:['issue_report_status']}),'notify_supervisor');
  assert.equal(await action('issue_report_status'),'notify_supervisor');
});

function openSse(port, token) {
  let request, buffer = '', response;
  const messages = [];
  let endpoint;
  const ready = new Promise((resolve,reject) => {
    request = http.get({hostname:'127.0.0.1',port,path:'/sse',headers:{Authorization:'Bearer '+token}}, res => {
      response=res;
      if (res.statusCode!==200) { reject(Error('SSE HTTP '+res.statusCode)); res.destroy(); return; }
      res.setEncoding('utf8');
      res.on('data', chunk => {
        buffer += chunk;
        while (buffer.includes('\n\n')) {
          const i=buffer.indexOf('\n\n');
          const frame=buffer.slice(0,i); buffer=buffer.slice(i+2);
          const data=frame.split('\n').find(line=>line.startsWith('data: '))?.slice(6);
          if (!data) continue;
          if (frame.startsWith('event: endpoint')) { endpoint=data; resolve(data); }
          if (frame.startsWith('event: message')) messages.push(JSON.parse(data));
        }
      });
      res.on('error', reject);
    });
    request.on('error',reject);
    request.setTimeout(8000,()=>request.destroy(Error('SSE timeout')));
  });
  return {ready,messages,close(){response?.destroy();request?.destroy();}};
}

test('disposable server gives identical reporting hints over streamable HTTP, SSE and /call', {timeout:30000}, async () => {
  const root=harness.tempRoot('emcp-reporting-errors-');
  const home=path.join(root,'home'), project=path.join(root,'project'), bin=path.join(root,'bin');
  fs.mkdirSync(home);fs.mkdirSync(project);fs.mkdirSync(bin);
  const panesFile=path.join(root,'panes.json'),modeFile=path.join(root,'mode');
  harness.writePanes(panesFile,[]);harness.setTransportMode(modeFile,'complete');
  const zellijBin=harness.writeZellijShim({binDir:bin,panesFile,modeFile});
  const port=await harness.freePort(),token='fixture-supervisor-token';
  let child,sse;
  try {
    child=await harness.startServer(harness.serverEnvironment({home,project,port,session:'fixture-report-errors',zellijBin,admin:'fixture-report-admin'}));
    const message=rpc('read_file',{path:'missing-fixture.txt'});
    const direct=await harness.request(port,'/call',{method:'POST',token,body:message.params});
    const stream=await harness.request(port,'/mcp',{method:'POST',token,body:message});
    assert.equal(direct.status,400);
    assert.equal(direct.body.success,false);
    assert.equal(stream.status,200);
    assert.equal(stream.body.result.isError,true);
    assert.equal(stream.body.result.content[0].text,'Error: '+direct.body.error);
    assert.deepEqual(stream.body.result._meta.easy_mcp_reporting_hint,direct.body.reporting_hint);
    assert.equal(direct.body.reporting_hint.tool,'read_file');
    assert.doesNotMatch(JSON.stringify(direct.body.reporting_hint),/missing-fixture/);
    sse=openSse(port,token);
    const endpoint=await sse.ready;
    assert.ok(endpoint.startsWith('/messages?'));
    const post=await harness.request(port,endpoint,{method:'POST',token,body:message});
    assert.equal(post.status,202);
    await harness.waitFor(()=>sse.messages.length===1,5000,'SSE response');
    assert.deepEqual(sse.messages[0],stream.body);
  } finally {sse?.close();await harness.stopServer(child);fs.rmSync(root,{recursive:true,force:true});}
});

// Review controls (P15-D3b).

// Tools commonly reuse one sentinel Error instance. Binding the hint to the
// single last writer made a concurrent request lose its hint non-deterministically.
test('a shared sentinel error keeps both concurrent hints and never names an inner tool', async () => {
  const shared = new Error('shared-fixture-sentinel');
  const throwing = name => fake(name, { run: async () => { throw shared; } });
  const tools = [throwing('alpha_fixture'), throwing('beta_fixture')];
  const [alpha, beta] = await Promise.all([
    handleRpc(rpc('alpha_fixture'), { tools, state }),
    handleRpc(rpc('beta_fixture'), { tools, state }),
  ]);
  assert.equal(alpha.result._meta.easy_mcp_reporting_hint.tool, 'alpha_fixture',
    'a concurrent request must not lose its hint because another tool threw the same object');
  assert.equal(beta.result._meta.easy_mcp_reporting_hint.tool, 'beta_fixture');
  assert.doesNotMatch(JSON.stringify(alpha.result._meta), /shared-fixture-sentinel/);

  const inner = throwing('inner_fixture');
  const outer = fake('outer_fixture', { run: async () => {
    try { await callTool([inner], 'inner_fixture', {}, state); } catch (err) { throw err; }
  } });
  const nested = await handleRpc(rpc('outer_fixture'), { tools: [inner, outer], state });
  const nestedHint = nested.result._meta.easy_mcp_reporting_hint;
  assert.equal(nestedHint.tool, 'outer_fixture', 'the invoked tool is named, never its delegate');
  assert.doesNotMatch(JSON.stringify(nestedHint), /inner_fixture|shared-fixture-sentinel/);
});

test('capability, supervisor-only and jail gates never carry a hint; the same tool failing does', async () => {
  const boom = async () => { throw Error('fixture gate probe'); };
  const tools = [
    fake('git_fixture', { requiresGitCommit: true, run: boom }),
    fake('task_fixture', { requiresAgentTaskReporting: true, run: boom }),
    fake('native_fixture', { requiresNativeAgentInterfaces: true, run: boom }),
    fake('sup_fixture', { requiresSupervisor: true, run: boom }),
  ];
  const gated = { ...state, gitCommitSupported: false, agentTaskReportingEnabled: false,
    nativeAgentInterfacesSupported: false };
  for (const [name, role] of [['git_fixture', 'supervisor'], ['task_fixture', 'supervisor'],
    ['native_fixture', 'supervisor'], ['sup_fixture', 'agent']]) {
    const refused = await handleRpc(rpc(name), { tools, state: gated, role });
    assert.equal(refused.result.isError, true, `${name} must stay refused`);
    assert.equal(refused.result._meta, undefined, `${name} gate rejection carries no hint`);
  }
  const open = { ...state, gitCommitSupported: true, agentTaskReportingEnabled: true,
    nativeAgentInterfacesSupported: true };
  for (const name of ['git_fixture', 'task_fixture', 'native_fixture', 'sup_fixture']) {
    const failed = await handleRpc(rpc(name), { tools, state: name === 'sup_fixture' ? gated : open });
    assert.equal(failed.result._meta.easy_mcp_reporting_hint.tool, name,
      `${name} failing after the gate passes must carry the hint`);
  }
});

test('a reporter hidden for the caller role is never offered as the hint action', async () => {
  const fail = async () => { throw Error('fixture error'); };
  const tools = [fake('read_fixture', { roles: ['supervisor', 'agent'], run: fail }),
    fake('submit_issue_report', { roles: ['supervisor'], write: true, run: fail })];
  const agent = await handleRpc(rpc('read_fixture'), { tools, state, role: 'agent' });
  assert.equal(agent.result._meta.easy_mcp_reporting_hint.action, 'notify_supervisor',
    'a role that cannot report is not told to report');
  const supervisor = await handleRpc(rpc('read_fixture'), { tools, state, role: 'supervisor' });
  assert.equal(supervisor.result._meta.easy_mcp_reporting_hint.action, 'submit_issue_report');
});

test('reporting tool failures never offer another report on either surface', async () => {
  const fail = async () => { throw Error('reporter fixture error'); };
  const tools = [fake('submit_issue_report', { write: true, run: fail }),
    fake('issue_report_status', { run: fail })];
  for (const name of ['submit_issue_report', 'issue_report_status']) {
    const wire = await handleRpc(rpc(name), { tools, state });
    const hint = wire.result._meta.easy_mcp_reporting_hint;
    assert.equal(hint.kind, 'reporting_failure');
    assert.notEqual(hint.action, 'submit_issue_report', 'no recursive report offer');
    assert.match(hint.guidance, /Do not recursively report/);
    assert.doesNotMatch(JSON.stringify(hint), /reporter fixture error/);
  }
});
