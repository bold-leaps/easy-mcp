'use strict';
if (!globalThis.EasyMcpBrowserCore && typeof importScripts === 'function') importScripts('core.js');
const api = globalThis.browser || globalThis.chrome;
const core = globalThis.EasyMcpBrowserCore;
const storage = {
  async read() { const value = await api.storage.local.get('easyMcpState'); return core.normalizeState(value.easyMcpState || {}); },
  async write(state) { await api.storage.local.set({ easyMcpState: state }); return state; }
};
const coordinator = new core.CompletionCoordinator(storage);
const retryState = new Map();
const credentialStore = {
  open() { return new Promise((resolve, reject) => { if (!globalThis.indexedDB) return reject(new Error('Background credential storage unavailable')); const request = indexedDB.open('easy-mcp-background', 1); request.onupgradeneeded = () => request.result.createObjectStore('credentials', { keyPath: 'binding_id' }); request.onsuccess = () => resolve(request.result); request.onerror = () => reject(request.error); }); },
  async put(record) { const db = await this.open(); return new Promise((resolve, reject) => { const tx = db.transaction('credentials', 'readwrite'); tx.objectStore('credentials').put(record); tx.oncomplete = resolve; tx.onerror = () => reject(tx.error); }); },
  async all() { const db = await this.open(); return new Promise((resolve, reject) => { const tx = db.transaction('credentials', 'readonly'); const request = tx.objectStore('credentials').getAll(); request.onsuccess = () => resolve(request.result || []); request.onerror = () => reject(request.error); }); },
  async remove(bindingId) { const db = await this.open(); return new Promise((resolve, reject) => { const tx = db.transaction('credentials', 'readwrite'); tx.objectStore('credentials').delete(bindingId); tx.oncomplete = resolve; tx.onerror = () => reject(tx.error); }); }
};

