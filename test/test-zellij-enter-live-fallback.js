'use strict';
// The production controller performs the actual paste and Enter. Only the
// observation stream is fault-injected; the targeted dump-screen, pane
// inventory, journal, and terminal receiver are real, in a disposable session.
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const os=require('node:os');
const path=require('node:path');
const crypto=require('node:crypto');
const {execFileSync}=require('node:child_process');
const {EventEmitter}=require('node:events');
const {ZellijStreamObserver}=require('../lib/zellij-capabilities');
const root=fs.mkdtempSync(path.join(os.tmpdir(),'emcp-enter-real-'));
process.env.EASY_MCP_AGENT_STORAGE_DIR=path.join(root,'storage');
process.env.EASY_MCP_LEGACY_DELIVERY_FILE=path.join(root,'no-legacy.json');
const {createZellijController,paneCommand,stripAnsi}=require('../lib/zellij');
const store=require('../lib/delivery-store');
const runReal=process.env.EASY_MCP_RUN_ENTER_FALLBACK_ACCEPTANCE==='1';
test.after(()=>fs.rmSync(root,{recursive:true,force:true}));
function cli(env,args){return execFileSync('zellij',args,{env,encoding:'utf8',timeout:10000,maxBuffer:2*1024*1024,stdio:['ignore','pipe','pipe']});}
async function waitFor(fn,timeout=6000){
  const end=Date.now()+timeout;
  do{const result=await fn();if(result)return result;await new Promise(r=>setTimeout(r,100));}while(Date.now()<end);
  throw Error('Disposable receipt/pane did not become available');
}
for(const mode of ['normal','merged']){
  for(const fault of ['silent','real']){
    test('real Zellij '+mode+' composer with '+fault+' render stream',{skip:!runReal,timeout:45000},async()=>{
      const work=fs.mkdtempSync(path.join(root,'case-'));
      const instructions=path.join(work,'instructions');
      const socket=path.join(work,'sockets');
      const receipt=path.join(work,'receipt.json');
      fs.mkdirSync(socket,{mode:0o700});
      fs.mkdirSync(instructions,{mode:0o700});
      const session='emcp-enter-'+process.pid+'-'+crypto.randomBytes(4).toString('hex');
      const env={...process.env,ZELLIJ_SOCKET_DIR:socket};
      for(const key of ['ZELLIJ','ZELLIJ_SESSION_NAME','ZELLIJ_SESSION_ID','ZELLIJ_PANE_ID','ZELLIJ_TAB_ID','EASY_MCP_ZELLIJ_SESSION'])delete env[key];
      const scoped=['--session',session];
      const controllerEnv={...env,ZELLIJ:'1',ZELLIJ_SESSION_NAME:session,EASY_MCP_ZELLIJ_SESSION:session};
      const worker=path.resolve(__dirname,'../fixtures/plan14-codex-worker.js');
      let controller;
      try{
        cli(env,['attach','--create-background',session]);
        cli(env,[...scoped,'run','--floating','--width','100%','--height','100%','--close-on-exit','--cwd',work,'--',process.execPath,worker,receipt,mode,instructions]);
        const pane=await waitFor(()=>{
          const rows=JSON.parse(cli(env,[...scoped,'action','list-panes','--all','--command','--state','--tab','--json']));
          return rows.find(p=>!p.is_plugin&&!p.exited&&paneCommand(p).includes('plan14-codex-worker'));
        });
        const agentId='tab:'+pane.tab_id+'/pane:'+pane.id;
        const options={env:controllerEnv,tempRoot:instructions,workspaceGeneration:()=>session,asyncInventoryOnly:true};
        let baselineCount=0;
        if(fault==='silent'){
          options.observationObserverFactory=id=>{
            const stream=new EventEmitter();
            const underlying=new ZellijStreamObserver({paneId:id,session,env:controllerEnv,reconnect:false});
            // Actual initial snapshots retain measured physical rows. Drop
            // subsequent updates, emulating the missed render event without
            // replacing the real Zellij viewport with a mock dump.
            underlying.on('observation',event=>{
              if(event.value?.is_initial===true){baselineCount++;stream.emit('observation',event);}
            });
            underlying.on('close',event=>stream.emit('close',event));
            underlying.on('error',event=>stream.emit('error',event));
            stream.start=()=>underlying.start();
            stream.stop=()=>underlying.stop();
            return stream;
          };
        }
        controller=createZellijController(options);
        // Wait for the worker prompt, not merely the existence of the pane.
        const ready=await waitFor(()=>{
          const screen=cli(env,[...scoped,'action','dump-screen','--pane-id',String(pane.id)]);
          return screen.includes('Ask Codex to do anything');
        });
        assert.ok(ready);
        await waitFor(async()=>{const before=await controller.statusForAgent(agentId,[agentId],{fresh:true});return before.input_readiness==='ready'?before:null;});
        const text='Disposable fixture: record the instruction exactly once.';
        const result=await controller.sendMessage(agentId,[agentId],text,{project_root:work,correlation_key:session});
        assert.equal(result.delivery_state,'submitted');
        const record=await waitFor(()=>{
          try{const r=JSON.parse(fs.readFileSync(receipt,'utf8'));return r.entered===1?r:null;}catch{return null;}
        });
        assert.equal(record.pasted,1);
        assert.equal(record.enter_count,1);
        assert.equal(record.read,1);
        assert.equal(record.received[0].payload_digest,crypto.createHash('sha256').update(text).digest('hex'));
        const durable=store.getCurrent(result.request_id);
        assert.equal(durable.enter_attempted_proof,true);
        const proofs=durable.evidence.filter(e=>e.state==='composer_verified');
        assert.equal(proofs.length,1);
        assert.equal(durable.evidence.filter(e=>e.state==='enter_attempted').length,1);
        if(fault==='silent'){// One baseline, at most one lossy-dump recovery, and at most one final fresh proof.
          assert.ok(baselineCount>=1&&baselineCount<=3);assert.ok(['direct_capture','fresh_structured_snapshot'].includes(proofs[0].observation_source));}
        await controller.sendMessage(agentId,[agentId],text,{project_root:work,correlation_key:session});
        const final=JSON.parse(fs.readFileSync(receipt,'utf8'));
        assert.equal(final.pasted,1);assert.equal(final.enter_count,1);
        console.log('disposable acceptance: '+mode+'/'+fault+' proof='+proofs[0].observation_source+' paste=1 enter=1 read=1');
      }finally{
        controller?.close();
        try{cli(env,['kill-session',session]);}catch{}
        fs.rmSync(work,{recursive:true,force:true});
      }
    });
  }
}
