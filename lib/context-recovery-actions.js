'use strict';

const crypto = require('crypto');
const { createFixtureHandover } = require('./context-recovery');
const { reportingGuidance } = require('./issue-report-guidance');

function id(value) { return crypto.createHash('sha256').update(String(value)).digest('hex').slice(0, 24); }
function identity(value) { return typeof value === 'string' && value.length > 0 && value.length <= 240 && !/[\0\r\n]/.test(value); }
function sameBinding(actual, expected) { return Boolean(actual && expected && identity(actual.session_id) && identity(actual.agent_id) && identity(actual.pane_identity) && identity(expected.session_id) && identity(expected.agent_id) && identity(expected.pane_identity) && actual.session_id === expected.session_id && actual.agent_id === expected.agent_id && actual.pane_identity === expected.pane_identity && ((actual.workspace == null && expected.workspace == null) || (identity(actual.workspace) && identity(expected.workspace) && actual.workspace === expected.workspace))); }
function sameTarget(actual, expected) { return Boolean(actual && expected && identity(actual.session_id) && identity(actual.agent_id) && identity(actual.pane_identity) && identity(expected.session_id) && identity(expected.agent_id) && identity(expected.pane_identity) && actual.agent_id === expected.agent_id && actual.pane_identity === expected.pane_identity && ((actual.workspace == null && expected.workspace == null) || (identity(actual.workspace) && identity(expected.workspace) && actual.workspace === expected.workspace))); }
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
  const reserve = (recoveryId, kind, idempotencyKey, evidence, capability, target, transitionStage = null, expectedRevision = null) => store.reserveAction(recoveryId, { action_id: `recovery-action-${id(`${recoveryId}\0${kind}\0${idempotencyKey}`)}`, kind, idempotency_key: idempotencyKey, evidence, capability, target, transition_stage: transitionStage, expected_revision: expectedRevision });
  const finish = (recoveryId, reservation, result) => {
    const state = result?.state === 'succeeded' || result?.state === 'confirmed' || result?.state === 'acknowledged' ? 'acknowledged' : result?.state === 'failed' ? 'failed' : 'uncertain';
    return store.completeAction(recoveryId, reservation.action.action_id, { state, receipt: result?.receipt, evidence: result?.evidence || (state === 'uncertain' ? 'transport_outcome_unknown' : null) }, reservation.record.revision);
  };
  const validatedHandover = (record, handover) => Boolean(handover && handover.recovery_id === record.recovery_id && handover.session_id === record.scope.session_id && (!record.task_id || handover.task_id === record.task_id) && handover.source_binding && sameBinding(handover.source_binding, { ...record.scope, workspace: record.scope.workspace }) && handoverDigest(handover));
  return {
    requestCompaction(recoveryId, { idempotencyKey } = {}) {
      requireConsent('compact', recoveryId);
      const { record, capabilities, binding } = capabilityFor(recoveryId, 'compaction');
      if (typeof adapter.compact !== 'function') throw new Error('compaction_unavailable');
      const key = idempotencyKey || `compact-${record.revision}`;
      const reservation = reserve(recoveryId, 'compact', key, 'consent_and_capability_verified', capabilities, binding);
      if (reservation.idempotent) return { state: reservation.action.state === 'acknowledged' ? 'succeeded' : reservation.action.state, receipt: reservation.action.receipt, evidence: 'previous_action_receipt_reconciled' };
      let result;
      try { result = adapter.compact({ recoveryId, idempotencyKey: key, sessionBinding: binding }); } catch (error) { result = { state: 'uncertain', evidence: `transport_threw:${error.code || 'error'}` }; }
      finish(recoveryId, reservation, result);
      return result;
    },
    prepareHandover(recoveryId, { taskId, sessionId, summary, nextAction, sourceBinding } = {}) {
      requireConsent('handover', recoveryId);
      const record = recordFor(recoveryId);
      const binding = sourceBinding || { session_id: sessionId, agent_id: record.scope.agent_id, pane_identity: record.scope.pane_identity, workspace: record.scope.workspace };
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
      const key = idempotencyKey || `new-session-${record.revision}`;
      const reservation = reserve(recoveryId, 'new_session', key, 'handover_and_compaction_verified', capabilities, binding, 'new_session_requested', record.revision);
      if (reservation.idempotent) return { state: reservation.action.state === 'acknowledged' ? 'confirmed' : 'uncertain', receipt: reservation.action.receipt, evidence: 'previous_action_receipt_reconciled' };
      let result;
      try { result = adapter.newSession({ recoveryId, idempotencyKey: key, sessionBinding: binding, handover: record.handover }); } catch (error) { result = { state: 'uncertain', evidence: `transport_threw:${error.code || 'error'}` }; }
      if (result?.state === 'confirmed') {
        const valid = Boolean(result.receipt && result.session_binding && sameTarget(result.session_binding, binding) && result.session_binding.session_id !== binding.session_id);
        if (!valid) {
          finish(recoveryId, reservation, { state: 'failed', evidence: 'new_session_binding_mismatch' });
          throw new Error('new_session_binding_mismatch');
        }
        finish(recoveryId, reservation, result);
        store.updateSessionBinding(recoveryId, result.session_binding, reservation.record.revision + 1);
        store.transition(recoveryId, 'new_session_confirmed', { note: 'new_session_receipt_verified' });
      } else finish(recoveryId, reservation, result);
      return result;
    },
    bootstrap(recoveryId, { handover, idempotencyKey } = {}) {
      requireConsent('bootstrap', recoveryId);
      const { record, capabilities, binding } = capabilityFor(recoveryId, 'bootstrap');
      if (typeof adapter.bootstrap !== 'function') throw new Error('bootstrap_unavailable');
      if (record.stage !== 'new_session_confirmed') throw new Error('new_session_binding_required');
      if (!validatedHandover(record, handover) || JSON.stringify(record.handover) !== JSON.stringify(handover)) throw new Error('persisted_handover_required');
      const key = idempotencyKey || `bootstrap-${record.revision}`;
      const reservation = reserve(recoveryId, 'bootstrap', key, 'persisted_handover_and_new_session_verified', capabilities, binding, 'bootstrap_requested', record.revision);
      if (reservation.idempotent) return { state: reservation.action.state === 'acknowledged' ? 'acknowledged' : 'uncertain', receipt: reservation.action.receipt, evidence: 'previous_action_receipt_reconciled' };
      let result;
      try { result = adapter.bootstrap({ recoveryId, handover: record.handover, idempotencyKey: key, sessionBinding: binding, reporting_guidance: reportingGuidance() }); } catch (error) { result = { state: 'uncertain', evidence: `transport_threw:${error.code || 'error'}` }; }
      finish(recoveryId, reservation, result);
      if (result?.state === 'acknowledged' && result.receipt) { store.transition(recoveryId, 'bootstrap_acknowledged', { note: 'bootstrap_receipt_verified' }); store.transition(recoveryId, 'recovered', { note: 'bootstrap_acknowledged' }); }
      return result;
    },
    observedAt() { return new Date(clock()).toISOString(); }
  };
}

module.exports = { createRecoveryActionController, sameBinding, handoverDigest };
