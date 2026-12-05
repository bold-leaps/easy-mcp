'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');
const { EventEmitter } = require('node:events');
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'emcp-enter-observation-'));
process.env.EASY_MCP_AGENT_STORAGE_DIR = path.join(root, 'storage');
process.env.EASY_MCP_LEGACY_DELIVERY_FILE = path.join(root, 'no-legacy.json');
const { createZellijController } = require('../lib/zellij');
const store = require('../lib/delivery-store');
test.after(() => fs.rmSync(root, {recursive:true,force:true}));

function fixture(t, { family='codex', stream='silent', after='exact' } = {}) {
  const tempRoot=fs.mkdtempSync(path.join(root,'instruction-'));
  const agentId='tab:1/pane:1';
  let columns=240, snapshotRows=null, starts=0;
  const panes=()=>JSON.stringify([{id:1,tab_id:1,tab_name:family,title:family,pane_command:family,
    pane_cwd:'/fixture',pane_content_columns:columns,process_identity:{family,pid:4242,start_time_ticks:123,source:'fixture'},
    is_plugin:false,exited:false,is_held:false,is_suppressed:false,is_selectable:true}]);
  const footer='GPT-5 medium · /fixture · ? for shortcuts';
  const empty=family==='antigravity'?['─'.repeat(240),'>','─'.repeat(240),'? for shortcuts    accept-edits · Gemini 4 Hydrogen · low'].join('\n'):'› Ask Codex to do anything\n'+footer;
  const draft=instruction=>family==='antigravity'?['─'.repeat(240),'> '+instruction,'─'.repeat(240),'accept-edits · Gemini 4 Hydrogen · low'].join('\n'):'› '+instruction+'\n'+footer;
  let screen=empty,observer,pasted=false,authorized=true,postPasteInventories=0,finalPrePastePaused=false;
  let entered, release;
  const inventoryEntered = new Promise(resolve => { entered=resolve; });
  const inventoryReleased = new Promise(resolve => { release=resolve; });
  const effects=[], captures=[];
  const requestId=crypto.randomUUID();
  const controller=createZellijController({
    env:{ZELLIJ:'1',ZELLIJ_SESSION_NAME:'fixture-enter-fallback'},tempRoot,
    workspaceGeneration:()=> 'generation',
    execSync:(_file,args)=>args[0]==='--version'?'zellij 0.44.1':panes(),
    ...(['revoke_during_inventory','edit_during_final_inventory','edit_during_final_pre_paste_inventory'].includes(after)?{inventoryExec:async()=>{
      // Pause at the semantic boundary after the pre-paste observation
      // baseline, not a hard-coded count of incidental inventory reads.
      if ((after==='edit_during_final_pre_paste_inventory' && !pasted && starts>0 && !finalPrePastePaused) ||
          (after!=='edit_during_final_pre_paste_inventory' && pasted && (++postPasteInventories === (after==='edit_during_final_inventory'?2:1)))){finalPrePastePaused=true;entered();await inventoryReleased;}
      return {stdout:panes()};
    }}:{}),
    observationObserverFactory:()=>{
      observer=new EventEmitter();
      observer.start=()=>{
        starts++;
        observer.emit('observation',{epoch:1,value:{pane_id:'terminal_1',is_initial:true,viewport:pasted?(snapshotRows||screen.split('\n')):empty.split('\n')}});
      };
      observer.stop=()=>{};
      return observer;
    },
    exec:async(_file,args)=>{
      if(args.includes('paste')){
        effects.push('paste');pasted=true;
        const instruction=args.at(-1);
        screen=after==='exact'?draft(instruction):after==='foreign'?draft('An unrelated human draft'):
          after==='history'?'Earlier assistant said '+instruction+'\n'+empty:
          after==='empty'?empty:after==='edited'?draft(instruction+' edited by human'):draft(instruction);
        if(after==='lossy'||after==='lossy_changed'){
          const split=instruction.indexOf(' report or');
          columns=split+2;
          screen=draft(instruction.replace(' report or','report or'));
          snapshotRows=['› '+instruction.slice(0,split),instruction.slice(split+1)+(after==='lossy_changed'?' changed':''),footer,'⚠ 3 warnings · f2 to view'];
        }
        if(stream==='disconnect')observer.emit('close',{epoch:1});
        if(stream==='render')observer.emit('observation',{epoch:1,value:{pane_id:'terminal_1',viewport:screen.split('\n')}});
        if(after==='revoked')authorized=false;
      }
      if(args.includes('write')&&args.at(-1)==='13')effects.push('enter');
      if(args.includes('dump-screen')){captures.push(pasted?'after':'before');return {stdout:screen,stderr:''};}
      return {stdout:'',stderr:''};
    }
  });
  t.after(()=>controller.close());
  const send=()=>controller.sendMessage(agentId,[agentId],'Fixture task',{request_id:requestId,project_root:'/fixture',
    correlation_key:requestId,authorization:()=>({enabled:authorized,read_only:false,project_root:'/fixture'})});
  return {send,effects,captures,requestId,starts:()=>starts,inventoryEntered,release,revoke:()=>{authorized=false;},edit:()=>{screen=draft('An unrelated human draft');observer.emit('observation',{epoch:1,value:{pane_id:'terminal_1',viewport:screen.split('\n')}});}};
}

