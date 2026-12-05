'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const {readReportingPolicy,reportingCapability,captureReportingAuthority,captureReportingAuthorityAsync}=require('../lib/issue-report-policy');
const fixture={
  reportingEnabled:true,
  reportingTracker:{host:'github.example.test',owner:'fixture-owner',repository:'fixture-repo',repository_id:'R_FixtureRepo',
    native_type_mapping:{bug:{name:'Bug',id:'IT_FixtureBug'},enhancement:{name:'Feature',id:'IT_FixtureFeature'}},
    disclosure_policy:'sanitized_only'},
  reportingBudget:10
};
const proof={service_ready:true,identity_verified:true,verified_at_ms:Date.now(),...Object.fromEntries(['host','owner','repository','repository_id'].map(k=>[k,fixture.reportingTracker[k]])),
  issues_enabled:true,write_verified:true,native_types:[{id:'IT_FixtureBug',name:'Bug'},{id:'IT_FixtureFeature',name:'Feature'}]};
const state={installationId:'fixture-install',workspace:'/fixture/project',workspaceActivation:'epoch1',
  agentTaskReportingEnabled:true,enabledAgents:['tab:1/pane:2'],disabledTools:[],readOnly:false,disableShell:true};
const agent={role:'agent',principal_id:'fixture-agent-token-id',agent_instance_id:'fixture-instance',agent_id:'tab:1/pane:2',
  project_root:state.workspace,session_id:'fixture-session',session_generation:1,terminal_authority:true};
const supervisor={role:'supervisor',principal_id:'fixture-supervisor'};
test('configuration is explicit, default-off, exact and never itself proves live write capability',()=>{
  assert.equal(readReportingPolicy({}).enabled,false);
  assert.equal(readReportingPolicy({...fixture,reportingEnabled:'true'}).enabled,false);
  assert.equal(readReportingPolicy({...fixture,reportingEnabled:false}).identity.repository_id,'R_FixtureRepo');
  const policy=readReportingPolicy(fixture);
  assert.equal(policy.enabled,true);
  assert.equal(reportingCapability(policy,null).reason,'reporting_service_unavailable');
  assert.equal(reportingCapability(policy,{...proof,verified_at_ms:Date.now()-31000}).reason,'tracker_verification_stale');
  assert.equal(reportingCapability(policy,{...proof,verified_at_ms:Date.now()+1000}).reason,'tracker_verification_stale');
  assert.equal(reportingCapability(policy,{...proof,issues_enabled:false}).reason,'tracker_issues_disabled');
  assert.equal(reportingCapability(policy,{...proof,repository_id:'R_Other'}).reason,'tracker_identity_unverified');
  assert.equal(reportingCapability(policy,{...proof,write_verified:false}).reason,'tracker_write_unverified');
  assert.deepEqual(reportingCapability(policy,proof),{available:true,reason:null,kinds:['bug','enhancement']});
  assert.deepEqual(reportingCapability(policy,{...proof,native_types:[{name:'Bug',id:'IT_Wrong'}]}),{available:false,reason:'native_type_unavailable'});
});
test('malformed tracker, native mapping and disclosure policy fail closed',()=>{
  for(const patch of [{host:'https://github.example.test'},{owner:'--option'},{repository:'../bad'},
    {repository_id:'arbitrary'},{repository_id:'R_'},{native_type_mapping:{bug:'Bug'}},{disclosure_policy:'anything'}])
    assert.equal(readReportingPolicy({...fixture,reportingTracker:{...fixture.reportingTracker,...patch}}).enabled,false);
  assert.equal(readReportingPolicy({...fixture,reportingBudget:0}).enabled,false);
});
function context(overrides={}){
  let currentState={...state},currentPrincipal=agent,currentPolicy=readReportingPolicy(fixture),currentProof={...proof};
  const get=()=>captureReportingAuthority({getState:()=>currentState,getPrincipal:()=>currentPrincipal,
    getPolicy:()=>currentPolicy,getProof:()=>currentProof,kind:'bug',...overrides});
  return {get,updateState:v=>currentState={...currentState,...v},updatePrincipal:v=>currentPrincipal=v,
    updatePolicy:v=>currentPolicy=readReportingPolicy(v),updateProof:v=>currentProof={...currentProof,...v}};
}
test('authorized agent with generic Shell disabled gets only opaque reporting scope; non-agent roles fail',()=>{
  const c=context(),a=c.get();
  assert.equal(a.nativeType.id,'IT_FixtureBug');
  assert.equal(a.authorization().principal_id,a.scope.principal_id);
  assert.match(a.scope.principal_id,/^[a-f0-9]{64}$/);
  assert.doesNotMatch(JSON.stringify(a.scope),/fixture-agent-token-id|\/fixture\/project/);
  c.updatePrincipal(supervisor);assert.ok(c.get().authorization().epoch);
  for(const principal of [null,{role:'observer',principal_id:'observer'},{role:'browser_worker',principal_id:'worker'},
    {...agent,project_root:'/other'},{...agent,session_generation:undefined}]){
    c.updatePrincipal(principal);assert.throws(c.get,{code:'REPORTING_UNAUTHORIZED'});
  }
});
test('fresh authorization refuses changes, revocation, tool disable, workspace activation and native type drift',()=>{
  const cases=[
    c=>c.updateState({readOnly:true}),c=>c.updateState({enabledAgents:[]}),
    c=>c.updateState({disabledTools:['submit_issue_report']}),c=>c.updateState({workspaceActivation:'epoch2'}),
    c=>c.updatePrincipal(null),c=>c.updatePrincipal({...agent,session_generation:2}),
    c=>c.updateProof({write_verified:false}),c=>c.updatePolicy({...fixture,reportingEnabled:false})
  ];
  for(const update of cases){const c=context(),a=c.get();update(c);assert.throws(a.authorization,{code:'AUTHORIZATION_REVOKED'});}
});
test('status retains scoped ownership under read-only/disabled writes; write still unavailable',()=>{
  const c=context({mode:'status'});c.updatePolicy({...fixture,reportingEnabled:false});
  c.updateState({readOnly:true,disabledTools:['submit_issue_report']});
  const a=c.get();assert.equal(a.nativeType,null);assert.ok(a.authorization().epoch);
  c.updateState({disabledTools:['issue_report_status']});
  assert.throws(a.authorization,{code:'AUTHORIZATION_REVOKED'});
});

