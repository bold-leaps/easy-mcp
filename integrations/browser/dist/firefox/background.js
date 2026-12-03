'use strict';
if (!globalThis.EasyMcpBrowserCore && typeof importScripts === 'function') importScripts('core.js');
const browserApi = globalThis.browser || globalThis.chrome;
const core = globalThis.EasyMcpBrowserCore;
const storage = {
  async read() { const value = await browserApi.storage.local.get('easyMcpState'); return core.normalizeState(value.easyMcpState || {}); },
  async write(state) { await browserApi.storage.local.set({ easyMcpState: state }); return state; }
};
const coordinator = new core.CompletionCoordinator(storage);
const retryState = new Map();
const pendingControlTargets = new Map();
const PENDING_TARGET_TTL_MS = 5 * 60 * 1000;
let coordinationFlight = Promise.resolve(); let pollFlight = null;
// A service-worker restart can occur after a draft was prepared or while a
// composer write was in flight. Recover those leases before exposing any
// snapshot or polling for new work. The recovery is intentionally
// fail-closed: an unavailable durable store must not make an ambiguous
// delivery look queued and eligible for replay.
const recoveryFlight = coordinator.recoverAfterRestart().catch(() => { throw new Error('browser_delivery_recovery_unavailable'); });
async function ensureRecovered() {
  return recoveryFlight;
}
function serializeBindingWork(work) { const result = coordinationFlight.then(work); coordinationFlight = result.catch(() => {}); return result; }
const credentialStore = {
  open() { return new Promise((resolve, reject) => { if (!globalThis.indexedDB) return reject(new Error('Background credential storage unavailable')); const request = indexedDB.open('easy-mcp-background', 3); request.onupgradeneeded = () => { const db = request.result; if (!db.objectStoreNames.contains('credentials')) db.createObjectStore('credentials', { keyPath: 'binding_id' }); if (!db.objectStoreNames.contains('worker_credentials')) db.createObjectStore('worker_credentials', { keyPath: 'worker_id' }); if (!db.objectStoreNames.contains('worker_credentials_scoped')) db.createObjectStore('worker_credentials_scoped', { keyPath: 'scope_key' }); if (!db.objectStoreNames.contains('worker_credentials_quarantine')) { const quarantine = db.createObjectStore('worker_credentials_quarantine', { keyPath: 'quarantine_id', autoIncrement: true }); if (db.objectStoreNames.contains('worker_credentials')) { const legacyRequest = request.transaction.objectStore('worker_credentials').getAll(); legacyRequest.onsuccess = () => (legacyRequest.result || []).forEach(record => quarantine.put({ record, reason: 'legacy_worker_id_key_is_ambiguous', quarantined_at: new Date().toISOString() })); } } }; request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); }); },
  async get(bindingId) { const db = await this.open(); return new Promise((resolve, reject) => { const tx = db.transaction('credentials', 'readonly'); const request = tx.objectStore('credentials').get(bindingId); request.onsuccess = () => resolve(request.result || null); request.onerror = () => reject(request.error); }); },
  async put(record) { const db = await this.open(); return new Promise((resolve, reject) => { const tx = db.transaction('credentials', 'readwrite'); tx.objectStore('credentials').put(record); tx.oncomplete = resolve; tx.onerror = () => reject(tx.error); }); },
  async all() { const db = await this.open(); return new Promise((resolve, reject) => { const tx = db.transaction('credentials', 'readonly'); const request = tx.objectStore('credentials').getAll(); request.onsuccess = () => resolve(request.result || []); request.onerror = () => reject(request.error); }); },
  async remove(bindingId) { const db = await this.open(); return new Promise((resolve, reject) => { const tx = db.transaction('credentials', 'readwrite'); tx.objectStore('credentials').delete(bindingId); tx.oncomplete = resolve; tx.onerror = () => reject(tx.error); }); }
};
const workerCredentialStore = {
  async get(scopeKey) { const db = await credentialStore.open(); return new Promise((resolve, reject) => { const tx = db.transaction('worker_credentials_scoped', 'readonly'); const request = tx.objectStore('worker_credentials_scoped').get(scopeKey); request.onsuccess = () => resolve(request.result || null); request.onerror = () => reject(request.error); }); },
  async all() { const db = await credentialStore.open(); return new Promise((resolve, reject) => { const tx = db.transaction('worker_credentials_scoped', 'readonly'); const request = tx.objectStore('worker_credentials_scoped').getAll(); request.onsuccess = () => resolve(request.result || []); request.onerror = () => reject(request.error); }); },
  async put(record) { const db = await credentialStore.open(); return new Promise((resolve, reject) => { const tx = db.transaction('worker_credentials_scoped', 'readwrite'); tx.objectStore('worker_credentials_scoped').put(record); tx.oncomplete = resolve; tx.onerror = () => reject(tx.error); }); },
  async remove(scopeKey) { const db = await credentialStore.open(); return new Promise((resolve, reject) => { const tx = db.transaction('worker_credentials_scoped', 'readwrite'); tx.objectStore('worker_credentials_scoped').delete(scopeKey); tx.oncomplete = resolve; tx.onerror = () => reject(tx.error); }); }
};
const workerAssignments = {
  MAX_RECORDS: 256,
  terminalStates: new Set(['completed', 'failed', 'cancelled']),
  async read() { const value = await browserApi.storage.local.get('easyMcpWorkerAssignments'); return Array.isArray(value.easyMcpWorkerAssignments) ? value.easyMcpWorkerAssignments : []; },
  async unavailableScopes() { const value = await browserApi.storage.local.get('easyMcpWorkerUnavailableScopes'); return value.easyMcpWorkerUnavailableScopes || {}; },
  async readHealth() { const value = await browserApi.storage.local.get('easyMcpWorkerAssignmentHealth'); return value.easyMcpWorkerAssignmentHealth || { state: 'healthy', capacity: this.MAX_RECORDS }; },
  async write(assignments, health = null) {
    if (assignments.length > this.MAX_RECORDS) {
      const terminal = assignments.filter(item => this.terminalStates.has(item?.state));
      const unresolved = assignments.filter(item => !this.terminalStates.has(item?.state));
      if (unresolved.length > this.MAX_RECORDS) {
        const error = new Error('Worker assignment retention capacity is full; reconcile or archive terminal assignments before accepting more work');
        error.code = 'WORKER_ASSIGNMENT_CAPACITY_EXHAUSTED';
        await browserApi.storage.local.set({ easyMcpWorkerAssignmentHealth: { state: 'capacity_exhausted', capacity: this.MAX_RECORDS, retained: assignments.length, unresolved: unresolved.length, gap: true, reason: error.message } });
        throw error;
      }
      // Only terminal history is evictable. Unresolved records, including
      // unavailable records retained for revocation/reconciliation, survive.
      const keepTerminal = this.MAX_RECORDS - unresolved.length;
      assignments = [...unresolved, ...terminal.slice(-keepTerminal)];
      health = { state: 'healthy', capacity: this.MAX_RECORDS, retained: assignments.length, unresolved: unresolved.length, gap: false };
    }
    if (!health) {
      const priorHealth = await this.readHealth();
      const unresolved = assignments.filter(item => !this.terminalStates.has(item?.state)).length;
      if (priorHealth.state === 'capacity_exhausted' && unresolved < this.MAX_RECORDS) health = { state: 'healthy', capacity: this.MAX_RECORDS, retained: assignments.length, unresolved, gap: false };
    }
    await browserApi.storage.local.set({ easyMcpWorkerAssignments: assignments, ...(health ? { easyMcpWorkerAssignmentHealth: health } : {}) }); return assignments;
  },
  async merge(assignments) { const current = await this.read(); const unavailable = await this.unavailableScopes(); const merged = new Map(current.filter(item => item?.assignment_key).map(item => [item.assignment_key, item])); for (const item of assignments) { const prior = merged.get(item.assignment_key); if (unavailable[item.scope_key]) continue; if (!prior || item.revision > prior.revision || prior.state === 'unavailable') merged.set(item.assignment_key, item); } return this.write([...merged.values()]); },
  async update(assignmentKey, expectedRevision, updater) { const current = await this.read(); let updated = false; const next = current.map(item => { if (item.assignment_key !== assignmentKey || item.revision !== expectedRevision) return item; updated = true; return updater(item); }); if (!updated) throw new Error('Local worker assignment revision is stale'); return this.write(next); },
  async markUnavailable(scopeKey) { const current = await this.read(); const unavailable = await this.unavailableScopes(); unavailable[scopeKey] = { marked_at: new Date().toISOString(), reason: 'worker credential forgotten or revoked' }; await browserApi.storage.local.set({ easyMcpWorkerUnavailableScopes: unavailable }); return this.write(current.map(item => item.scope_key === scopeKey ? { ...item, state: 'unavailable', unavailable_reason: 'worker credential forgotten or revoked' } : item)); },
  async clearUnavailable(scopeKey) { const unavailable = await this.unavailableScopes(); delete unavailable[scopeKey]; await browserApi.storage.local.set({ easyMcpWorkerUnavailableScopes: unavailable }); }
};

