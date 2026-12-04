'use strict';

// Wire-level Plan 15 request contract. This module cannot open a tracker,
// invoke gh, read a file, or activate reporting. The canonical taxonomy and
// evidence/decision engine must still independently validate the request.
const KINDS = Object.freeze(['bug','enhancement','documentation','maintenance','task','question']);
const RECURRENCES = Object.freeze(['new_observation','continuing','regression','clarification']);
const TEXT_LIMITS = Object.freeze({
  title: 120, summary: 2000, expected: 2000, observed: 2000,
  proposed_outcome: 2000, evidence: 4000, resolution_evidence: 2000, context: 2000,
  error_code: 80, version: 100, commit: 64, client: 100, os: 100, transport: 100
});
const IDENTIFIER = /^[a-z][a-z0-9_]{0,63}$/;
const OPERATION = /^[a-z][a-z0-9_]{0,63}\.[a-z][a-z0-9_]{0,63}$/;
const PROBLEM_KEY = /^ *[A-Za-z0-9]+(?:-+[A-Za-z0-9]+)* *$/;
const CORRELATION = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const MAX_REQUEST_BYTES = 16 * 1024;
const REQUIRED = ['kind','component','operation','problem_key','title','summary'];

const properties = {
  kind: { type:'string', enum:KINDS },
  component: { type:'string', pattern:IDENTIFIER.source },
  operation: { type:'string', pattern:OPERATION.source },
  problem_key: { type:'string', minLength:3,maxLength:80,pattern:PROBLEM_KEY.source },
  ...Object.fromEntries(Object.entries(TEXT_LIMITS).map(([field,maxLength])=>[field,{type:'string',minLength:field==='title'?12:1,maxLength}])),
  reproduction: { type:'array', maxItems:12, items:{type:'string',minLength:1,maxLength:400} },
  steps: { type:'array', maxItems:12, items:{type:'string',minLength:1,maxLength:400} },
  recurrence: {type:'string',enum:RECURRENCES,default:'new_observation'},
  issue_hint: {type:'integer',minimum:1,maximum:Number.MAX_SAFE_INTEGER},
  timing_ms: {type:'integer',minimum:0,maximum:86400000},
  correlation_key: {type:'string',pattern:CORRELATION.source,maxLength:128}
};
const REPORT_INPUT_SCHEMA = Object.freeze({type:'object',properties,required:REQUIRED,additionalProperties:false});
const STATUS_INPUT_SCHEMA = Object.freeze({type:'object',properties:{operation_id:{type:'string',pattern:'^report-[a-f0-9]{24}$'}},required:['operation_id'],additionalProperties:false});

class ReportRequestError extends Error {
  constructor(code,message) { super(message); this.name='ReportRequestError'; this.code=code; }
}
const fail = (code,message) => { throw new ReportRequestError(code,message); };
const plainObject = value => Boolean(value && typeof value==='object' &&
  !Array.isArray(value) && [Object.prototype,null].includes(Object.getPrototypeOf(value)));
const bytes = value => Buffer.byteLength(value,'utf8');
const has = (obj,key) => Object.prototype.hasOwnProperty.call(obj,key);