test('actual local config loader defaults off and sees human-owned policy changes without restart',()=>{
  const fs=require('node:fs'),os=require('node:os'),path=require('node:path');
  const {spawnSync}=require('node:child_process');
  const home=fs.mkdtempSync(path.join(os.tmpdir(),'emcp-report-policy-'));
  const configModule=path.resolve(__dirname,'../lib/config.js');
  const cfgDir=path.join(home,'.easy-mcp');
  const cfgFile=path.join(cfgDir,'config.json');
  fs.mkdirSync(cfgDir,{recursive:true});
  const env={...process.env,HOME:home,EASY_MCP_PROJECT:home,EASY_MCP_LOG_DIR:path.join(home,'logs'),
    EASY_MCP_TOKEN:'fixture-token',EASY_MCP_ADMIN_SECRET:'fixture-admin',EASY_MCP_TUNNEL:'none'};
  try{
    const child=spawnSync(process.execPath,['-e',`const assert=require('node:assert/strict');const fs=require('node:fs');const cfg=require(${JSON.stringify(configModule)});assert.equal(cfg.loadIssueReportingPolicy().enabled,false);fs.writeFileSync(cfg.configFile,${JSON.stringify(JSON.stringify(fixture))});assert.equal(cfg.loadIssueReportingPolicy().enabled,true);fs.writeFileSync(cfg.configFile,'{malformed');assert.equal(cfg.loadIssueReportingPolicy().enabled,false);`],{env,cwd:home,timeout:10000,encoding:'utf8'});
    assert.equal(child.status,0,child.stderr);
    assert.ok(fs.existsSync(cfgFile));
  }finally{fs.rmSync(home,{recursive:true,force:true});}
});
test('async authority needs fresh agent continuity and refuses after a revoked refresh',async()=>{
  const policy=readReportingPolicy(fixture);
  let live={...agent};
  let revision=policy;
  const options={getPolicy:()=>revision,getState:()=>state,getProof:()=>proof,
    getPrincipal:async()=>live,mode:'write',kind:'bug'};
  const authority=await captureReportingAuthorityAsync(options);
  assert.match(authority.scope.principal_id,/^[a-f0-9]{64}$/);
  assert.deepEqual(authority.nativeType,{name:'Bug',id:'IT_FixtureBug'});
  const epoch=authority.authorization().epoch;
  await authority.reauthorize();
  assert.equal(authority.authorization().epoch,epoch);
  // Lost continuity is observed only by an asynchronous refresh, and a failed
  // refresh invalidates the authority for every later synchronous checkpoint.
  live=null;
  await assert.rejects(()=>authority.reauthorize(),{code:'AUTHORIZATION_REVOKED'});
  assert.throws(()=>authority.authorization(),{code:'AUTHORIZATION_REVOKED'});
  // A changed policy revision is a different authority epoch.
  live={...agent};
  const stable=await captureReportingAuthorityAsync(options);
  revision=readReportingPolicy({...fixture,reportingBudget:9});
  await assert.rejects(()=>stable.reauthorize(),{code:'AUTHORIZATION_REVOKED'});
  // The synchronous capture cannot accept a promise-returning principal; it
  // refuses instead of treating a pending observation as an authenticated one.
  assert.throws(()=>captureReportingAuthority({...options,getPrincipal:()=>Promise.resolve(agent)}),
    {code:'REPORTING_UNAVAILABLE'});
});
