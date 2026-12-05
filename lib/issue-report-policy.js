'use strict';

const crypto=require('node:crypto');
const KINDS=Object.freeze(['bug','enhancement','documentation','maintenance','task','question']);
const digest=value=>crypto.createHash('sha256').update(JSON.stringify(value),'utf8').digest('hex');
const own=(o,k)=>Object.prototype.hasOwnProperty.call(o,k);
const plain=o=>o&&typeof o==='object'&&!Array.isArray(o)&&[Object.prototype,null].includes(Object.getPrototypeOf(o));
const safeName=v=>typeof v==='string'&&/^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/.test(v)&&!v.includes('..');
const safeHost=v=>typeof v==='string'&&v.length<=253&&/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(v);
const safeNative=v=>typeof v==='string'&&/^[A-Za-z][A-Za-z0-9 _-]{0,79}$/.test(v);
const safeId=(v,prefix)=>typeof v==='string'&&v.length<=128&&v.startsWith(prefix)&&v.length>prefix.length&&/^[A-Za-z0-9_-]+$/.test(v);

class ReportingPolicyError extends Error {
  constructor(code,message){super(message);this.name='ReportingPolicyError';this.code=code;}
}
const refuse=(code,message)=>{throw new ReportingPolicyError(code,message);};
const disabled=(reason,identity=null,nativeTypeMapping={})=>Object.freeze({enabled:false,reason,identity,nativeTypeMapping,probeEnabled:false,ghPath:'gh'});

// Only human-owned local configuration can select the tracker. Absence or
// malformed configuration is not an implicit authorization. An approved
// identity/type mapping is still NOT proof of current GitHub capability.
function readReportingPolicy(config) {
  if(!plain(config))return disabled('reporting_disabled');
  const tracker=config.reportingTracker;
  const requested=config.reportingEnabled===true;
  if(!plain(tracker))return disabled(requested?'tracker_configuration_invalid':'reporting_disabled');
  const {host,owner,repository,repository_id}=tracker;
  if(!safeHost(host)||!safeName(owner)||!safeName(repository)||!safeId(repository_id,'R_'))
    return disabled(requested?'tracker_configuration_invalid':'reporting_disabled');
  const identity=Object.freeze({host,owner,repository,repository_id});
  // Read-only capability discovery is a separate explicit opt-in: enabling
  // reporting must never by itself start a tracker query, and the fixed gh
  // executable path is human-owned configuration that no wire request can set.
  if(own(tracker,'probe_enabled')&&typeof tracker.probe_enabled!=='boolean')
    return disabled(requested?'tracker_configuration_invalid':'reporting_disabled',identity);
  const probeEnabled=tracker.probe_enabled===true;
  if(own(tracker,'gh_path')&&(typeof tracker.gh_path!=='string'||
      !/^(gh|\/[A-Za-z0-9._/-]{1,4090})$/.test(tracker.gh_path)||tracker.gh_path.includes('..')))
    return disabled(requested?'tracker_gh_path_invalid':'reporting_disabled',identity);
  const ghPath=typeof tracker.gh_path==='string'?tracker.gh_path:'gh';
  if(!plain(tracker.native_type_mapping)||Object.keys(tracker.native_type_mapping).some(k=>!KINDS.includes(k)))
    return disabled(requested?'native_type_mapping_invalid':'reporting_disabled',identity);
  const nativeTypeMapping={};
  for(const kind of KINDS){
    if(!own(tracker.native_type_mapping,kind))continue;
    const value=tracker.native_type_mapping[kind];
    if(!plain(value)||!safeNative(value.name)||!safeId(value.id,'IT_')||
      Object.keys(value).some(k=>!['name','id'].includes(k)))
      return disabled(requested?'native_type_mapping_invalid':'reporting_disabled',identity);
    nativeTypeMapping[kind]=Object.freeze({name:value.name,id:value.id});
  }
  Object.freeze(nativeTypeMapping);
  if(!requested)return disabled('reporting_disabled',identity,nativeTypeMapping);
  if(tracker.disclosure_policy!=='sanitized_only')return disabled('disclosure_policy_invalid',identity,nativeTypeMapping);
  if(!Object.keys(nativeTypeMapping).length)return disabled('native_type_mapping_invalid',identity,nativeTypeMapping);
  const budget=config.reportingBudget??20;
  if(!Number.isSafeInteger(budget)||budget<1||budget>200)
    return disabled('reporting_budget_invalid',identity,nativeTypeMapping);
  const normalized={enabled:true,identity,nativeTypeMapping,disclosurePolicy:'sanitized_only',budget,probeEnabled,ghPath};
  return Object.freeze({...normalized,revision:digest(normalized),reason:null});
}

