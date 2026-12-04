'use strict';
const test=require('node:test');
const assert=require('node:assert/strict');
const fs=require('node:fs');
const { REPORT_INPUT_SCHEMA,STATUS_INPUT_SCHEMA,validateReportRequest,validateStatusRequest }=require('../lib/issue-report-request');
const taxonomy={
  operationForId(id){if(id!=='terminal.send_agent_message')throw Error('unknown');return {id,component:'terminal'};},
  normalizeProblemKey(key){return key.trim().toLowerCase().replace(/-+/g,'-');}
};
const valid={kind:'bug',component:'terminal',operation:'terminal.send_agent_message',problem_key:'Composer--Wrap',
  title:'Composer proof refused',summary:'A disposable wrapped composer remained unverified.',
  expected:'Verify exact current draft.',observed:'Safe refusal before Enter.'};
const check=(patch={},tax=taxonomy)=>validateReportRequest({...valid,...patch},tax);

test('canonical wire request preserves exact taxonomy and bounded optional fields',()=>{
  const r=check({correlation_key:'test:one-2',reproduction:['Use a disposable pane.'],
    context:'A bounded context.',steps:['Observe.', 'Reproduce.'],timing_ms:123});
  assert.equal(r.problem_key,'composer-wrap');
  assert.equal(check({problem_key:' Composer--Wrap '}).problem_key,'composer-wrap');
  assert.ok(Object.isFrozen(r.reproduction));
  assert.deepEqual(r.steps, ['Observe.', 'Reproduce.']);
  assert.equal(r.context, 'A bounded context.');
  assert.equal(r.recurrence,'new_observation');
  assert.equal(r.correlation_key,'test:one-2');
  assert.equal(r.timing_ms,123);
  assert.ok(Object.isFrozen(r));
  assert.equal(REPORT_INPUT_SCHEMA.additionalProperties,false);
  assert.ok(!('repo' in REPORT_INPUT_SCHEMA.properties));
  assert.equal(STATUS_INPUT_SCHEMA.additionalProperties,false);
});
test('rejects unknown fields, wrong taxonomy, Unicode identifier spoof, and absent registry',()=>{
  for(const patch of [{repo:'unapproved/other'},{native_type:'Bug'},{fingerprint:'fake'},{actor:'x'},
    {component:'git'},{operation:'terminal.unknown'},{problem_key:'Key'},{problem_key:'a--'},{kind:'security'}])
    assert.throws(()=>check(patch),{code:'INVALID_REPORT'});
  assert.throws(()=>check({},{}),{code:'TAXONOMY_UNAVAILABLE'});
  assert.throws(()=>validateReportRequest(JSON.parse('{"__proto__":{},"kind":"bug"}'),taxonomy),{code:'INVALID_REPORT'});
  const getter={...valid};Object.defineProperty(getter,'title',{enumerable:true,get(){throw Error('getter invoked');}});
  assert.throws(()=>validateReportRequest(getter,taxonomy),{code:'INVALID_REPORT'});
});
test('requires evidence of bug and enhancement; rejects incorrect lengths, numbers and list shape',()=>{
  assert.throws(()=>check({observed:''}),{code:'INVALID_REPORT'});
  assert.throws(()=>check({kind:'enhancement'}),{code:'INVALID_REPORT'});
  assert.equal(check({kind:'enhancement',proposed_outcome:'Add safe resume.'}).kind,'enhancement');
  for(const patch of [{title:'short'},{summary:'x'.repeat(2001)},{summary:'é'.repeat(1001)},
    {timing_ms:1.2},{timing_ms:-1},{reproduction:Array(13).fill('step')},{reproduction:new Array(1)},
    {correlation_key:'bad key'},{recurrence:'force_reopen'}]) assert.throws(()=>check(patch),{code:'INVALID_REPORT'});
  assert.throws(()=>check({summary:'a'.repeat(2000),expected:'b'.repeat(2000),observed:'c'.repeat(2000),
    proposed_outcome:'d'.repeat(2000),resolution_evidence:'e'.repeat(2000),evidence:'f'.repeat(4000),
    reproduction:Array(12).fill('g'.repeat(400))}),{code:'REPORT_TOO_LARGE'});
});
test('unsafe text fails closed without echoing evidence or private identifiers',()=>{
  for(const value of ['token=example-secret','ghp_abcdefghijklmnopqrstuvwxyz12345','/root/private/project',
    'https://example.test/a?token=x','<!-- forged marker -->','<script>unsafe</script>','@everyone',
    'unsafe\u202e text','line\nraw log','-----BEGIN OPENSSH PRIVATE KEY-----']){
    assert.throws(()=>check({summary:value}),error=>error.code==='UNSAFE_EVIDENCE'&&!error.message.includes(value));
  }
});
test('receipt status accepts exactly one opaque canonical operation ID',()=>{
  const id='report-'+'a'.repeat(24);
  assert.equal(validateStatusRequest({operation_id:id}),id);
  for(const input of [{operation_id:id,principal_id:'foreign'},{operation_id:'../private'},{operation_id:42},{}])
    assert.throws(()=>validateStatusRequest(input),{code:'INVALID_REPORT_STATUS'});
});

