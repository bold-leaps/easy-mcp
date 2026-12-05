'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const { spawnSync } = require('node:child_process');
const harness = require('./disposable-agent-harness');
const { createTools, callTool, toolList } = require('../lib/tools');
const { handleRpc } = require('../lib/mcp');

const rpc = (method,id=1,params={}) => ({jsonrpc:'2.0',id,method,params});
const statusCall = (operation_id,id=1) => rpc('tools/call',id,{name:'issue_report_status',arguments:{operation_id}});
const master = 'fixture-supervisor-token', admin = 'fixture-report-wire-admin';
const agentId = 'tab:0/pane:7';

function openSse(port, token) {
  let request,response,buffer='';
  const frames=[];
  const ready=new Promise((resolve,reject)=>{
    request=http.get({hostname:'127.0.0.1',port,path:'/sse',headers:{Authorization:'Bearer '+token}},res=>{
      response=res;
      if(res.statusCode!==200){res.destroy();reject(Error('SSE open failed'));return;}
      res.setEncoding('utf8');
      res.on('data',data=>{
        buffer+=data;
        while(buffer.includes('\n\n')){
          const split=buffer.indexOf('\n\n'),frame=buffer.slice(0,split);buffer=buffer.slice(split+2);
          const dataLine=frame.split('\n').find(line=>line.startsWith('data: '));
          if(frame.startsWith('event: endpoint')&&dataLine)resolve(dataLine.slice(6));
          if(frame.startsWith('event: message')&&dataLine)frames.push(JSON.parse(dataLine.slice(6)));
        }
      });
      res.on('error',reject);
    });
    request.on('error',reject);
    request.setTimeout(10000,()=>request.destroy(Error('SSE timeout')));
  });
  return {ready,frames,close(){response?.destroy();request?.destroy();}};
}

test('actual catalog and direct dispatch share dynamic reporting policy gates',async()=>{
  const state={projectRoot:'/fixture',skipJail:false,disabledTools:[],readOnly:false,disableShell:true};
  let permit=false;
  const calls=[];
  const runtime={
    availability(role,mode){return {available:permit&&['supervisor','agent'].includes(role)&&!state.disabledTools.includes(mode==='status'?'issue_report_status':'submit_issue_report')&&(mode==='status'||!state.readOnly),reason:'reporting_disabled',kinds:[]};},
    async submit(args,context){calls.push([args,context]);return {state:'uncertain'};},
    async status(){return {state:'uncertain'};}
  };
  const tools=createTools(state,()=>{},null,{issueReporting:runtime});
  const names=role=>toolList(tools,false,state,role).map(tool=>tool.name);
  assert.ok(!names('supervisor').includes('submit_issue_report'));
  await assert.rejects(callTool(tools,'submit_issue_report',{},state,'supervisor'),/unavailable/);
  permit=true;
  assert.ok(names('agent').includes('submit_issue_report'));
  assert.ok(!names('observer').includes('submit_issue_report'));
  assert.ok(!names('browser_worker').includes('issue_report_status'));
  const principal={role:'agent'},executionContext={reauthenticate:()=>principal,reauthenticateAsync:async()=>principal};
  await handleRpc(rpc('tools/call',1,{name:'submit_issue_report',arguments:{kind:'bug'}}),{tools,state,role:'agent',principal,executionContext});
  assert.equal(calls.length,1);assert.equal(calls[0][1].reauthenticate,executionContext.reauthenticate);
  // The write path must receive the asynchronous fresh-reauthentication source
  // too: a registered agent cannot re-establish authority synchronously.
  assert.equal(calls[0][1].reauthenticateAsync,executionContext.reauthenticateAsync);
  state.readOnly=true;
  assert.ok(!names('supervisor').includes('submit_issue_report'));
  assert.ok(names('supervisor').includes('issue_report_status'));
  await assert.rejects(callTool(tools,'submit_issue_report',{},state,'supervisor'),/read-only/);
});