function reportingCapability(policy,proof,now=Date.now()) {
  if(!policy?.enabled)return {available:false,reason:policy?.reason||'reporting_disabled'};
  if(!proof||proof.service_ready!==true)return {available:false,reason:'reporting_service_unavailable'};
  if(!Number.isSafeInteger(proof.verified_at_ms)||proof.verified_at_ms>now||now-proof.verified_at_ms>30000)
    return {available:false,reason:'tracker_verification_stale'};
  if(proof.identity_verified!==true||proof.repository_id!==policy.identity.repository_id||
    proof.host!==policy.identity.host||proof.owner!==policy.identity.owner||
    proof.repository!==policy.identity.repository)
    return {available:false,reason:'tracker_identity_unverified'};
  if(proof.issues_enabled!==true)return {available:false,reason:'tracker_issues_disabled'};
  if(proof.write_verified!==true)return {available:false,reason:'tracker_write_unverified'};
  // A proof is only usable for the policy and fixed executable that produced it.
  // Discovery through one gh path can never authorize a writer running through
  // another, and a proof taken under a superseded policy revision is stale.
  if(proof.executable!==undefined){
    if(proof.executable!==(policy.ghPath??'gh'))
      return {available:false,reason:'tracker_executable_mismatch'};
    if(proof.policy_revision!==(policy.revision??null))
      return {available:false,reason:'tracker_proof_policy_stale'};
  }else if(policy.ghPath!==undefined&&policy.ghPath!=='gh')
    return {available:false,reason:'tracker_executable_unbound'};
  const kinds=KINDS.filter(kind=>{
    const approved=policy.nativeTypeMapping[kind];
    return approved&&Array.isArray(proof.native_types)&&proof.native_types.some(t=>t?.id===approved.id&&t?.name===approved.name);
  });
  if(!kinds.length)return {available:false,reason:'native_type_unavailable'};
  return {available:true,reason:null,kinds};
}

// All dependencies are server-owned. getPrincipal must reauthenticate the
// originating credential (and check live registered-agent continuity), not
// merely return the original principal snapshot. No caller-supplied scope,
// role, repository, authorization epoch or identity is accepted.
// The snapshot is pure over the supplied principal so the same exact gate runs
// for a synchronous and an asynchronous reauthentication path.
function authoritySnapshot({getPolicy,getState,getProof,kind,mode}) {
  return principal=>{
    if(principal&&typeof principal.then==='function')
      refuse('REPORTING_UNAVAILABLE','Asynchronous principal reauthorization is required');
    const policy=getPolicy(),state=getState();
    if(!policy?.identity)refuse('REPORTING_UNAVAILABLE','Approved tracker configuration is unavailable');
    if(!state||typeof state.installationId!=='string'||!state.installationId||
      typeof state.workspace!=='string'||!state.workspace||typeof state.workspaceActivation!=='string'||
      !state.workspaceActivation)
      refuse('REPORTING_UNAVAILABLE','Current workspace identity is unavailable');
    if(!principal||!['supervisor','agent'].includes(principal.role)||
      typeof principal.principal_id!=='string'||!principal.principal_id)
      refuse('REPORTING_UNAUTHORIZED','Authenticated supervisor or registered agent is required');
    if(principal.role==='agent'&&(
      state.agentTaskReportingEnabled!==true||principal.terminal_authority!==true||
      typeof principal.agent_instance_id!=='string'||!principal.agent_instance_id||
      typeof principal.session_id!=='string'||!principal.session_id||
      !Number.isSafeInteger(principal.session_generation)||
      principal.project_root!==state.workspace||
      !Array.isArray(state.enabledAgents)||!state.enabledAgents.includes(principal.agent_id)))
      refuse('REPORTING_UNAUTHORIZED','Current registered agent scope is unavailable');
    const tool=mode==='write'?'submit_issue_report':'issue_report_status';
    if(Array.isArray(state.disabledTools)&&state.disabledTools.includes(tool))
      refuse('REPORTING_DISABLED','Reporting command is disabled');
    if(mode==='write'){
      if(state.readOnly===true)refuse('REPORTING_READ_ONLY','Server is read-only');
      const capability=reportingCapability(policy,typeof getProof==='function'?getProof(policy):null);
      if(!capability.available)refuse('REPORTING_UNAVAILABLE','Verified reporting capability is unavailable: '+capability.reason);
      if(!capability.kinds.includes(kind))refuse('NATIVE_ISSUE_TYPE_UNAVAILABLE','Approved native issue type is unavailable');
    }
    const principalId=digest([state.installationId,principal.principal_id]);
    const scope=Object.freeze({
      principal_id:principalId,
      project_root_digest:digest([state.installationId,state.workspace]),
      tracker_host:policy.identity.host,
      repository_id:policy.identity.repository_id
    });
    const nativeType=mode==='write'?policy.nativeTypeMapping[kind]:null;
    const epoch=digest([scope,state.workspaceActivation,principal.role,principal.agent_instance_id??null,
      principal.session_id??null,principal.session_generation??null,
      mode==='write'?policy.revision:null,nativeType]);
    return {scope,epoch,identity:policy.identity,nativeType};
  };
}