// Review controls (P15-D2a review).

// The strict boundary must not carry a field with no canonical consumer: an
// otherwise unconsumed caller-supplied tracker number is steerance surface.
test('the accepted contract carries no field without a canonical consumer',()=>{
  assert.ok(!('issue_hint' in REPORT_INPUT_SCHEMA.properties));
  assert.throws(()=>check({issue_hint:987654}),{code:'INVALID_REPORT'});
  assert.throws(()=>check({tracker:'github'}),{code:'INVALID_REPORT'});
  assert.throws(()=>check({labels:['bug']}),{code:'INVALID_REPORT'});
});

test('kind vocabulary is the canonical taxonomy, and drift is a service fault',()=>{
  const kinds=()=>['bug','enhancement','documentation','maintenance','task','question'];
  const tax={...taxonomy,kindsFor:kinds};
  assert.equal(check({kind:'question'},tax).kind,'question');
  assert.throws(()=>check({kind:'security'},tax),{code:'INVALID_REPORT'});
  const drifted=()=>[...kinds(),'security'];
  assert.throws(()=>check({kind:'bug'},{...taxonomy,kindsFor:drifted}),{code:'TAXONOMY_UNAVAILABLE'});
  const shrunken=()=>kinds().slice(0,5);
  assert.throws(()=>check({kind:'question'},{...taxonomy,kindsFor:shrunken}),{code:'TAXONOMY_UNAVAILABLE'});
  for(const bad of [null,42,'bug',()=>null,()=>['Bug'],()=>['x'.repeat(64)]])
    assert.throws(()=>check({},{...taxonomy,kindsFor:bad}),{code:'TAXONOMY_UNAVAILABLE'});
  assert.throws(()=>check({kind:'security'}),{code:'INVALID_REPORT'},'absent provider keeps the published bound');
});
test('evidence requirements follow the kind and never invent a reportable bug',()=>{
  const bare={kind:'documentation',component:'terminal',operation:'terminal.send_agent_message',
    problem_key:'docs-evidence-gap',title:'documentation evidence gap',summary:'A bounded summary.'};
  for(const kind of ['documentation','maintenance','task','question'])
    assert.equal(validateReportRequest({...bare,kind},taxonomy).kind,kind);
  assert.throws(()=>validateReportRequest({...bare,kind:'bug'},taxonomy),{code:'INVALID_REPORT'});
  assert.throws(()=>validateReportRequest({...bare,kind:'enhancement'},taxonomy),{code:'INVALID_REPORT'});
  // An explicit null is a present, unusable field, not an absent one.
  assert.throws(()=>check({kind:'bug',observed:null}),{code:'INVALID_REPORT'});
});

// The boundary must refuse at least every privacy class the canonical evidence
// engine refuses, and must never echo the refused value back.
test('privacy classes fail closed without echoing, and the agreed class list is pinned',()=>{
  for(const value of ['path /root/private/project','path ~/notes','C:\\Users\\x\\notes','token: abcdefghijklm',
    'password=abcdefghijklm','ghp_abcdefghijklmnopqrstuvwxyz12','github_pat_abcdefghijklmnopqrstuvwxyz',
    'https://user:pw@example.test/x','https://example.test/x?query=1','@someone','<img src=x>','a\u202eb',
    'line1\nline2','-----BEGIN RSA PRIVATE KEY-----'])
    assert.throws(()=>check({summary:value}),error=>error.code==='UNSAFE_EVIDENCE'&&!error.message.includes(value));
  // Same non-personal path classes the canonical engine also allows; tightening
  // belongs to the shared evidence sanitizer, not to a second opinion here.
  for(const value of ['path /srv/app/config','path /etc/hosts','path /usr/local/bin/tool'])
    assert.equal(check({summary:value}).summary,value);
});

test('receipt identifiers match the canonical mint exactly',()=>{
  const mint=id=>validateStatusRequest({operation_id:id});
  assert.equal(mint('report-'+'0'.repeat(24)),'report-'+'0'.repeat(24));
  for(const id of ['report-'+'A'.repeat(24),'report-'+'f'.repeat(23),'report-'+'f'.repeat(25),
    'report-','reserve-'+'f'.repeat(24),'report-12345678-1234-1234-1234-123456789012',
    'REPORT-'+'f'.repeat(24),'report-'+'-'.repeat(24)])
    assert.throws(()=>mint(id),{code:'INVALID_REPORT_STATUS'},id);
});

test('the request boundary module performs no import-time or inline side effects',()=>{
  const source=fs.readFileSync(require.resolve('../lib/issue-report-request'),'utf8');
  assert.ok(!/\brequire\s*\(/.test(source),'no module import at all');
  assert.ok(!/\bimport\s*[(/]|\bprocess\b|\bglobalThis\b|\beval\b|Function\s*\(/.test(source),'no ambient capability use');
});
