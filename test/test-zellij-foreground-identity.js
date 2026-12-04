'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { resolveForeground, shellCommand } = require('../lib/zellij-foreground-identity');

function fixture() {
  const records = new Map();
  const names = new Map();
  const bindings = new Map();
  function add(pid, parent, exe, options = {}) {
    records.set(pid, {pid, parent, group:pid, session:pid, tty:0, foreground:-1, state:'S', start:pid*100, ...options});
    names.set(pid,exe);
  }
  function bind(pid,pane=7,session='master') { bindings.set(pid,[pane,session]); }
  add(10,1,'zellij'); add(20,1,'zellij');
  add(30,10,'dash',{tty:100,foreground:31}); add(31,30,'node',{tty:100,session:30,foreground:31});
  add(40,10,'dash',{tty:101,foreground:42}); add(41,40,'bash',{tty:101,session:40,foreground:42});
  add(42,41,'codex',{tty:101,session:40,foreground:42});
  add(43,41,'codex',{tty:101,session:40,foreground:42,state:'T'});
  add(44,42,'codex',{tty:101,session:40,group:42,foreground:42});
  add(50,20,'dash',{tty:102,foreground:51}); add(51,50,'codex',{tty:102,session:50,foreground:51});
  for(const pid of [40,41,42,43,44,50,51]) bind(pid);
  const input={read:pid=>records.get(pid),exe:pid=>names.get(pid),binding:(pid,pane,session)=>bindings.get(pid)?.[0]===pane&&bindings.get(pid)?.[1]===session,
    pids:[...records.keys()],self:31,sessionName:'master',localSession:'master',paneId:7};
  return {records,names,bindings,input,add,bind};
}
test('foreground child is scoped to the current server and exact pane, ignoring old server and stopped job',()=>{
  const f=fixture();
  assert.deepEqual(resolveForeground(f.input),{family:'codex',command:'codex',pid:42,start_time_ticks:4200,source:'proc-current-server-foreground'});
  assert.equal(resolveForeground({...f.input,sessionName:'other'}),null);
  assert.equal(resolveForeground({...f.input,self:999}),null);
  assert.equal(resolveForeground({...f.input,paneId:8}),null);
});
test('refuse no foreground agent, unrelated executable, detached group, mismatched terminal and missing binding',()=>{
  for(const patch of [
    f=>f.records.get(40).foreground=41,
    f=>f.names.set(42,'not-codex'),
    f=>f.records.get(42).parent=50,
    f=>f.records.get(42).tty=102,
    f=>f.records.get(42).state='T',
    f=>f.bindings.delete(42),
    f=>f.records.get(42).group=44,
    f=>f.records.get(42).session=50,
    f=>f.records.delete(41),
    f=>f.records.get(42).start=undefined
  ]){
    const f=fixture();patch(f);
    // readStat already validates numeric start time; fixture reader models it.
    const original=f.input.read; f.input.read=pid=>{const s=original(pid);return s&&Number.isSafeInteger(s.start)?s:null;};
    assert.equal(resolveForeground(f.input),null);
  }
});
test('ambiguous roots and process lifetime changes during discovery fail closed',()=>{
  const f=fixture();
  f.add(60,10,'dash',{tty:103,foreground:61}); f.bind(60);
  assert.equal(resolveForeground({...f.input,pids:[...f.records.keys()]}),null);
  const g=fixture();let reads=0;
  const original=g.input.read;
  g.input.read=pid=>{const s=original(pid);return pid===42&&++reads>1?{...s,start:s.start+1}:s;};
  assert.equal(resolveForeground(g.input),null);
});
test('shell metadata grammar does not match arbitrary command strings',()=>{
  assert.equal(shellCommand('bash'),true);
  assert.equal(shellCommand('/bin/dash'),true);
  assert.equal(shellCommand('bash -c codex'),false);
  assert.equal(shellCommand('codex'),false);
});
