'use strict';

const crypto = require('crypto');
const { createFixtureHandover } = require('./context-recovery');

function id(value) { return crypto.createHash('sha256').update(String(value)).digest('hex').slice(0, 24); }

function createRecoveryActionController({ store, adapter, consent = () => false, clock = () => Date.now() } = {}) {
  if (!store || !adapter) throw new Error('recovery_action_dependencies_required');
  const action = (recoveryId, kind, state, details = {}) => store.recordAction(recoveryId, { action_id: `recovery-action-${id(`${recoveryId}\0${kind}\0${details.idempotencyKey || ''}`)}`, kind, state, idempotency_key: details.idempotencyKey || null, receipt: details.receipt || null, evidence: details.evidence || null });
  const prior = (recoveryId, kind, idempotencyKey) => store.get(recoveryId)?.action_receipts?.find(item => item.kind === kind && item.idempotency_key === idempotencyKey) || null;
  function requireConsent(kind, value) { if (consent({ kind, recovery_id: value }) !== true) throw new Error('recovery_action_consent_required'); }
  return {
    requestCompaction(recoveryId, { idempotencyKey } = {}) {
      requireConsent('compact', recoveryId);
      if (adapter.capabilities?.().compaction !== true || typeof adapter.compact !== 'function') throw new Error('compaction_unavailable');
      const previous = prior(recoveryId, 'compact', idempotencyKey || null);
      if (previous) return { state: previous.state === 'acknowledged' ? 'succeeded' : 'uncertain', receipt: previous.receipt, evidence: 'previous_action_receipt_reconciled' };
      const prepared = action(recoveryId, 'compact', 'prepared', { idempotencyKey, evidence: 'consent_and_capability_verified' });
      const result = adapter.compact({ recoveryId, idempotencyKey });
      action(recoveryId, 'compact', result?.state === 'succeeded' ? 'acknowledged' : 'uncertain', { idempotencyKey, receipt: result?.receipt, evidence: result?.evidence });
      return { prepared: prepared.recovery_id, ...result };
    },
    prepareHandover(recoveryId, { taskId, sessionId, summary, nextAction, idempotencyKey } = {}) {
      requireConsent('handover', recoveryId);
      const handover = createFixtureHandover({ recoveryId, taskId, sessionId, summary, nextAction });
      store.saveHandover(recoveryId, handover);
      action(recoveryId, 'handover', 'prepared', { idempotencyKey, evidence: 'bounded_handover_saved' });
      return handover;
    },
    requestNewSession(recoveryId, { idempotencyKey } = {}) {
      requireConsent('new_session', recoveryId);
      if (typeof adapter.newSession !== 'function' || adapter.capabilities?.().new_session !== true) throw new Error('new_session_unavailable');
      const previous = prior(recoveryId, 'new_session', idempotencyKey || null);
      if (previous) return { state: previous.state === 'acknowledged' ? 'confirmed' : 'uncertain', receipt: previous.receipt, evidence: 'previous_action_receipt_reconciled' };
      action(recoveryId, 'new_session', 'prepared', { idempotencyKey, evidence: 'handover_required_before_new_session' });
      const result = adapter.newSession({ recoveryId, idempotencyKey });
      action(recoveryId, 'new_session', result?.state === 'confirmed' ? 'acknowledged' : 'uncertain', { idempotencyKey, receipt: result?.receipt, evidence: result?.evidence });
      return result;
    },
    bootstrap(recoveryId, { handover, idempotencyKey } = {}) {
      requireConsent('bootstrap', recoveryId);
      if (!handover || handover.recovery_id !== recoveryId || typeof adapter.bootstrap !== 'function' || adapter.capabilities?.().bootstrap !== true) throw new Error('bootstrap_unavailable');
      const previous = prior(recoveryId, 'bootstrap', idempotencyKey || null);
      if (previous) return { state: previous.state === 'acknowledged' ? 'acknowledged' : 'uncertain', receipt: previous.receipt, evidence: 'previous_action_receipt_reconciled' };
      action(recoveryId, 'bootstrap', 'prepared', { idempotencyKey, evidence: 'bound_handover_and_new_session_required' });
      const result = adapter.bootstrap({ recoveryId, handover, idempotencyKey });
      action(recoveryId, 'bootstrap', result?.state === 'acknowledged' ? 'acknowledged' : 'uncertain', { idempotencyKey, receipt: result?.receipt, evidence: result?.evidence });
      return result;
    },
    observedAt() { return new Date(clock()).toISOString(); }
  };
}

module.exports = { createRecoveryActionController };