function conversationFromUrl(url) {
  try { const parsed = new URL(url); if (!['https://chatgpt.com', 'https://chat.openai.com'].includes(parsed.origin)) return null; const match = parsed.pathname.match(/^\/c\/([A-Za-z0-9_-]+)$/); return match ? core.conversationKey({ origin: parsed.origin, id: match[1] }) : null; } catch { return null; }
}
function profileForTab(tab) { return tab?.incognito ? 'incognito' : 'normal'; }
function senderPage(sender) {
  if (!sender || sender.id !== api.runtime.id || typeof sender.url !== 'string') return null;
  const popup = api.runtime.getURL('popup.html'); const control = api.runtime.getURL('control-center.html');
  if (sender.url === popup) return 'popup'; if (sender.url.startsWith(`${control}?`) || sender.url === control) return 'control'; return null;
}
async function activeTab(tabId) {
  const tab = await api.tabs.get(tabId); const active = await api.tabs.query({ active: true, windowId: tab.windowId });
  if (!tab || !tab.active || !active[0] || active[0].id !== tabId) throw new Error('Popup target is no longer the active tab');
  const key = conversationFromUrl(tab.url || ''); if (!key) throw new Error('Active tab is not a supported ChatGPT conversation');
  const expected = core.conversationKey({ profile: profileForTab(tab), origin: new URL(tab.url).origin, id: new URL(tab.url).pathname.split('/')[2] });
  return { tab, conversationKey: expected };
}
async function validatePopupContext(message) {
  if (!Number.isInteger(message?.tabId) || typeof message.conversationKey !== 'string') throw new Error('Explicit popup target is required');
  const target = await activeTab(message.tabId); if (target.conversationKey !== message.conversationKey) throw new Error('Popup conversation target changed'); return target;
}
async function currentSnapshot(tabId) {
  const tab = await api.tabs.get(tabId); const base = conversationFromUrl(tab.url || ''); const key = base ? core.conversationKey({ profile: profileForTab(tab), origin: new URL(tab.url).origin, id: new URL(tab.url).pathname.split('/')[2] }) : null;
  return { tabId, conversationKey: key, supported: Boolean(key), snapshot: key ? await coordinator.snapshot(key) : { bindings: [], queue: [], events: {} } };
}
async function openControlCenter() {
  const url = api.runtime.getURL('control-center.html');
  const tabs = await api.tabs.query({ url: `${url}*` });
  if (tabs[0]) { await api.tabs.update(tabs[0].id, { active: true }); return tabs[0].id; }
  if (api.windows?.create) { const window = await api.windows.create({ url, type: 'popup', width: 900, height: 760 }); return window.id; }
  const created = await api.tabs.create({ url }); return created.id;
}
async function requireBindingRevision(message, popup = message.surface === 'popup') {
  const target = popup ? await validatePopupContext(message) : null; const snapshot = await coordinator.snapshot(); const item = snapshot.queue.find(entry => entry.queue_id === message.queueId);
  const bindingId = message.bindingId || item?.binding_id; const binding = snapshot.bindings.find(entry => entry.binding_id === bindingId);
  if (!binding || (item && item.binding_id !== binding.binding_id) || !Number.isInteger(message.bindingRevision) || message.bindingRevision !== binding.revision) throw new Error('Explicit destination or binding revision is stale');
  if (popup && ((item && item.conversation_key !== target.conversationKey) || binding.conversation_key !== target.conversationKey)) throw new Error('Queue item is outside the active conversation');
  return binding;
}
async function handleMessage(message, sender) {
  const page = senderPage(sender); if (!message || typeof message.type !== 'string' || !page) throw new Error('Invalid extension message sender');
  if (message.type === 'popup_snapshot') { if (page !== 'popup' || !Number.isInteger(message.tabId)) throw new Error('Popup tab is required'); return currentSnapshot(message.tabId); }
  if (message.type === 'open_control_center') { if (page !== 'popup' && page !== 'control') throw new Error('Control center request must originate in an extension page'); return openControlCenter(); }
  if (message.type === 'control_snapshot') { if (page !== 'control') throw new Error('Global snapshot is control-center only'); return coordinator.snapshot(); }
  if (message.surface === 'popup' && page !== 'popup') throw new Error('Popup scope required'); if (message.surface === 'control' && page !== 'control') throw new Error('Control-center scope required');
  if (message.type === 'queue_edit') { await requireBindingRevision(message); return coordinator.edit(message.queueId, message.text, message.revision); }
  if (message.type === 'queue_manual') { await requireBindingRevision(message, false); return coordinator.addManual(message.bindingId, message.text); }
  if (message.type === 'queue_state') { await requireBindingRevision(message); return coordinator.setState(message.queueId, message.action); }
  if (message.type === 'queue_reorder') { await requireBindingRevision(message); return coordinator.reorder(message.queueId, message.direction); }
  if (message.type === 'queue_batch') { await requireBindingRevision(message); return coordinator.batch(message.conversationKey); }
  if (message.type === 'prepare_draft') throw new Error('Draft preparation is unavailable in this milestone; use Copy and review manually');
  if (message.type === 'configure_binding') { if (page !== 'control') throw new Error('Binding configuration is control-center only'); return configureBinding(message); }
  if (message.type === 'revoke_binding') { if (page !== 'control') throw new Error('Binding revocation is control-center only'); return revokeBinding(message.bindingId); }
  throw new Error('Unsupported extension message');
}
function configureBinding(message) {
  const origin = core.allowedObserverOrigin(message.origin); if (!origin || typeof message.token !== 'string' || !message.token) throw new Error('Approved HTTPS or loopback origin and observer token are required');
  const permission = api.permissions?.request ? api.permissions.request({ origins: [`${origin}/*`] }).then(granted => { if (!granted) throw new Error('Origin permission was not granted'); }) : Promise.resolve();
  return permission.then(() => api.storage.local.get(['easyMcpBindings'])).then(async value => {
    const existing = (Array.isArray(value.easyMcpBindings) ? value.easyMcpBindings : []).find(item => item.binding_id === message.binding_id); const prior = await coordinator.snapshot(); const queued = prior.queue.filter(item => item.binding_id === message.binding_id && !['cancelled', 'failed'].includes(item.delivery_state));
    const binding = { binding_id: message.binding_id, server_id: message.server_id, workspace_id: message.workspace_id, subscription_id: message.subscription_id, server_key: core.serverKey({ serverId: message.server_id, origin }), workspace_key: `${message.server_id}/${message.workspace_id}`, conversation_key: core.conversationKey({ profile: message.profile || 'normal', origin: message.chat_origin, id: message.conversation_id }) };
    if (!binding.binding_id || !binding.server_key || !binding.conversation_key || !message.workspace_id || !message.subscription_id) throw new Error('Complete explicit binding destination is required');
    if (queued.some(item => item.conversation_key !== binding.conversation_key || item.source_server_key !== binding.server_key || item.workspace_key !== binding.workspace_key)) throw new Error('Cannot silently rebind queued work; cancel or drain it first');
    const configured = { ...binding, revision: (existing?.revision || 0) + 1, delivery_mode: existing?.delivery_mode || 'prepare_draft', paused: existing?.paused || false };
    const bindings = Array.isArray(value.easyMcpBindings) ? value.easyMcpBindings.filter(item => item.binding_id !== binding.binding_id) : []; bindings.push(configured);
    await credentialStore.put({ binding_id: binding.binding_id, origin, token: message.token }); await api.storage.local.set({ easyMcpBindings: bindings }); const result = await coordinator.addBinding(configured); await pollBindings(); return result;
  });
}
async function revokeBinding(bindingId) { if (typeof bindingId !== 'string' || !bindingId) throw new Error('Binding identity required'); await coordinator.revokeBinding(bindingId); await credentialStore.remove(bindingId); await updateBadge(); return { revoked: true, binding_id: bindingId }; }
async function updateBadge() { const snapshot = await coordinator.snapshot(); const count = snapshot.queue.filter(item => !['cancelled', 'failed'].includes(item.delivery_state)).length; const badge = api.action || api.browserAction; if (badge?.setBadgeText) await badge.setBadgeText({ text: count ? String(Math.min(99, count)) : '' }); if (badge?.setBadgeBackgroundColor) await badge.setBadgeBackgroundColor({ color: '#b3261e' }); return count; }
async function notifyCompletion() { if (!api.notifications?.create) return; await api.notifications.create(`easy-mcp-${Date.now()}`, { type: 'basic', iconUrl: api.runtime.getURL('icon.svg'), title: 'Easy MCP completion available', message: 'A completion notification is ready. Open Easy MCP to review or copy it.' }).catch(() => {}); }
async function pollBindings() {
  const [stored, credentialRecords] = await Promise.all([api.storage.local.get(['easyMcpBindings']), credentialStore.all()]); const credentials = Object.fromEntries(credentialRecords.map(record => [record.binding_id, record]));
  for (const binding of Array.isArray(stored.easyMcpBindings) ? stored.easyMcpBindings : []) {
    const credential = credentials[binding.binding_id]; if (!credential) continue;
    const retry = retryState.get(binding.binding_id); if (retry && retry.next > Date.now()) continue;
    try { const snapshot = await coordinator.snapshot(); const cursor = Number.isSafeInteger(snapshot.cursorByBinding?.[binding.binding_id]) ? snapshot.cursorByBinding[binding.binding_id] : 0; const feed = await core.fetchCompletionPage({ origin: credential.origin, token: credential.token, afterCursor: cursor }); const result = await coordinator.ingest(binding.binding_id, feed); await coordinator.setHealth(binding.binding_id, { state: feed.replay_gap ? 'replay_gap' : 'online', last_success: new Date().toISOString(), error: null }); retryState.delete(binding.binding_id); await updateBadge(); if (result.events_added) await notifyCompletion(); }
    catch { const attempts = Math.min(6, (retry?.attempts || 0) + 1); retryState.set(binding.binding_id, { attempts, next: Date.now() + Math.min(15 * 60 * 1000, 1000 * (2 ** attempts) + Math.floor(Math.random() * 1000)) }); await coordinator.setHealth(binding.binding_id, { state: 'error', last_error: 'Observer transport unavailable' }); }
  }
}
api.runtime.onMessage.addListener((message, sender, sendResponse) => { handleMessage(message, sender).then(result => sendResponse({ ok: true, result })).catch(error => sendResponse({ ok: false, error: error.message })); return true; });
api.alarms?.onAlarm.addListener(async alarm => { if (alarm.name !== 'easy-mcp-poll') return; await pollBindings(); });
api.runtime.onInstalled?.addListener(() => { api.alarms?.create('easy-mcp-poll', { periodInMinutes: 1 }); updateBadge(); });
api.runtime.onStartup?.addListener(() => { api.alarms?.create('easy-mcp-poll', { periodInMinutes: 1 }); updateBadge(); });