function captureReportingAuthority({getPolicy,getState,getPrincipal,getProof,kind,mode='write'}) {
  if(!['write','status'].includes(mode))refuse('INVALID_REPORT_MODE','Invalid report authority mode');
  if([getPolicy,getState,getPrincipal].some(f=>typeof f!=='function'))
    refuse('REPORTING_UNAVAILABLE','Reporting authority is unavailable');
  const snapshot=authoritySnapshot({getPolicy,getState,getProof,kind,mode});
  const initial=snapshot(getPrincipal());
  const authorization=()=>{
    let current;
    try{current=snapshot(getPrincipal());}catch{refuse('AUTHORIZATION_REVOKED','Reporting authority changed or became unavailable');}
    if(current.epoch!==initial.epoch)
      refuse('AUTHORIZATION_REVOKED','Reporting authority changed');
    return {principal_id:initial.scope.principal_id,epoch:initial.epoch};
  };
  return Object.freeze({scope:initial.scope,identity:initial.identity,nativeType:initial.nativeType,authorization});
}

// Registered-agent authority cannot be re-established synchronously: pane
// lifetime and registration continuity need an asynchronous observation. The
// async capture reauthenticates the originating credential for the initial
// snapshot and through reauthorize(); a synchronous checkpoint only compares
// against the newest asynchronously verified epoch, so a cached principal is
// never treated as fresh authority.
async function captureReportingAuthorityAsync({getPolicy,getState,getPrincipal,getProof,kind,mode='write'}) {
  if(!['write','status'].includes(mode))refuse('INVALID_REPORT_MODE','Invalid report authority mode');
  if([getPolicy,getState,getPrincipal].some(f=>typeof f!=='function'))
    refuse('REPORTING_UNAVAILABLE','Reporting authority is unavailable');
  const snapshot=authoritySnapshot({getPolicy,getState,getProof,kind,mode});
  const take=async()=>snapshot(await getPrincipal());
  const initial=await take();
  let verifiedEpoch=initial.epoch;
  const authorization=()=>{
    if(verifiedEpoch!==initial.epoch)
      refuse('AUTHORIZATION_REVOKED','Reporting authority changed or became unavailable');
    return {principal_id:initial.scope.principal_id,epoch:initial.epoch};
  };
  const reauthorize=async()=>{
    let current;
    try{current=await take();}catch{verifiedEpoch=null;
      refuse('AUTHORIZATION_REVOKED','Reporting authority changed or became unavailable');}
    if(current.epoch!==initial.epoch){verifiedEpoch=null;
      refuse('AUTHORIZATION_REVOKED','Reporting authority changed');}
    return {principal_id:initial.scope.principal_id,epoch:initial.epoch};
  };
  return Object.freeze({scope:initial.scope,identity:initial.identity,nativeType:initial.nativeType,
    authorization,reauthorize});
}
module.exports={readReportingPolicy,reportingCapability,captureReportingAuthority,
  captureReportingAuthorityAsync,ReportingPolicyError};
