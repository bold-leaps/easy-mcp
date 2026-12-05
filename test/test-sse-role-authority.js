'use strict';

const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const http=require('node:http');
const path=require('node:path');
const harness=require('./disposable-agent-harness');
const {createSseAuthority}=require('../lib/sse-authority');

const ADMIN='fixture-sse-admin';
const MASTER='fixture-supervisor-token';
const AGENT='tab:0/pane:7';
const rpc=(method,id=1,params={})=>({jsonrpc:'2.0',id,method,params});
function openStream(port,route,token){
  let req,res,buffer='';
  const frames=[];
  const ready=new Promise((resolve,reject)=>{
    req=http.get({hostname:'127.0.0.1',port,path:route,headers:{Authorization:'Bearer '+token,Accept:'text/event-stream'}},r=>{
      res=r;
      if(r.statusCode!==200){r.resume();reject(Error('SSE status '+r.statusCode));return;}
      r.setEncoding('utf8');
      r.on('data',chunk=>{
        buffer+=chunk;
        while(buffer.includes('\n\n')){
          const i=buffer.indexOf('\n\n'),frame=buffer.slice(0,i);buffer=buffer.slice(i+2);
          const data=frame.split('\n').find(line=>line.startsWith('data: '))?.slice(6);
          if(frame.startsWith('event: endpoint')&&data){
            const u=new URL(data,'http://127.0.0.1:'+port);
            resolve({path:u.pathname+u.search,sessionId:u.searchParams.get('sessionId'),token:u.searchParams.get('token')});
          }else if(frame.startsWith('event: message')&&data)frames.push(JSON.parse(data));
        }
      });
      r.on('error',reject);
    });
    req.on('error',reject);
    req.setTimeout(15000,()=>req.destroy(Error('SSE timeout')));
  });
  return {ready,frames,close(){res?.destroy();req?.destroy();}};
}

