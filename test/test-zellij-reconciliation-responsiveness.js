'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const h = require('./disposable-agent-harness');
test('real HTTP server remains responsive during stalled periodic inventory', { timeout: 25000 }, async () => {
  const root = h.tempRoot('emcp-stalled-inventory-');
  const home = path.join(root, 'home'), project = path.join(root, 'project');
  fs.mkdirSync(home); fs.mkdirSync(project);
  const shim = path.join(root, 'zellij'), mode = path.join(root, 'stall'), marker = path.join(root, 'entered');
  fs.writeFileSync(shim, '#!/usr/bin/env node\n' +
    'const fs=require("node:fs"); if(process.argv.includes("--version")){console.log("zellij 0.44.1");process.exit(0)};' +
    'if(fs.existsSync('+JSON.stringify(mode)+')){fs.writeFileSync('+JSON.stringify(marker)+',String(process.pid));process.on("SIGTERM",()=>{});setTimeout(()=>process.exit(0),4500)}else{console.log("[]")}\n', {mode:0o700});
  const port = await h.freePort();
  let child;
  try {
    child = await h.startServer(h.serverEnvironment({home,port,project,session:'fixture-stalled',zellijBin:shim,admin:'fixture-admin',extra:{EASY_MCP_SUPERVISOR_RUNTIME:'0'}}));
    const settings = await h.request(port, '/api/settings', {method:'POST',admin:'fixture-admin',body:{rememberEnabledAgents:true}});
    assert.equal(settings.status,200);
    fs.writeFileSync(mode,'1');
    await h.waitForAsync(()=>fs.existsSync(marker),10000,'periodic inventory entered');
    const start=Date.now();
    const response=await new Promise((resolve,reject)=>{
      const req=http.request({hostname:'127.0.0.1',port,path:'/mcp',method:'POST',headers:{Authorization:'Bearer fixture-supervisor-token','Content-Type':'application/json'},timeout:1000},res=>{
        let body='';res.on('data',c=>body+=c);res.on('end',()=>resolve({status:res.statusCode,body:JSON.parse(body)}));
      });
      req.on('timeout',()=>req.destroy(new Error('HTTP blocked by inventory')));req.on('error',reject);
      req.end(JSON.stringify({jsonrpc:'2.0',id:1,method:'initialize',params:{}}));
    });
    assert.equal(response.status,200);assert.equal(response.body.result.serverInfo.name,'Easy MCP');assert.ok(Date.now()-start<1000);
    const stalledPid = Number(fs.readFileSync(marker, 'utf8'));
    assert.ok(stalledPid > 1);
    fs.unlinkSync(mode);
    await h.waitForAsync(() => !fs.existsSync('/proc/' + stalledPid), 4000, 'hard-deadline child reaped');
  } finally { if(child) await h.stopServer(child); fs.rmSync(root,{recursive:true,force:true}); }
});

test('foreground send, list, status and enabling cannot block HTTP or use an incomplete inventory', {timeout: 30000}, async () => {
  const root=h.tempRoot('emcp-stalled-foreground-');
  const home=path.join(root,'home'), project=path.join(root,'project');
  fs.mkdirSync(home);fs.mkdirSync(project);
  const shim=path.join(root,'zellij'),mode=path.join(root,'stall'),marker=path.join(root,'entered'),effects=path.join(root,'effects');
  const pane={id:1,tab_id:1,tab_name:'fixture',title:'codex',pane_command:'codex',pane_cwd:project,
    process_identity:{family:'codex',pid:4242,start_time_ticks:123,source:'fixture'},is_plugin:false,exited:false,is_held:false,is_selectable:true};
  fs.writeFileSync(shim,'#!/usr/bin/env node\n'+
    'const fs=require("node:fs"),a=process.argv;'+
    'if(a.includes("--version")){console.log("zellij 0.40.0");process.exit(0)}'+
    'if(a.includes("paste")||a.includes("write")){fs.appendFileSync('+JSON.stringify(effects)+',"effect\\n");process.exit(0)}'+
    'if(a.includes("dump-screen")){console.log("› Ask Codex to do anything\\nGPT-5 medium · /fixture · ? for shortcuts");process.exit(0)}'+
    'if(fs.existsSync('+JSON.stringify(mode)+')){fs.appendFileSync('+JSON.stringify(marker)+',String(process.pid)+"\\n");process.on("SIGTERM",()=>{});setTimeout(()=>process.exit(0),4500)}else{console.log('+JSON.stringify(JSON.stringify([pane]))+')}\n',{mode:0o700});
  const port=await h.freePort();let child;
  const settings=body=>h.request(port,'/api/settings',{method:'POST',admin:'fixture-admin',body});
  const rpc=(method,params={})=>h.request(port,'/mcp',{method:'POST',token:'fixture-supervisor-token',body:{jsonrpc:'2.0',id:1,method,params}});
  const call=(name,args={})=>rpc('tools/call',{name,arguments:args});
  const ping=async()=>{
    let timer;try{
      const answer=await Promise.race([rpc('initialize'),new Promise((_,reject)=>{timer=setTimeout(()=>reject(new Error('HTTP blocked by foreground inventory')),1000)})]);
      assert.equal(answer.status,200);assert.equal(answer.body.result.serverInfo.name,'Easy MCP');
    }finally{clearTimeout(timer);}
  };
  try{
    child=await h.startServer(h.serverEnvironment({home,port,project,session:'fixture-foreground',zellijBin:shim,admin:'fixture-admin'}));
    assert.equal((await settings({enabledAgents:['tab:1/pane:1'],rememberEnabledAgents:true})).status,200);
    fs.writeFileSync(mode,'1');
    const operations=[
      call('send_agent_message',{agent_id:'tab:1/pane:1',text:'fixture only'}),
      call('list_agents'),call('agent_status',{agent_id:'tab:1/pane:1'}),
      settings({enabledAgents:['tab:1/pane:1']})
    ];
    await h.waitForAsync(()=>fs.existsSync(marker)&&fs.readFileSync(marker,'utf8').trim().split('\n').length>=4,4000,'four foreground inventory calls');
    await ping();
    // A revocation does not wait behind stalled terminal work.
    const revoked=await settings({enabledAgents:[]});
    assert.equal(revoked.status,200);assert.deepEqual(revoked.body.enabledAgents,[]);
    await ping();
    const [sent,listed,status,enabled]=await Promise.all(operations);
    assert.equal(sent.body.result.isError,true);
    assert.equal(listed.body.result.isError,true);
    assert.equal(status.body.result.isError,true);
    assert.match(status.body.result.content[0].text,/authorization changed/i);
    assert.ok([409,503].includes(enabled.status));
    assert.equal(fs.existsSync(effects),false);
    fs.unlinkSync(mode);
    const pids=fs.readFileSync(marker,'utf8').trim().split('\n').map(Number);
    await h.waitForAsync(()=>pids.every(pid=>!fs.existsSync('/proc/'+pid)),4000,'all timed-out children reaped');
    await ping();
    const current=await h.request(port,'/api/settings',{admin:'fixture-admin'});
    assert.deepEqual(current.body.enabledAgents,[]);
  }finally{if(child)await h.stopServer(child);fs.rmSync(root,{recursive:true,force:true});}
});