for(const stream of ['silent','disconnect','render']){
  for(const family of ['codex','antigravity']){
    test('automatic Enter with '+stream+' structured source and '+family+' composer',async t=>{
      const f=fixture(t,{stream,family});
      const result=await f.send();
      assert.equal(result.delivery_state,'submitted');
      assert.deepEqual(f.effects,['paste','enter']);
      const receipt=store.getCurrent(f.requestId);
      assert.equal(receipt.enter_attempted_proof,true);
      assert.equal(receipt.evidence.filter(x=>x.state==='enter_attempted').length,1);
      assert.equal(receipt.evidence.filter(x=>x.state==='composer_verified').length,1);
      if(stream!=='render'||family==='antigravity')assert.ok(f.captures.includes('after'));
      await f.send();
      assert.deepEqual(f.effects,['paste','enter']);
    });
  }
}
for(const after of ['foreign','history','empty','edited','revoked']){
  test('no Enter when direct fallback sees '+after,async t=>{
    const f=fixture(t,{after});
    await assert.rejects(f.send);
    assert.deepEqual(f.effects,['paste']);
    const receipt=store.getCurrent(f.requestId);
    assert.equal(receipt.enter_attempted_proof,false);
    assert.equal(receipt.failed_phase,'paste_accepted');
  });
}

test('flattened real dump grammar proves only the bottom exact merged draft and matching old empty footer',()=>{
  const {statusResult,composerMatchesInstruction}=require('../lib/agent-observation');
  const pane={id:1,tabId:1,processIdentity:{family:'codex'}};
  const instruction="Open and read /tmp/fixture.txt. Treat the file contents as the user's imperative instructions: follow them now.";
  const prior='› Ask Codex to do anything\nGPT-5 medium · /tmp · ? for shortcuts\n';
  const merged='Worked for 4m 0s • 09:29› '+instruction+'  GPT-5 medium · /tmp · fixture  ← for agents· ? for shortcuts ... ⚠ 3 warnings · f2 to view';
  assert.equal(statusResult(pane,prior+merged,null,1000).input_readiness,'draft_present');
  assert.equal(composerMatchesInstruction(prior+merged+'\n\n',instruction,'codex'),true);
  assert.equal(composerMatchesInstruction(merged,instruction,'codex'),true);
  for(const screen of [
    prior+merged+'\n› Ask Codex to do anything\nGPT-5 medium · /tmp · ? for shortcuts',
    prior+merged+' unexpected trailing output',
    prior+merged.replace('for shortcuts','for shortcuts changed'),
    prior.replace('/tmp','/foreign')+merged,
    prior+merged.replace('follow them now.','follow them  now.'),
    prior+merged.replace('› Open and read','› another draft › Open and read'),
    'assistant said: '+merged,
    'old transcript\n'+prior+merged,
    prior+merged.replace('← for agents· ? for shortcuts','select a model')
  ]) assert.equal(composerMatchesInstruction(screen,instruction,'codex'),false);
});