function profileForTab(tab) { return tab?.incognito ? 'incognito' : 'normal'; }
function conversationForTab(tab) {
  const parsed = core.parseChatConversationUrl(tab?.url || '');
  return parsed ? { ...parsed, conversationKey: core.conversationKey({ profile: profileForTab(tab), origin: parsed.origin, id: parsed.conversationId }) } : null;
}
function verifiedTarget(source) {
  return { tab_id: source.tab.id, title: typeof source.tab.title === 'string' ? source.tab.title.slice(0, 200) : '', origin: source.origin, conversation_id: source.conversationId, profile: profileForTab(source.tab), conversation_key: source.conversationKey };
}
function pendingGeneration() { return globalThis.crypto?.randomUUID?.() || `${Date.now()}-${Math.random().toString(36).slice(2)}`; }
async function writePendingControlTarget(controlTabId, candidate) {
  if (!Number.isInteger(controlTabId) || !candidate) return;
  const record = { ...candidate, generation: pendingGeneration(), expires_at: Date.now() + PENDING_TARGET_TTL_MS };
  pendingControlTargets.set(String(controlTabId), record);
  if (browserApi.storage?.session) {
    const value = await browserApi.storage.session.get('easyMcpPendingTargets');
    const now = Date.now(); const targets = Object.fromEntries(Object.entries(value.easyMcpPendingTargets || {}).filter(([, item]) => item?.expires_at >= now));
    targets[controlTabId] = record;
    await browserApi.storage.session.set({ easyMcpPendingTargets: targets });
  }
}
async function readPendingControlTarget(controlTabId) {
  if (!Number.isInteger(controlTabId)) return null;
  let record = pendingControlTargets.get(String(controlTabId)) || null;
  if (!record && browserApi.storage?.session) { const value = await browserApi.storage.session.get('easyMcpPendingTargets'); record = value.easyMcpPendingTargets?.[controlTabId] || null; }
  if (!record || record.expires_at < Date.now()) { if (record) await clearPendingControlTarget(controlTabId, record.generation); return null; }
  return { source_tab_id: record.source_tab_id, source_conversation_key: record.source_conversation_key, generation: record.generation };
}
async function clearPendingControlTarget(controlTabId, generation = null) {
  if (!Number.isInteger(controlTabId)) return;
  const key = String(controlTabId); const memory = pendingControlTargets.get(key);
  if (generation && memory?.generation !== generation) return;
  pendingControlTargets.delete(key);
  if (browserApi.storage?.session) {
    const value = await browserApi.storage.session.get('easyMcpPendingTargets'); const targets = { ...(value.easyMcpPendingTargets || {}) };
    if (generation && targets[key]?.generation !== generation) return;
    delete targets[key]; await browserApi.storage.session.set({ easyMcpPendingTargets: targets });
  }
}
function senderPage(sender) {
  if (!sender || sender.id !== browserApi.runtime.id || typeof sender.url !== 'string') return null;
  const popup = browserApi.runtime.getURL('popup.html'); const control = browserApi.runtime.getURL('control-center.html');
  if (sender.url === popup) return 'popup'; if (sender.url.startsWith(`${control}?`) || sender.url === control) return 'control'; return null;
}
async function activeTab(tabId) {
  const tab = await browserApi.tabs.get(tabId); const active = await browserApi.tabs.query({ active: true, windowId: tab.windowId });
  if (!tab || !tab.active || !active[0] || active[0].id !== tabId) throw new Error('Popup target is no longer the active tab');
  const parsed = conversationForTab(tab); if (!parsed) throw new Error('No supported ChatGPT conversation found. Open chatgpt.com/c/<conversation-id> or chatgpt.com/g/<project-slug>/c/<conversation-id>.');
  return { tab, ...parsed };
}
async function validatePopupContext(message) {
  if (!Number.isInteger(message?.tabId) || typeof message.conversationKey !== 'string') throw new Error('Explicit popup target is required');
  const target = await activeTab(message.tabId); if (target.conversationKey !== message.conversationKey) throw new Error('Popup conversation target changed'); return target;
}
async function currentSnapshot(tabId) {
  const tab = await browserApi.tabs.get(tabId); const active = await browserApi.tabs.query({ active: true, windowId: tab.windowId }); if (!tab.active || !active[0] || active[0].id !== tabId) return { tabId, conversationKey: null, supported: false, reason: 'inactive_tab', snapshot: { bindings: [], queue: [], events: {} } }; const parsed = conversationForTab(tab); const key = parsed?.conversationKey || null;
  return { tabId, conversationKey: key, supported: Boolean(key), reason: key ? null : 'unsupported_url', route: parsed?.projectSlug ? 'project' : key ? 'conversation' : null, snapshot: key ? await coordinator.snapshot(key) : { bindings: [], queue: [], events: {} } };
}
async function openControlCenter(message = {}) {
  const url = browserApi.runtime.getURL('control-center.html');
  let targetUrl = url;
  const sourceTabId = message.tabId; const sourceConversationKey = message.conversationKey;
  if (Number.isInteger(sourceTabId) && typeof sourceConversationKey === 'string') {
    try { const source = await activeTab(sourceTabId); if (source.conversationKey === sourceConversationKey) targetUrl += `?source_tab_id=${encodeURIComponent(source.tab.id)}&source_conversation_key=${encodeURIComponent(source.conversationKey)}`; } catch { /* Opening remains available without unsafe prefill. */ }
  }
  let tabs = [];
  try { tabs = await browserApi.tabs.query({}); } catch (error) { tabs = []; }
  const existing = tabs.filter(tab => typeof tab.url === 'string' && (tab.url === url || tab.url.startsWith(`${url}?`)));
  if (existing[0]) { if (browserApi.windows?.update && existing[0].windowId !== undefined) await browserApi.windows.update(existing[0].windowId, { focused: true }); await browserApi.tabs.update(existing[0].id, { active: true }); if (Number.isInteger(sourceTabId) && typeof sourceConversationKey === 'string') await writePendingControlTarget(existing[0].id, { source_tab_id: sourceTabId, source_conversation_key: sourceConversationKey }); return existing[0].id; }
  const failures = [];
  if (browserApi.windows?.create) { try { const window = await browserApi.windows.create({ url: targetUrl, type: 'popup', width: 900, height: 760 }); return window.id; } catch (error) { failures.push(`window: ${error.message}`); } }
  if (browserApi.tabs?.create) { try { const created = await browserApi.tabs.create({ url: targetUrl }); return created.id; } catch (error) { failures.push(`tab: ${error.message}`); } }
  if (browserApi.runtime?.openOptionsPage) { try { await browserApi.runtime.openOptionsPage(); return true; } catch (error) { failures.push(`options: ${error.message}`); } }
  throw new Error(`Could not open Easy MCP Control Center. Check the extension service worker and Errors page. ${failures.join('; ')}`);
}
async function requireBindingRevision(message, popup = message.surface === 'popup') {
  const target = popup ? await validatePopupContext(message) : null; const snapshot = await coordinator.snapshot(); const item = snapshot.queue.find(entry => entry.queue_id === message.queueId);
  const bindingId = message.bindingId || item?.binding_id; const binding = snapshot.bindings.find(entry => entry.binding_id === bindingId);
  if (!binding || (item && item.binding_id !== binding.binding_id) || !Number.isInteger(message.bindingRevision) || message.bindingRevision !== binding.revision) throw new Error('Explicit destination or binding revision is stale');
  if (popup && ((item && item.conversation_key !== target.conversationKey) || binding.conversation_key !== target.conversationKey)) throw new Error('Queue item is outside the active conversation');
  if (message.conversationKey && message.conversationKey !== binding.conversation_key) throw new Error('Requested conversation does not match binding destination');
  return binding;
}
async function requireBindingMutationRevision(message) {
  const snapshot = await coordinator.snapshot(); const binding = snapshot.bindings.find(entry => entry.binding_id === message.bindingId);
  if (!binding || !Number.isInteger(message.bindingRevision) || message.bindingRevision < 1 || message.bindingRevision !== binding.revision) throw new Error('Explicit binding revision is stale or required');
  return binding;
}
function requireQueueMutationRevision(message) {
  if (!Number.isInteger(message.revision) || message.revision < 1) throw new Error('Explicit queue item revision is required');
}
async function handleMessage(message, sender) {
  await ensureRecovered();
  const page = senderPage(sender); if (!message || typeof message.type !== 'string' || !page) throw new Error('Invalid extension message sender');
  if (message.surface && message.surface !== page) throw new Error('Caller scope assertion does not match sender page');
  if (message.type === 'popup_snapshot') { if (page !== 'popup' || !Number.isInteger(message.tabId)) throw new Error('Popup tab is required'); return currentSnapshot(message.tabId); }
  if (message.type === 'open_control_center') { if (page !== 'popup' && page !== 'control') throw new Error('Control center request must originate in an extension page'); return openControlCenter(message); }
  if (message.type === 'verify_source_target') { if (page !== 'control') throw new Error('Target verification is control-center only'); if (!Number.isInteger(message.source_tab_id) || typeof message.source_conversation_key !== 'string') throw new Error('A verified ChatGPT tab is required'); const source = await activeTab(message.source_tab_id); if (source.conversationKey !== message.source_conversation_key) throw new Error('Selected ChatGPT tab changed; choose it again'); return verifiedTarget(source); }
  if (message.type === 'list_source_targets') { if (page !== 'control') throw new Error('Target selection is control-center only'); const tabs = await browserApi.tabs.query({}); return tabs.filter(tab => tab?.active && conversationForTab(tab)).map(tab => verifiedTarget({ tab, ...conversationForTab(tab) })); }
  if (message.type === 'control_snapshot') { if (page !== 'control') throw new Error('Global snapshot is control-center only'); return { ...(await coordinator.snapshot()), pending_source_target: await readPendingControlTarget(sender.tab?.id) }; }
  if (message.type === 'worker_snapshot') { if (page !== 'control') throw new Error('Worker snapshot is control-center only'); return { assignments: await workerAssignments.read(), health: await workerAssignments.readHealth() }; }
  if (message.type === 'configure_worker') { if (page !== 'control') throw new Error('Worker configuration is control-center only'); return serializeBindingWork(() => configureWorker(message)); }
  if (message.type === 'worker_ack' || message.type === 'worker_result') { if (page !== 'control') throw new Error('Worker updates are control-center only'); return updateWorkerAssignment(message); }
  if (message.type === 'forget_worker') { if (page !== 'control') throw new Error('Worker credential management is control-center only'); return forgetWorker(message); }
  if (message.type === 'acknowledge_source_target') { if (page !== 'control') throw new Error('Target acknowledgement is control-center only'); await clearPendingControlTarget(sender.tab?.id, message.generation); return { acknowledged: true, generation: message.generation || null }; }
  const popupScope = page === 'popup';
  if (message.type === 'queue_edit') { requireQueueMutationRevision(message); const binding = await requireBindingRevision(message, popupScope); return coordinator.edit(message.queueId, message.text, message.revision, binding.binding_id, binding.revision); }
  if (message.type === 'queue_manual') { const binding = await requireBindingRevision(message, popupScope); const result = await coordinator.addManual(message.bindingId, message.text, binding.revision); return withMutationReceipt(result); }
  if (message.type === 'queue_state') { requireQueueMutationRevision(message); const binding = await requireBindingRevision(message, popupScope); const result = await coordinator.setState(message.queueId, message.action, message.revision, binding.binding_id, binding.revision); return withMutationReceipt(result); }
  if (message.type === 'queue_handled') { requireQueueMutationRevision(message); const binding = await requireBindingRevision(message, popupScope); const result = await coordinator.markHandled(message.queueId, message.revision, binding.binding_id, binding.revision); return withMutationReceipt(result); }
  if (message.type === 'queue_archive') { requireQueueMutationRevision(message); const binding = await requireBindingRevision(message, popupScope); const result = await coordinator.archive(message.queueId, message.revision, binding.binding_id, binding.revision); return withMutationReceipt(result); }
  if (message.type === 'queue_reorder') { requireQueueMutationRevision(message); const binding = await requireBindingRevision(message, popupScope); return coordinator.reorder(message.queueId, message.direction, message.revision, binding.binding_id, binding.revision); }
  if (message.type === 'queue_batch') { const binding = await requireBindingRevision(message, popupScope); return coordinator.batch(binding.conversation_key); }
  if (message.type === 'prepare_mock_draft' || message.type === 'mock_prepare_draft') throw new Error('Test-only mock delivery is unavailable in production background packages');
  if (message.type === 'prepare_draft') throw new Error('Draft preparation is unavailable in this milestone; use Copy and review manually');
  if (message.type === 'configure_binding') { if (page !== 'control') throw new Error('Binding configuration is control-center only'); return configureBinding(message); }
  if (message.type === 'revoke_binding') { if (page !== 'control') throw new Error('Binding revocation is control-center only'); await requireBindingMutationRevision(message); return revokeBinding(message.bindingId, message.bindingRevision); }
  if (message.type === 'acknowledge_gap') { if (page !== 'control') throw new Error('Gap acknowledgement is control-center only'); return coordinator.acknowledgeGap(message.bindingId); }
  throw new Error('Unsupported extension message');
}
async function configureWorker(message) {
  const origin = core.allowedWorkerOrigin(message.origin);
  if (!origin || !core.safeWorkerId || !core.safeWorkerId(message.worker_id) || typeof message.token !== 'string' || !message.token || !core.safeId || !core.safeId(message.server_id) || !core.safeId(message.workspace_id)) throw new Error('Explicit worker scope and credential are required');
  const assignments = await core.fetchWorkerInbox({ origin, token: message.token, serverId: message.server_id, workspaceId: message.workspace_id, workerId: message.worker_id });
  const scopeKey = core.workerScopeKey({ origin, serverId: message.server_id, workspaceId: message.workspace_id, workerId: message.worker_id });
  await workerAssignments.clearUnavailable(scopeKey);
  await workerCredentialStore.put({ scope_key: scopeKey, worker_id: message.worker_id, origin, token: message.token, server_id: message.server_id, workspace_id: message.workspace_id });
  await workerAssignments.merge(assignments);
  return { configured: true, scope_key: scopeKey, worker_id: message.worker_id, server_id: message.server_id, workspace_id: message.workspace_id, assignments: assignments.length };
}
async function updateWorkerAssignment(message) {
  return serializeBindingWork(async () => {
    const assignments = await workerAssignments.read(); const assignment = assignments.find(item => item.assignment_key === message.assignment_key && item.scope_key === message.scope_key && item.assignment_id === message.assignment_id);
    if (!assignment || assignment.role_intent !== 'worker') throw new Error('Worker assignment not found in the selected scope');
    if (assignment.state === 'unavailable') throw new Error('Worker assignment is unavailable after credential revocation or forget');
    if (message.revision !== assignment.revision || message.attempt_id !== assignment.attempt_id || JSON.stringify(message.target) !== JSON.stringify(assignment.target)) throw new Error('Worker assignment revision, attempt, or target is stale');
    const credential = await workerCredentialStore.get(assignment.scope_key); if (!credential || credential.server_id !== assignment.scope.server_id || credential.workspace_id !== assignment.scope.workspace_id || credential.worker_id !== assignment.worker_id) throw new Error('Worker credential scope is unavailable');
    let result;
    try { result = await core.updateWorkerAssignment({ origin: credential.origin, token: credential.token, serverId: credential.server_id, workspaceId: credential.workspace_id, workerId: credential.worker_id, assignmentId: assignment.assignment_id, revision: message.revision, attemptId: assignment.attempt_id, target: assignment.target, kind: message.type === 'worker_ack' ? 'ack' : 'result', outcome: message.outcome, summary: message.summary, result: message.result }); }
    catch (error) { if (error?.code === 'AUTHORIZATION_REJECTED') await workerAssignments.markUnavailable(assignment.scope_key); throw error; }
    const expectedState = message.type === 'worker_ack' ? 'acknowledged' : null;
    const validResultState = message.type === 'worker_result' && ['completed', 'failed', 'cancelled'].includes(result?.state);
    if (!result || result.assignment_id !== assignment.assignment_id || result.attempt_id !== assignment.attempt_id || JSON.stringify(result.target) !== JSON.stringify(assignment.target) || result.revision !== assignment.revision + 1 || (expectedState && result.state !== expectedState) || (!expectedState && !validResultState)) throw new Error('Worker update response scope or lifecycle is invalid');
    await workerAssignments.update(assignment.assignment_key, assignment.revision, item => ({ ...item, revision: result.revision, state: result.state, acknowledgement: result.acknowledgement || item.acknowledgement || null, result: result.result || item.result || null }));
    return result;
  });
}
async function forgetWorker(message) {
  if (typeof message.scope_key !== 'string' || !message.scope_key) throw new Error('Exact worker scope is required');
  return serializeBindingWork(async () => { await workerCredentialStore.remove(message.scope_key); await workerAssignments.markUnavailable(message.scope_key); return { forgotten: true, scope_key: message.scope_key }; });
}
let workerPollFlight = null;
async function pollWorkerAssignments() {
  await ensureRecovered();
  if (workerPollFlight) return workerPollFlight;
  workerPollFlight = serializeBindingWork(async () => {
    const records = await workerCredentialStore.all();
    for (const credential of records) {
      try {
        const assignments = await core.fetchWorkerInbox({ origin: credential.origin, token: credential.token, serverId: credential.server_id, workspaceId: credential.workspace_id, workerId: credential.worker_id });
        await workerAssignments.merge(assignments);
      } catch (error) {
        // An authoritative authorization rejection is not a transient outage.
        // Keep the durable records visible, but do not offer worker mutations.
        if (error?.code === 'AUTHORIZATION_REJECTED') {
          await workerAssignments.markUnavailable(credential.scope_key);
        }
        // Transport failures leave the last durable state available for reconciliation.
      }
    }
    return workerAssignments.read();
  }).finally(() => { workerPollFlight = null; });
  return workerPollFlight;
}
function configureBinding(message) {
  const origin = core.allowedObserverOrigin(message.origin); if (!origin || typeof message.token !== 'string' || !message.token) throw new Error('Approved HTTPS or loopback origin and observer token are required');
  const permission = browserApi.permissions?.contains ? browserApi.permissions.contains({ origins: [`${origin}/*`] }).then(granted => { if (!granted) throw new Error('Origin permission is not granted'); }) : Promise.resolve();
  return permission.then(() => serializeBindingWork(async () => {
    let source = null;
    if (message.source_tab_id !== undefined || message.source_conversation_key !== undefined) { if (!Number.isInteger(message.source_tab_id) || typeof message.source_conversation_key !== 'string') throw new Error('A verified ChatGPT tab is required'); source = await activeTab(message.source_tab_id); if (source.conversationKey !== message.source_conversation_key || source.origin !== message.chat_origin || source.conversationId !== message.conversation_id || profileForTab(source.tab) !== message.profile) throw new Error('Selected ChatGPT tab changed; review the target and connect again'); }
    const prior = await coordinator.snapshot(); const existing = prior.bindings.find(item => item.binding_id === message.binding_id); const queued = prior.queue.filter(item => item.binding_id === message.binding_id && !['cancelled', 'failed'].includes(item.delivery_state));
    const binding = { binding_id: message.binding_id, server_id: message.server_id, workspace_id: message.workspace_id, subscription_id: message.subscription_id, server_key: core.serverKey({ serverId: message.server_id, origin }), workspace_key: `${message.server_id}/${message.workspace_id}`, conversation_key: core.conversationKey({ profile: message.profile || 'normal', origin: message.chat_origin, id: message.conversation_id }) };
    if (!binding.binding_id || !binding.server_key || !binding.conversation_key || !message.workspace_id || !message.subscription_id) throw new Error('Complete explicit binding destination is required');
    if (existing?.status === 'revoked') throw new Error('Revoked bindings cannot be reused; create a new binding');
    if (existing && (existing.server_id !== binding.server_id || existing.workspace_id !== binding.workspace_id || existing.subscription_id !== binding.subscription_id || existing.server_key !== binding.server_key || existing.workspace_key !== binding.workspace_key || existing.conversation_key !== binding.conversation_key)) throw new Error('Binding destination is immutable; create a new binding for a new target');
    if (queued.some(item => item.conversation_key !== binding.conversation_key || item.source_server_key !== binding.server_key || item.workspace_key !== binding.workspace_key)) throw new Error('Cannot silently rebind queued work; cancel or drain it first');
    const feed = await core.fetchCompletionPage({ origin, token: message.token, afterCursor: 0 });
    if (feed.server_id !== binding.server_id || feed.workspace_id !== binding.workspace_id || feed.subscription_id !== binding.subscription_id) throw new Error('Observer credential does not match the selected server, workspace, or subscription');
    if (source) { const rechecked = await activeTab(message.source_tab_id); if (rechecked.conversationKey !== source.conversationKey || rechecked.origin !== source.origin || rechecked.conversationId !== source.conversationId || profileForTab(rechecked.tab) !== profileForTab(source.tab)) throw new Error('Selected ChatGPT tab changed while connecting; no binding was saved'); }
    const conflicting = prior.bindings.find(item => item.binding_id !== message.binding_id && item.subscription_id === message.subscription_id && (item.server_id !== message.server_id || item.workspace_id !== message.workspace_id || item.conversation_key !== binding.conversation_key || (item.server_id === message.server_id && item.workspace_id === message.workspace_id && item.conversation_key === binding.conversation_key)));
    if (conflicting && message.allow_subscription_reuse !== true) throw new Error('Observer subscription is already bound to another destination; provision a new subscription');
    const configured = { ...binding, target_title: source?.tab.title ? String(source.tab.title).slice(0, 200) : '', revision: (existing?.revision || 0) + 1, delivery_mode: existing?.delivery_mode || 'prepare_draft', paused: existing?.paused || false };
    const previousCredential = await credentialStore.get(binding.binding_id);
    try { await credentialStore.put({ binding_id: binding.binding_id, origin, token: message.token }); const result = await coordinator.addBinding(configured); return result; }
    catch (error) { try { if (previousCredential) await credentialStore.put(previousCredential); else await credentialStore.remove(binding.binding_id); } catch { /* Keep the original failure; reconciliation will report it. */ } throw error; }
  })).then(async result => {
    try { await pollBindings(); return { ...result, saved: true, reconciliation: 'completed' }; }
    catch (error) { return { ...result, saved: true, reconciliation: 'pending', reconciliation_error: error.message }; }
  });
}
async function withMutationReceipt(result) { try { await updateBadge(); return { ...result, badge_status: 'updated' }; } catch (error) { return { ...result, badge_status: 'pending', badge_error: error.message }; } }
function revokeBinding(bindingId, bindingRevision) { if (typeof bindingId !== 'string' || !bindingId) return Promise.reject(new Error('Binding identity required')); return serializeBindingWork(async () => { await coordinator.revokeBinding(bindingId, bindingRevision); let credentialStatus = 'removed'; try { await credentialStore.remove(bindingId); } catch { credentialStatus = 'pending'; } const result = await withMutationReceipt({ revoked: true, binding_id: bindingId }); return { ...result, credential_status: credentialStatus }; }); }
async function updateBadge() { const snapshot = await coordinator.snapshot(); const count = snapshot.queue.filter(item => !['cancelled', 'failed', 'handled', 'archived'].includes(item.delivery_state)).length; const badge = browserApi.action || browserApi.browserAction; if (badge?.setBadgeText) await badge.setBadgeText({ text: count ? String(Math.min(99, count)) : '' }); if (badge?.setBadgeBackgroundColor) await badge.setBadgeBackgroundColor({ color: '#b3261e' }); return count; }
async function notifyCompletion() { if (!browserApi.notifications?.create) return; await browserApi.notifications.create(`easy-mcp-${Date.now()}`, { type: 'basic', iconUrl: browserApi.runtime.getURL('icon.png'), title: 'Easy MCP completion available', message: 'A completion notification is ready. Open Easy MCP to review or copy it.' }).catch(() => {}); }
async function pollBindings() {
  await ensureRecovered();
  if (pollFlight) return pollFlight; pollFlight = serializeBindingWork(async () => {
  const [bindingSnapshot, credentialRecords] = await Promise.all([coordinator.snapshot(), credentialStore.all()]); const credentials = Object.fromEntries(credentialRecords.map(record => [record.binding_id, record]));
  for (const binding of bindingSnapshot.bindings) {
    if (binding.status === 'revoked') continue;
    const credential = credentials[binding.binding_id]; if (!credential) { await coordinator.setHealth(binding.binding_id, { state: 'disconnected', last_error: 'Observer credential unavailable' }); continue; }
    const retry = retryState.get(binding.binding_id); if (retry && retry.next > Date.now()) continue;
    try { const snapshot = await coordinator.snapshot(); const bound = snapshot.bindings.find(item => item.binding_id === binding.binding_id); const cursor = Number.isSafeInteger(snapshot.cursorByBinding?.[binding.binding_id]) ? snapshot.cursorByBinding[binding.binding_id] : 0; const feed = await core.fetchCompletionPage({ origin: credential.origin, token: credential.token, afterCursor: cursor }); const latest = await coordinator.snapshot(); const current = latest.bindings.find(item => item.binding_id === binding.binding_id); if (!bound || !current || bound.revision !== current.revision || bound.server_key !== current.server_key || current.status === 'revoked') continue; const result = await coordinator.ingest(binding.binding_id, feed); const after = await coordinator.snapshot(); const stickyGap = Boolean(after.gapByBinding?.[binding.binding_id]?.active); await coordinator.setHealth(binding.binding_id, { state: stickyGap ? 'replay_gap' : 'online', last_success: new Date().toISOString(), error: null }); retryState.delete(binding.binding_id); await updateBadge(); if (result.events_added) await notifyCompletion(); }
    catch (error) { const attempts = Math.min(6, (retry?.attempts || 0) + 1); retryState.set(binding.binding_id, { attempts, next: Date.now() + Math.min(15 * 60 * 1000, 1000 * (2 ** attempts) + Math.floor(Math.random() * 1000)) }); await coordinator.setHealth(binding.binding_id, { state: error.code === 'AUTHORIZATION_REJECTED' ? 'authorization_rejected' : 'disconnected', last_error: error.code === 'AUTHORIZATION_REJECTED' ? 'Observer authorization rejected; verify or revoke the binding' : 'Observer transport unavailable' }); }
  }
  }); try { return await pollFlight; } finally { pollFlight = null; }
}
browserApi.runtime.onMessage.addListener((message, sender, sendResponse) => { handleMessage(message, sender).then(result => sendResponse({ ok: true, result })).catch(error => sendResponse({ ok: false, error: error.message })); return true; });
browserApi.alarms?.onAlarm.addListener(async alarm => { if (alarm.name !== 'easy-mcp-poll') return; await pollBindings(); await pollWorkerAssignments(); });
browserApi.runtime.onInstalled?.addListener(() => { browserApi.alarms?.create('easy-mcp-poll', { periodInMinutes: 1 }); updateBadge(); pollBindings().catch(() => {}); pollWorkerAssignments().catch(() => {}); });
browserApi.runtime.onStartup?.addListener(() => { browserApi.alarms?.create('easy-mcp-poll', { periodInMinutes: 1 }); updateBadge(); pollBindings().catch(() => {}); pollWorkerAssignments().catch(() => {}); });