test('disposable server: configured tracker is not write proof; real authenticated receipt owner works across transports', {timeout:30000}, async()=>{
  const root=harness.tempRoot('emcp-reporting-wire-');
  const home=path.join(root,'home'),project=path.join(root,'project'),bin=path.join(root,'bin');
  for(const d of [home,project,bin])fs.mkdirSync(d);
  const configDir=path.join(home,'.easy-mcp');
  fs.mkdirSync(configDir);
  const config={reportingEnabled:true,reportingTracker:{host:'github.example.test',owner:'fixture-owner',repository:'fixture-repo',repository_id:'R_FixtureRepo',
    native_type_mapping:{bug:{name:'Bug',id:'IT_Bug'}},disclosure_policy:'sanitized_only'}};
  fs.writeFileSync(path.join(configDir,'config.json'),JSON.stringify(config));
  const session='report-wire-'+process.pid;
  const agent=harness.spawnAgentProcess({binDir:bin,name:'codex',cwd:project,paneId:7,session});
  const panesFile=path.join(root,'panes.json'),modeFile=path.join(root,'mode');
  harness.writePanes(panesFile,[harness.paneEntry({id:7,command:'node '+agent.file,cwd:project})]);
  harness.setTransportMode(modeFile,'complete');
  const zellijBin=harness.writeZellijShim({binDir:bin,panesFile,modeFile});
  const port=await harness.freePort(),streams=[];
  const env=harness.serverEnvironment({home,project,port,session,zellijBin,admin,extra:{EASY_MCP_ENABLE_AGENT_TASK_REPORTING:'1'}});
  let child;
  const request=(route,body,token=null,adminToken=null)=>harness.request(port,route,{method:'POST',body,token,admin:adminToken});
  const mcp=async(message,token)=> (await request('/mcp',message,token)).body.result;
  try {
    child=await harness.startServer(env);
    assert.equal((await request('/api/settings',{enabledAgents:[agentId]},null,admin)).status,200);
    const pairing=await request('/api/agent-task-pairing',{role:'agent',agent_id:agentId},null,admin);
    const registration=await request('/agent/register',{pairingCode:pairing.body.pairing_code,agentId,projectRoot:project});
    assert.equal(registration.status,200);
    const agentToken=registration.body.token;
    const observerPair=await request('/api/agent-task-pairing',{role:'observer',scopes:{agent_instance_id:registration.body.agent_instance_id}},null,admin);
    const observer=await request('/agent/register',{pairingCode:observerPair.body.pairing_code,projectRoot:project});
    assert.equal(observer.status,200);
    // Seed a real local durable receipt without invoking any tracker, with
    // exact installation and fixture credential scope derived by server code.
    const script=`
      const fs=require('node:fs'),path=require('node:path'),crypto=require('node:crypto');
      const {state,loadIssueReportingPolicy,workspaceId}=require('./lib/config');
      const {authenticate}=require('./lib/agent-coordination');
      const {captureReportingAuthority}=require('./lib/issue-report-policy');
      const {createIssueReportStore}=require('./lib/issue-report-store');
      const principal=authenticate(process.argv[1],process.env.EASY_MCP_TOKEN);
      const authority=captureReportingAuthority({getPolicy:loadIssueReportingPolicy,getPrincipal:()=>principal,
        getState:()=>({...state,workspace:workspaceId(state.projectRoot),workspaceActivation:'fixture-seed',enabledAgents:[process.argv[2]]}),mode:'status'});
      const store=createIssueReportStore();
      const record=store.createReport({scope:authority.scope,report_kind:'enhancement',correlation_key:'fixture-wire',payload_digest:'a'.repeat(64),fingerprint:'b'.repeat(64),authorization:authority.authorization()},Date.now());
      store.updateReport({operation_id:record.id,state:'uncertain',reason:'EFFECT_UNCERTAIN',authorization:authority.authorization()},Date.now());
      process.stdout.write(record.id);
    `;
    const seeded=spawnSync(process.execPath,['-e',script,agentToken,agentId],{cwd:path.resolve(__dirname,'..'),env,encoding:'utf8',timeout:10000});
    assert.equal(seeded.status,0,seeded.stderr);
    const id=seeded.stdout.trim();assert.match(id,/^report-[a-f0-9]{24}$/);
    for(const [role,token] of [['agent',agentToken],['supervisor',master],['observer',observer.body.token]]) {
      const list=await mcp(rpc('tools/list',2),token);
      const names=list.tools.map(tool=>tool.name);
      assert.ok(!names.includes('submit_issue_report'));
      assert.equal(names.includes('issue_report_status'),role!=='observer');
      const refused=await mcp(rpc('tools/call',3,{name:'submit_issue_report',arguments:{}}),token);
      assert.equal(refused.isError,true);assert.equal(refused._meta,undefined);
    }
    const owned=await mcp(statusCall(id,4),agentToken);
    assert.equal(owned.isError,false);assert.equal(owned.structuredContent.operation_id,id);
    assert.equal(owned.structuredContent.state,'uncertain');
    assert.equal(owned.structuredContent.kind,'enhancement');
    const foreign=await mcp(statusCall(id,5),master);
    const missing=await mcp(statusCall('report-'+'f'.repeat(24),5),master);
    assert.equal(foreign.isError,true);assert.deepEqual(foreign.content,missing.content);
    const direct=await request('/call',statusCall(id).params,agentToken);
    assert.equal(direct.body.success,true);assert.deepEqual(JSON.parse(direct.body.result),owned.structuredContent);
    const stream=openSse(port,agentToken);streams.push(stream);
    const endpoint=await stream.ready;
    assert.equal((await request(endpoint,statusCall(id,6))).status,202);
    await harness.waitFor(()=>stream.frames.some(frame=>frame.id===6),5000,'receipt response');
    assert.deepEqual(stream.frames.find(frame=>frame.id===6).result.structuredContent,owned.structuredContent);
    fs.writeFileSync(path.join(configDir,'config.json'),JSON.stringify({...config,reportingEnabled:false}));
    assert.equal((await mcp(statusCall(id,7),agentToken)).isError,false);
    const caps=await mcp(rpc('tools/call',8,{name:'get_capabilities',arguments:{}}),master);
    assert.equal(caps.structuredContent.issue_reporting.write.available,false);
    assert.equal(caps.structuredContent.issue_reporting.status.available,true);
    assert.equal((await request('/api/agent-revoke',{agent_instance_id:registration.body.agent_instance_id},null,admin)).status,200);
    assert.equal((await request(endpoint,statusCall(id,9))).status,401);
  } finally {for(const stream of streams)stream.close();await harness.stopServer(child);agent.child.kill('SIGKILL');fs.rmSync(root,{recursive:true,force:true});}
});