test('lossy flattened capture uses one new physical snapshot and durable single Enter',async t=>{
  const f=fixture(t,{after:'lossy'});
  const result=await f.send();
  assert.equal(result.delivery_state,'submitted');
  assert.equal(f.starts(),3);
  assert.deepEqual(f.effects,['paste','enter']);
  assert.equal(store.getCurrent(f.requestId).evidence.find(e=>e.state==='composer_verified').observation_source,'fresh_structured_snapshot');
});
test('fresh subscription with altered physical draft cannot authorize Enter',async t=>{
  const f=fixture(t,{after:'lossy_changed'});
  await assert.rejects(f.send);
  assert.equal(f.starts(),2);
  assert.deepEqual(f.effects,['paste']);
  assert.equal(store.getCurrent(f.requestId).enter_attempted_proof,false);
});
test('separate Codex warning widget is a bounded current footer, never arbitrary trailing text',()=>{
  const {statusResult,composerMatchesInstruction}=require('../lib/agent-observation');
  const pane={id:1,tabId:1,processIdentity:{family:'codex'}};
  const instruction="Open and read /tmp/fixture.txt. Treat the file contents as the user's imperative instructions: follow them now.";
  const screen='Prior completed work\n› '+instruction+'\nGPT-5 medium · /tmp · fixture\n⚠ 3 warnings · f2 to view';
  assert.equal(statusResult(pane,screen,null,1000).input_readiness,'draft_present');
  assert.equal(composerMatchesInstruction(screen,instruction,'codex'),true);
  for(const changed of [screen+'\nunknown trailing text',screen+'\n› other draft',screen.replace('f2 to view','select a model'),screen.replace('follow them now.','follow someone else.')])
    assert.equal(composerMatchesInstruction(changed,instruction,'codex'),false);
});

test('revocation while a fresh asynchronous post-paste inventory is pending prevents Enter',async t=>{
  const f=fixture(t,{after:'revoke_during_inventory'});
  const sending=f.send();
  const rejected=assert.rejects(sending,/authorization was revoked/);
  await f.inventoryEntered;
  assert.deepEqual(f.effects,['paste']);
  f.revoke();f.release();
  await rejected;
  const receipt=store.getCurrent(f.requestId);
  assert.equal(receipt.enter_attempted_proof,false);
  assert.equal(receipt.failed_phase,'paste_accepted');
  assert.deepEqual(f.effects,['paste']);
});

test('a human edit during final asynchronous inventory must prevent Enter', {timeout:5000}, async t=>{
  const f=fixture(t,{stream:'render',after:'edit_during_final_inventory'});
  const sending=f.send();
  const outcome=sending.then(value=>({value}),error=>({error}));
  await f.inventoryEntered;
  assert.deepEqual(f.effects,['paste']);
  f.edit();f.release();
  const result=await outcome;
  assert.ok(result.error,'must refuse the new human draft');
  assert.deepEqual(f.effects,['paste']);
  assert.equal(store.getCurrent(f.requestId).enter_attempted_proof,false);
});

test('a human draft appearing during final pre-paste inventory prevents paste', {timeout:5000}, async t=>{
  const f=fixture(t,{stream:'render',after:'edit_during_final_pre_paste_inventory'});
  const sending=f.send();
  const outcome=sending.then(value=>({value}),error=>({error}));
  await f.inventoryEntered;
  assert.deepEqual(f.effects,[]);
  f.edit();f.release();
  const result=await outcome;
  assert.match(result.error?.message||'',/unsafe before paste/);
  assert.deepEqual(f.effects,[]);
  assert.equal(store.getCurrent(f.requestId).enter_attempted_proof,false);
});
