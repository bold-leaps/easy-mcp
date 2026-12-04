'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const { canonicalReport } = require('../lib/issue-reporting');
const { projectIssueReportResult, REPORT_OUTPUT_SCHEMA } = require('../lib/issue-report-result');
const { conforms } = require('../lib/mcp');
const identity = {host:'github.example.test',owner:'fixture-owner',repository:'fixture-repo'};
const nativeType = {id:'IT_Fixture',name:'Feature'};
const canonical = canonicalReport({kind:'enhancement',component:'terminal',operation:'terminal.send_agent_message',problem_key:'fixture-improvement'});
const result = {operation_id:'report-'+'a'.repeat(24),state:'created',kind:'enhancement',
  verified_issue:{number:1,url:'https://github.example.test/fixture-owner/fixture-repo/issues/1'},
  native_issue_type:nativeType,canonical_labels:canonical.labels,verified_labels:canonical.labels,
  fingerprint:canonical.fingerprint,search_complete:{all_states:true,pagination_complete:true,repository_verified:true,legacy_search_complete:true},
  receipt_timestamp:'2026-12-04T20:00:00.000Z',receipts:[]};

test('only actual bounded canonical receipt fields are returned',()=>{
  const output=projectIssueReportResult({...result,private_field:'private-fixture'},{identity,canonical,nativeType});
  assert.equal(output.state,'created');assert.deepEqual(output.verified_issue,result.verified_issue);
  assert.deepEqual(output.native_issue_type,nativeType);assert.equal(conforms(output,REPORT_OUTPUT_SCHEMA),true);
  assert.doesNotMatch(JSON.stringify(output),/private-fixture|private_field/);
  assert.equal(output.retryable,false);
});
test('unverified type, foreign URL, labels, timestamp, fingerprint and incomplete search cannot become success',()=>{
  for(const changed of [{native_issue_type:{name:'Bug',id:'IT_Other'}},{verified_issue:{number:1,url:'https://foreign.example/owner/repo/issues/1'}},
    {verified_labels:[]},{canonical_labels:[]},{receipt_timestamp:null},{fingerprint:'b'.repeat(64)},
    {search_complete:{...result.search_complete,legacy_search_complete:false}},{state:'reopened'}]){
    const output=projectIssueReportResult({...result,...changed},{identity,canonical,nativeType});
    assert.equal(output.state,'needs_review');assert.equal(output.error_code,'UNVERIFIED_RECEIPT');
    assert.equal(output.verified_issue,null);assert.equal(output.native_issue_type,null);assert.equal(output.retryable,false);
  }
  assert.throws(()=>projectIssueReportResult({...result,operation_id:'invalid'}, {identity}),{code:'REPORT_RECEIPT_UNAVAILABLE'});
});
test('reopen success requires verified comment receipt, and mismatched status ID is refused',()=>{
  const reopened=projectIssueReportResult({...result,state:'reopened',receipts:[{kind:'comment',state:'verified',issue_number:1}]},{identity,canonical,nativeType});
  assert.equal(reopened.state,'reopened');assert.equal(reopened.comment_verified,true);
  assert.throws(()=>projectIssueReportResult(result,{identity,operationId:'report-'+'b'.repeat(24)}),{code:'REPORT_RECEIPT_UNAVAILABLE'});
});