test('disposable SSE endpoint tokens preserve the originating role, path, stream ownership and revocation', {timeout:60000},async()=>{
  const root=harness.tempRoot('emcp-sse-role-');
  const home=path.join(root,'home'),project=path.join(root,'project'),bin=path.join(root,'bin');
  for(const d of [home,project,bin])fs.mkdirSync(d);
  const session='fixture-sse-role-'+process.pid;
  const agent=harness.spawnAgentProcess({binDir:bin,name:'codex',cwd:project,paneId:7,session});
  const panesFile=path.join(root,'panes.json'),modeFile=path.join(root,'mode');
  harness.writePanes(panesFile,[harness.paneEntry({id:7,command:'node '+agent.file,cwd:project})]);
  harness.setTransportMode(modeFile,'complete');
  const zellijBin=harness.writeZellijShim({binDir:bin,panesFile,modeFile});
  const port=await harness.freePort(),streams=[];
  let child;
  const request=(route,body,token=null,admin=null)=>harness.request(port,route,{method:'POST',body,token,admin});
  const open=async(route,token)=>{const s=openStream(port,route,token);streams.push(s);return {...await s.ready,stream:s};};
  const getResult=async(endpoint,msg,token=null)=>{
    const res=await request(endpoint.path,msg,token);
    if(endpoint.path.startsWith('/messages')){
      assert.equal(res.status,202);
      await harness.waitFor(()=>endpoint.stream.frames.some(f=>f.id===msg.id),5000,'legacy response');
      return endpoint.stream.frames.find(f=>f.id===msg.id);
    }
    assert.equal(res.status,200);
    return res.body;
  };
  try{
    child=await harness.startServer(harness.serverEnvironment({home,project,port,session,zellijBin,admin:ADMIN,extra:{EASY_MCP_ENABLE_AGENT_TASK_REPORTING:'1'}}));
    assert.equal((await request('/api/settings',{enabledAgents:[AGENT]},null,ADMIN)).status,200);
    const pairing=await request('/api/agent-task-pairing',{role:'agent',agent_id:AGENT},null,ADMIN);
    assert.equal(pairing.status,200);
    const registration=await request('/agent/register',{pairingCode:pairing.body.pairing_code,agentId:AGENT,projectRoot:project});
    assert.equal(registration.status,200);
    const observerPair=await request('/api/agent-task-pairing',{role:'observer',scopes:{agent_instance_id:registration.body.agent_instance_id}},null,ADMIN);
    const observer=await request('/agent/register',{pairingCode:observerPair.body.pairing_code,projectRoot:project});
    assert.equal(observer.status,200);
    const agentOld=await open('/sse',registration.body.token);
    const agentMcp=await open('/mcp',registration.body.token);
    const observerOld=await open('/sse',observer.body.token);
    const masterOld=await open('/sse',MASTER);
    for(const endpoint of [agentOld,agentMcp,observerOld,masterOld]){
      assert.notEqual(endpoint.token,registration.body.token);
      assert.notEqual(endpoint.token,observer.body.token);
      assert.notEqual(endpoint.token,MASTER);
      assert.equal(endpoint.path.includes(registration.body.token),false);
      assert.equal(endpoint.path.includes(observer.body.token),false);
      assert.equal(endpoint.path.includes(MASTER),false);
    }
    for(const [ep,role] of [[agentOld,'agent'],[agentMcp,'agent'],[observerOld,'observer'],[masterOld,'supervisor']]){
      const list=await getResult(ep,rpc('tools/list',10));
      assert.equal(list.result._meta.role,role,'endpoint capability must preserve the authenticated role');
      const names=list.result.tools.map(t=>t.name);
      if(role==='agent'){assert.ok(names.includes('agent_report_progress'));assert.ok(!names.includes('read_file'));}
      if(role==='observer'){assert.ok(names.includes('observer_event_feed'));assert.ok(!names.includes('read_file'));}
      if(role==='supervisor')assert.ok(names.includes('read_file'));
    }
    const refused=await getResult(agentOld,rpc('tools/call',11,{name:'read_file',arguments:{path:'fixture.txt'}}));
    assert.equal(refused.result.isError,true);
    // Correct original bearer remains compatible; another bearer may not
    // change the role of an existing stream or inject results into it.
    assert.equal((await getResult(agentMcp,rpc('tools/list',12),registration.body.token)).result._meta.role,'agent');
    const before=masterOld.stream.frames.length;
    const cross=await request(masterOld.path,rpc('tools/list',13),registration.body.token);
    assert.equal(cross.status,401);
    assert.equal(masterOld.stream.frames.length,before);
    const escalation=await request(agentOld.path,rpc('tools/list',14),MASTER);
    assert.equal(escalation.status,401);
    const wrongPath='/call?sessionId='+encodeURIComponent(agentOld.sessionId)+'&token='+encodeURIComponent(agentOld.token);
    assert.equal((await request(wrongPath,{name:'read_file',arguments:{path:'fixture.txt'}})).status,401);
    assert.equal((await request('/messages?sessionId=unknown',rpc('tools/list',15),MASTER)).status,401);
    const wrongEndpoint='/messages?sessionId='+encodeURIComponent(agentMcp.sessionId)+'&token='+encodeURIComponent(agentMcp.token);
    assert.equal((await request(wrongEndpoint,rpc('tools/list',151))).status,401);
    assert.equal((await harness.request(port,agentMcp.path)).status,401);
    const observerRevoked=await request('/api/agent-revoke',{agent_instance_id:observer.body.agent_instance_id},null,ADMIN);
    assert.equal(observerRevoked.status,200);
    assert.equal((await request(observerOld.path,rpc('tools/list',152))).status,401);
    const revoked=await request('/api/agent-revoke',{agent_instance_id:registration.body.agent_instance_id},null,ADMIN);
    assert.equal(revoked.status,200);
    assert.equal((await request(agentOld.path,rpc('tools/list',16))).status,401);
    assert.equal((await request(agentMcp.path,rpc('tools/list',17))).status,401);
  }finally{
    for(const s of streams)s.close();
    await harness.stopServer(child);
    agent.child.kill('SIGKILL');
    fs.rmSync(root,{recursive:true,force:true});
  }
});

test('SSE binding expires on workspace/session generation change and reauthentication failure',()=>{
  let project='/fixture',current={role:'agent',principal_id:'agent-fixture',agent_instance_id:'instance-fixture',
    agent_id:AGENT,project_root:project,session_id:'session-fixture',session_generation:1};
  const authority=createSseAuthority({workspace:()=>project,authenticate:()=>current});
  const open=()=>authority.open({principal:current,credential:'fixture-original-credential',endpoint:'/messages'});
  const resolve=b=>authority.authorize({id:b.id,credential:b.token,endpoint:'/messages',method:'POST'});
  const first=open();assert.equal(resolve(first).role,'agent');
  assert.equal(JSON.stringify(first).includes('fixture-original-credential'),false);
  current={...current,session_generation:2};assert.equal(resolve(first),null);
  const second=open();project='/other';assert.equal(resolve(second),null);
  project='/fixture';const third=open();current=null;assert.equal(resolve(third),null);
  current={role:'supervisor',principal_id:'oauth:fixture'};const fourth=open();
  assert.equal(resolve(fourth).role,'supervisor');current=null;assert.equal(resolve(fourth),null);
  assert.equal(authority.open({principal:{role:'browser_worker',principal_id:'worker'},credential:'fixture',endpoint:'/messages'}),null);
});
