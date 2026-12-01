'use strict';

const crypto = require('crypto');
const { createFixtureHandover } = require('./context-recovery');

function id(value) { return crypto.createHash('sha256').update(String(value)).digest('hex').slice(0, 24); }
function sameBinding(actual, expected) { return Boolean(actual && expected && actual.session_id === expected.session_id && actual.agent_id === expected.agent_id && actual.pane_identity === expected.pane_identity); }
function sameTarget(actual, expected) { return Boolean(actual && expected && actual.agent_id === expected.agent_id && actual.pane_identity === expected.pane_identity); }
function handoverDigest(handover) { const { sha256, ...payload } = handover || {}; return crypto.createHash('sha256').update(JSON.stringify(payload)).digest('hex') === sha256; }

function createRecoveryActionController({ store, adapter, consent = () => false, clock = () => Date.now() } = {}) {
  if (!store || !adapter) throw new Error('recovery_action_dependencies_required');
  const recordFor = recoveryId => store.get(recoveryId) || (() => { throw new Error('recovery_not_found'); })();
  const capabilityFor = (recoveryId, kind) => {
    const record = recordFor(recoveryId);
    const capabilities = typeof adapter.capabilities === 'function' ? adapter.capabilities({ recoveryId, scope: record.scope }) : {};
    if (capabilities[kind] !== true) throw new Error(`${kind}_unavailable`);
    const binding = capabilities.session_binding || (typeof adapter.sessionBinding === 'function' ? adapter.sessionBinding({ recoveryId }) : null);
    if (!sameBinding(binding, record.session_binding || record.scope)) throw new Error('verified_session_binding_required');
    return { record, capabilities, binding };
  };
  const requireConsent = (kind, value) => { if (consent({ kind, recovery_id: value }) !== true) throw new Error('recovery_action_consent_required'); };
  const reserve = (recoveryId, kind, idempotencyKey, evidence, capability, target) => store.reserveAction(recoveryId, { action_id: `recovery-action-${id(`${recoveryId}\0${kind}\0${idempotencyKey}`)}`, kind, idempotency_key: idempotencyKey, evidence, capability, target });
  const finish = (recoveryId, reservation, result) => {
    const state = result?.state === 'succeeded' || result?.state === 'confirmed' || result?.state === 'acknowledged' ? 'acknowledged' : result?.state === 'failed' ? 'failed' : 'uncertain';
    return store.completeAction(recoveryId, reservation.action.action_id, { state, receipt: result?.receipt, evidence: result?.evidence || (state === 'uncertain' ? 'transport_outcome_unknown' : null) }, reservation.record.revision);
  };
  const validatedHandover = (record, handover) => Boolean(handover && handover.recovery_id === record.recovery_id && handover.session_id === record.scope.session_id && handover.source_binding && sameBinding(handover.source_binding, record.scope) && handoverDigest(handover));
  return {
    requestCompaction(recoveryId, { idempotencyKey } = {}) {
      requireConsent('compact', recoveryId);
      const { record, capabilities, binding } = capabilityFor(recoveryId, 'compaction');
      if (typeof adapter.compact !== 'function') throw new Error('compaction_unavailable');
      const reservation = reserve(recoveryId, 'compact', idempotencyKey || `compact-${record.revision}`, 'consent_and_capability_verified', capabilities, binding);
      if (reservation.idempotent) return { state: reservation.action.state === 'acknowledged' ? 'succeeded' : reservation.action.state, receipt: reservation.action.receipt, evidence: 'previous_action_receipt_reconciled' };
      let result;
      try { result = adapter.compact({ recoveryId, idempotencyKey, sessionBinding: binding }); } catch (error) { result = { state: 'uncertain', evidence: `transport_threw:${error.code || 'error'}` }; }
      finish(recoveryId, reservation, result);
      return result;
    },
    prepareHandover(recoveryId, { taskId, sessionId, summary, nextAction, sourceBinding } = {}) {
      requireConsent('handover', recoveryId);
      const record = recordFor(recoveryId);
      const binding = sourceBinding || { session_id: sessionId, agent_id: record.scope.agent_id, pane_identity: record.scope.pane_identity };
      if (sessionId !== record.scope.session_id || !sameBinding(binding, record.scope)) throw new Error('handover_session_binding_mismatch');
      const handover = createFixtureHandover({ recoveryId, taskId, sessionId, summary, nextAction, sourceBinding: binding, compactionActionId: record.action_receipts?.find(item => item.kind === 'compact' && item.state === 'acknowledged')?.action_id || null });
      store.saveHandover(recoveryId, handover);
      store.recordAction(recoveryId, { action_id: `recovery-action-${id(`${recoveryId}\0handover\0${handover.sha256}`)}`, kind: 'handover', state: 'acknowledged', idempotency_key: handover.sha256, receipt: handover.sha256, evidence: 'bounded_handover_saved' });
      return handover;
    },
    requestNewSession(recoveryId, { idempotencyKey } = {}) {
      requireConsent('new_session', recoveryId);
      const { record, capabilities, binding } = capabilityFor(recoveryId, 'new_session');
      if (typeof adapter.newSession !== 'function') throw new Error('new_session_unavailable');
      if (!validatedHandover(record, record.handover)) throw new Error('validated_handover_required');
      const compact = record.action_receipts?.find(item => item.kind === 'compact');
      if (!compact || compact.state !== 'acknowledged' || !compact.receipt) throw new Error('verified_compaction_required');
      if (record.stage !== 'handover_ready') throw new Error(`invalid_recovery_transition:${record.stage}->new_session_requested`);
      const requested = store.transition(recoveryId, 'new_session_requested', { note: 'verified_handover_and_compaction', expected_revision: record.revision });
      const reservation = reserve(recoveryId, 'new_session', idempotencyKey || `new-session-${requested.revision}`, 'handover_and_compaction_verified', capabilities, binding);
      if (reservation.idempotent) return { state: reservation.action.state === 'acknowledged' ? 'confirmed' : 'uncertain', receipt: reservation.action.receipt, evidence: 'previous_action_receipt_reconciled' };
      let result;
      try { result = adapter.newSession({ recoveryId, idempotencyKey, sessionBinding: binding, handover: record.handover }); } catch (error) { result = { state: 'uncertain', evidence: `transport_threw:${error.code || 'error'}` }; }
      finish(recoveryId, reservation, result);
      if (result?.state === 'confirmed' && (!result.session_binding || !sameTarget(result.session_binding, binding) || result.session_binding.session_id === binding.session_id)) throw new Error('new_session_binding_mismatch');
      if (result?.state === 'confirmed' && result.receipt) { store.updateSessionBinding(recoveryId, result.session_binding, reservation.record.revision + 1); store.transition(recoveryId, 'new_session_confirmed', { note: 'new_session_receipt_verified' }); }
      return result;
    },
    bootstrap(recoveryId, { handover, idempotencyKey } = {}) {
      requireConsent('bootstrap', recoveryId);
      const { record, capabilities, binding } = capabilityFor(recoveryId, 'bootstrap');
      if (typeof adapter.bootstrap !== 'function') throw new Error('bootstrap_unavailable');
      if (record.stage !== 'new_session_confirmed') throw new Error('new_session_binding_required');
      if (!validatedHandover(record, handover) || JSON.stringify(record.handover) !== JSON.stringify(handover)) throw new Error('persisted_handover_required');
      const current = record.stage === 'new_session_confirmed' ? store.transition(recoveryId, 'bootstrap_requested', { note: 'new_session_binding_verified', expected_revision: record.revision }) : recordFor(recoveryId);
      const reservation = reserve(recoveryId, 'bootstrap', idempotencyKey || `bootstrap-${idempotencyKey || current.revision}`, 'persisted_handover_and_new_session_verified', capabilities, binding);
      if (reservation.idempotent) return { state: reservation.action.state === 'acknowledged' ? 'acknowledged' : 'uncertain', receipt: reservation.action.receipt, evidence: 'previous_action_receipt_reconciled' };
      let result;
      try { result = adapter.bootstrap({ recoveryId, handover: record.handover, idempotencyKey, sessionBinding: binding }); } catch (error) { result = { state: 'uncertain', evidence: `transport_threw:${error.code || 'error'}` }; }
      finish(recoveryId, reservation, result);
      if (result?.state === 'acknowledged' && result.receipt) { store.transition(recoveryId, 'bootstrap_acknowledged', { note: 'bootstrap_receipt_verified' }); store.transition(recoveryId, 'recovered', { note: 'bootstrap_acknowledged' }); }
      return result;
    },
    observedAt() { return new Date(clock()).toISOString(); }
  };
}

module.exports = { createRecoveryActionController, sameBinding, handoverDigest };
