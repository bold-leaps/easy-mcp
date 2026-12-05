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
