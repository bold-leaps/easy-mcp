'use strict';

const crypto = require('node:crypto');
const { safeEqual } = require('./security');

// One short-lived in-memory authority per open SSE stream. The derived
// endpoint token is not an independent bearer credential. Reauthenticate the
// originating credential and compare exact identity on every POST.
function createSseAuthority({ authenticate, authenticateAsync = authenticate, workspace }) {
  if(typeof authenticate !== 'function' || typeof workspace !== 'function')
    throw new TypeError('SSE authority requires current authentication and workspace');
  const bindings = new Map();
  const roles = new Set(['supervisor','agent','observer']);
  function identity(principal) {
    if(!principal || !roles.has(principal.role) || typeof principal.principal_id !== 'string' || !principal.principal_id)
      return null;
    if(principal.role === 'supervisor') return JSON.stringify([principal.role,principal.principal_id]);
    if(typeof principal.agent_instance_id !== 'string' || typeof principal.project_root !== 'string' ||
      typeof principal.session_id !== 'string' || !Number.isSafeInteger(principal.session_generation) ||
      principal.project_root !== workspace()) return null;
    return JSON.stringify([principal.role,principal.principal_id,principal.agent_instance_id,
      principal.agent_id,principal.project_root,principal.session_id,principal.session_generation]);
  }
  function open({ principal, credential, endpoint }) {
    const boundIdentity = identity(principal);
    if(!boundIdentity || typeof credential !== 'string' || !credential ||
      !['/messages','/mcp'].includes(endpoint)) return null;
    const id=crypto.randomBytes(16).toString('hex');
    const token=crypto.randomBytes(16).toString('hex');
    // Keep the original credential private inside this process, never
    // serialized or returned. Release it when the stream closes.
    bindings.set(id,{token,credential,endpoint,boundIdentity});
    return {id,token};
  }
  function authorize({id,credential,endpoint,method}) {
    if(method!=='POST' || typeof id!=='string' || !id || typeof credential!=='string' || !credential) return null;
    const binding=bindings.get(id);
    if(!binding || binding.endpoint!==endpoint ||
      !(safeEqual(credential,binding.token)||safeEqual(credential,binding.credential))) return null;
    let current=null;
    try{current=authenticate(binding.credential);}catch{}
    if(!current || identity(current)!==binding.boundIdentity) {
      bindings.delete(id);
      return null;
    }
    return current;
  }
  async function authorizeAsync({id,credential,endpoint,method}) {
    if(method!=='POST' || typeof id!=='string' || !id || typeof credential!=='string' || !credential) return null;
    const binding=bindings.get(id);
    if(!binding || binding.endpoint!==endpoint ||
      !(safeEqual(credential,binding.token)||safeEqual(credential,binding.credential))) return null;
    let current=null;
    try{current=await authenticateAsync(binding.credential);}catch{}
    // The stream could have closed or been revoked while awaiting a fresh
    // target. Never return authority for a no-longer-current binding.
    if(bindings.get(id)!==binding) return null;
    if(!current || identity(current)!==binding.boundIdentity) {
      bindings.delete(id);
      return null;
    }
    return current;
  }
  function close(id){bindings.delete(id);}
  return Object.freeze({open,authorize,authorizeAsync,close});
}
module.exports={createSseAuthority};