// Early refusal of obvious unsafe input; the shared evidence engine must
// validate/render all approved text again before a remote effect. No unsafe
// input, field value or arbitrary key is echoed in an error.
function safeText(value, limit, min=1) {
  if(typeof value!=='string') fail('INVALID_REPORT','A report text field has an invalid type');
  if(bytes(value)>limit || value.trim().length<min) fail('INVALID_REPORT','A report text field is outside its bounds');
  if(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/u.test(value) ||
     /(?:api[_-]?key|authorization|cookie|password|secret|token)\s*[:=]/i.test(value) ||
     /\b(?:gh[pousr]_|github_pat_|sk-[A-Za-z0-9])[A-Za-z0-9_\-]{12,}/i.test(value) ||
     /-----BEGIN [^-]+PRIVATE KEY-----/i.test(value) ||
     /(?:^|[\s(])(?:~\/|\/(?:home|root|tmp|private|Users|var)\/|[A-Za-z]:[\\/])/i.test(value) ||
     /https?:\/\/[^\s/@:]+:[^\s/@]+@|https?:\/\/[^\s?]+\?[^\s]*/i.test(value) ||
     /<!--|-->|<\/?[a-z][^>]*>|@[A-Za-z0-9][A-Za-z0-9_\/-]*/i.test(value))
    fail('UNSAFE_EVIDENCE','Report contains private or unsafe data; use sanitized evidence or private escalation');
  return value.trim();
}

// The canonical taxonomy owns the kind vocabulary. A caller may supply the
// taxonomy's kind set; when it does, the published schema enum must agree with
// it exactly, so vocabulary drift is reported as a service fault instead of
// silently rejecting a legitimate report or accepting an unregistered kind.
function canonicalKinds(kindsFor) {
  if (kindsFor === undefined) return null;
  const unavailable = () => fail('TAXONOMY_UNAVAILABLE', 'Canonical report taxonomy is unavailable');
  if (typeof kindsFor !== 'function') unavailable();
  let kinds;
  try { kinds = kindsFor(); } catch { unavailable(); }
  if (!Array.isArray(kinds) || kinds.length > 64 ||
      !kinds.every(kind => typeof kind === 'string' && /^[a-z][a-z0-9_]{0,63}$/.test(kind))) unavailable();
  const published = new Set(KINDS);
  if (published.size !== kinds.length || kinds.some(kind => !published.has(kind))) {
    fail('TAXONOMY_UNAVAILABLE', 'Published report kinds disagree with the canonical taxonomy');
  }
  return new Set(kinds);
}

function validateReportRequest(input, { operationForId, normalizeProblemKey, kindsFor } = {}) {
  if(!plainObject(input)) fail('INVALID_REPORT','Report must be a plain object');
  const keys=Object.keys(input);
  if(keys.length>Object.keys(properties).length ||
     keys.some(key=>!has(properties,key))) fail('INVALID_REPORT','Report contains an unsupported field');
  for(const field of REQUIRED) if(!has(input,field)) fail('INVALID_REPORT','Report is missing a required field');
  // Validate shape before serialization: reject nested arbitrary objects and
  // avoid accidentally invoking getters or unbounded caller-supplied toJSON.
  for(const field of keys) {
    const descriptor=Object.getOwnPropertyDescriptor(input,field);
    if(!descriptor || !has(descriptor,'value')) fail('INVALID_REPORT','Report contains an invalid field');
  }
  if(typeof input.component!=='string' || !IDENTIFIER.test(input.component) ||
     typeof input.operation!=='string' || !OPERATION.test(input.operation) ||
     typeof input.problem_key!=='string' || input.problem_key.length<3 || input.problem_key.length>80 ||
     !PROBLEM_KEY.test(input.problem_key))
    fail('INVALID_REPORT','Report taxonomy identifiers are invalid');
  if(typeof operationForId!=='function' || typeof normalizeProblemKey!=='function')
    fail('TAXONOMY_UNAVAILABLE','Canonical report taxonomy is unavailable');
  const kinds = canonicalKinds(kindsFor);
  if(typeof input.kind!=='string' || !KINDS.includes(input.kind) ||
     (kinds!==null && !kinds.has(input.kind)))
    fail('INVALID_REPORT','Report taxonomy identifiers are invalid');
  let operation,key;
  try { operation=operationForId(input.operation); key=normalizeProblemKey(input.problem_key); }
  catch { fail('INVALID_REPORT','Report taxonomy identifiers are not registered or invalid'); }
  if(!operation || operation.id!==input.operation || operation.component!==input.component ||
     typeof key!=='string' || !/^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(key) || key.length<3 || key.length>80)
    fail('INVALID_REPORT','Report component or operation does not match the canonical taxonomy');
  const out={kind:input.kind,component:input.component,operation:input.operation,problem_key:key};
  for(const [field,limit] of Object.entries(TEXT_LIMITS)) if(has(input,field))
    out[field]=safeText(input[field],limit,field==='title'?12:1);
  if(input.kind==='bug' && (!out.expected || !out.observed))
    fail('INVALID_REPORT','Bug reports require expected and observed behavior');
  if(input.kind==='enhancement' && (!out.observed || !out.proposed_outcome))
    fail('INVALID_REPORT','Enhancements require the current limitation and proposed outcome');
  let rawReproduction;
  for (const listField of ['reproduction', 'steps']) if(has(input,listField)) {
    if(!Array.isArray(input[listField]) || input[listField].length>12)
      fail('INVALID_REPORT','Reproduction must be a bounded text list');
    out[listField]=[];
    if (listField === 'reproduction') rawReproduction=[];
    for(let i=0;i<input[listField].length;i++){
      const d=Object.getOwnPropertyDescriptor(input[listField],String(i));
      if(!d || !has(d,'value')) fail('INVALID_REPORT','Reproduction contains an invalid item');
      out[listField].push(safeText(d.value,400));
      if (listField === 'reproduction') rawReproduction.push(d.value);
    }
  }
  out.recurrence=has(input,'recurrence')?input.recurrence:'new_observation';
  if(!RECURRENCES.includes(out.recurrence)) fail('INVALID_REPORT','Report recurrence is invalid');
  for(const [field,min,max] of [['timing_ms',0,86400000],
    ['issue_hint',1,Number.MAX_SAFE_INTEGER]]) {
    if(has(input,field)){
      if(!Number.isSafeInteger(input[field]) || input[field]<min || input[field]>max)
        fail('INVALID_REPORT','Report numeric field is outside its bounds');
      out[field]=input[field];
    }
  }
  if(has(input,'correlation_key')){
    if(typeof input.correlation_key!=='string' || !CORRELATION.test(input.correlation_key))
      fail('INVALID_REPORT','Correlation key is invalid');
    out.correlation_key=input.correlation_key;
  }
  // Serialize only the validated primitive fields. Count the raw accepted
  // input too, so trimming cannot hide excess whitespace or escaped bytes.
  const raw=Object.fromEntries(keys.map(k=>[k,k==='reproduction'?rawReproduction:input[k]]));
  if(bytes(JSON.stringify(raw))>MAX_REQUEST_BYTES || bytes(JSON.stringify(out))>MAX_REQUEST_BYTES)
    fail('REPORT_TOO_LARGE','Report exceeds 16 KiB');
  if(out.reproduction) Object.freeze(out.reproduction);
  return Object.freeze(out);
}

function validateStatusRequest(input) {
  if(!plainObject(input) || Object.keys(input).length!==1 || !has(input,'operation_id'))
    fail('INVALID_REPORT_STATUS','A single operation_id is required');
  const d=Object.getOwnPropertyDescriptor(input,'operation_id');
  if(!d || !has(d,'value') || typeof d.value!=='string' || !/^report-[a-f0-9]{24}$/.test(d.value))
    fail('INVALID_REPORT_STATUS','Operation ID is invalid');
  return d.value;
}

module.exports={REPORT_INPUT_SCHEMA,STATUS_INPUT_SCHEMA,ReportRequestError,validateReportRequest,validateStatusRequest};
