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

function conversationFromUrl(url) {
  try { const parsed = new URL(url); if (!['https://chatgpt.com', 'https://chat.openai.com'].includes(parsed.origin)) return null; const match = parsed.pathname.match(/^\/c\/([A-Za-z0-9_-]+)$/); return match ? core.conversationKey({ origin: parsed.origin, id: match[1] }) : null; } catch { return null; }
}
function profileForTab(tab) { return tab?.incognito ? 'incognito' : 'normal'; }
function isExtensionSender(sender) { return Boolean(sender && (!sender.id || sender.id === api.runtime.id)); }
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
  if (!binding || (item && item.binding_id !== binding.binding_id) || (message.bindingRevision !== undefined && message.bindingRevision !== binding.revision)) throw new Error('Explicit destination or binding revision is stale');
  if (popup && item?.conversation_key !== target.conversationKey) throw new Error('Queue item is outside the active conversation');
  return binding;
}
async function handleMessage(message, sender) {
  if (!message || typeof message.type !== 'string' || !isExtensionSender(sender)) throw new Error('Invalid extension message sender');
  if (message.type === 'popup_snapshot') { if (!Number.isInteger(message.tabId)) throw new Error('Popup tab is required'); return currentSnapshot(message.tabId); }
  if (message.type === 'open_control_center') return openControlCenter();
  if (message.type === 'control_snapshot') return coordinator.snapshot();
  if (message.type === 'queue_edit') { await requireBindingRevision(message); return coordinator.edit(message.queueId, message.text, message.revision); }
  if (message.type === 'queue_manual') { await requireBindingRevision(message, false); return coordinator.addManual(message.bindingId, message.text); }
  if (message.type === 'queue_state') { await requireBindingRevision(message); return coordinator.setState(message.queueId, message.action); }
  if (message.type === 'queue_reorder') { await requireBindingRevision(message); return coordinator.reorder(message.queueId, message.direction); }
  if (message.type === 'queue_batch') { await requireBindingRevision(message); return coordinator.batch(message.conversationKey); }
  if (message.type === 'prepare_draft') { const target = await validatePopupContext(message); const binding = await requireBindingRevision(message, true); const snapshot = await coordinator.snapshot(target.conversationKey); const item = snapshot.queue.find(entry => entry.queue_id === message.queueId); if (!item || item.binding_id !== binding.binding_id || item.revision !== message.revision) throw new Error('Queue item changed; reload before preparing'); const attemptId = `attempt:${Date.now()}`; await coordinator.beginAttempt(item.queue_id, item.revision, attemptId); try { const result = await api.tabs.sendMessage(target.tab.id, { type: 'prepare_draft', text: item.message_text, targetConversationKey: target.conversationKey, attempt_id: attemptId }); await coordinator.finishAttempt(item.queue_id, attemptId, result?.prepared ? 'prepared' : 'failed'); return result; } catch (error) { try { await coordinator.finishAttempt(item.queue_id, attemptId, 'uncertain'); } catch {} throw error; } }
  if (message.type === 'configure_binding') return configureBinding(message);
  throw new Error('Unsupported extension message');
}
function configureBinding(message) {
  const origin = core.allowedObserverOrigin(message.origin); if (!origin || typeof message.token !== 'string' || !message.token) throw new Error('Approved HTTPS or loopback origin and observer token are required');
  const permission = api.permissions?.request ? api.permissions.request({ origins: [`${origin}/*`] }).then(granted => { if (!granted) throw new Error('Origin permission was not granted'); }) : Promise.resolve();
  return permission.then(() => api.storage.local.get(['easyMcpBindings', 'easyMcpCredentials'])).then(value => {
    const binding = { binding_id: message.binding_id, server_id: message.server_id, workspace_id: message.workspace_id, subscription_id: message.subscription_id, server_key: core.serverKey({ serverId: message.server_id, origin }), workspace_key: `${message.server_id}/${message.workspace_id}`, conversation_key: core.conversationKey({ profile: message.profile || 'normal', origin: message.chat_origin, id: message.conversation_id }) };
    if (!binding.binding_id || !binding.server_key || !binding.conversation_key || !message.workspace_id || !message.subscription_id) throw new Error('Complete explicit binding destination is required');
    const bindings = Array.isArray(value.easyMcpBindings) ? value.easyMcpBindings.filter(item => item.binding_id !== binding.binding_id) : []; bindings.push({ ...binding, revision: 1, delivery_mode: 'prepare_draft', paused: false });
    const credentials = value.easyMcpCredentials && typeof value.easyMcpCredentials === 'object' ? value.easyMcpCredentials : {}; credentials[binding.binding_id] = { origin, token: message.token };
    return api.storage.local.set({ easyMcpBindings: bindings, easyMcpCredentials: credentials }).then(() => coordinator.addBinding(bindings[bindings.length - 1]));
  });
}
async function pollBindings() {
  const [stored, credentials] = await Promise.all([api.storage.local.get(['easyMcpBindings']), api.storage.local.get(['easyMcpCredentials'])]);
  for (const binding of Array.isArray(stored.easyMcpBindings) ? stored.easyMcpBindings : []) {
    const credential = credentials.easyMcpCredentials?.[binding.binding_id]; if (!credential) continue;
    const retry = retryState.get(binding.binding_id); if (retry && retry.next > Date.now()) continue;
    try { const snapshot = await coordinator.snapshot(); const cursor = Number.isSafeInteger(snapshot.cursorByBinding?.[binding.binding_id]) ? snapshot.cursorByBinding[binding.binding_id] : 0; const feed = await core.fetchCompletionPage({ origin: credential.origin, token: credential.token, afterCursor: cursor }); await coordinator.ingest(binding.binding_id, feed); retryState.delete(binding.binding_id); }
    catch { const attempts = Math.min(6, (retry?.attempts || 0) + 1); retryState.set(binding.binding_id, { attempts, next: Date.now() + Math.min(15 * 60 * 1000, 1000 * (2 ** attempts) + Math.floor(Math.random() * 1000)) }); }
  }
}
api.runtime.onMessage.addListener((message, sender, sendResponse) => { handleMessage(message, sender).then(result => sendResponse({ ok: true, result })).catch(error => sendResponse({ ok: false, error: error.message })); return true; });
api.alarms?.onAlarm.addListener(async alarm => { if (alarm.name !== 'easy-mcp-poll') return; await pollBindings(); });
api.runtime.onInstalled?.addListener(() => api.alarms?.create('easy-mcp-poll', { periodInMinutes: 1 }));
