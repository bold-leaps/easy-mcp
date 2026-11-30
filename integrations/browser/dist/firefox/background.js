'use strict';
importScripts('core.js');
const api = globalThis.browser || globalThis.chrome;
const core = globalThis.EasyMcpBrowserCore;
const storage = {
  async read() { const value = await api.storage.local.get('easyMcpState'); return value.easyMcpState || {}; },
  async write(state) { await api.storage.local.set({ easyMcpState: state }); return state; }
};
const coordinator = new core.CompletionCoordinator(storage);

function conversationFromUrl(url) {
  try { const parsed = new URL(url); const match = parsed.pathname.match(/^\/c\/([A-Za-z0-9_-]+)$/); return match ? core.conversationKey({ origin: parsed.origin, id: match[1] }) : null; } catch { return null; }
}
function send(tabId, message) { return api.tabs.sendMessage(tabId, message).catch(() => null); }
async function currentSnapshot(tabId) {
  const tab = await api.tabs.get(tabId); const key = conversationFromUrl(tab.url || '');
  return { tabId, conversationKey: key, supported: Boolean(key), snapshot: key ? await coordinator.snapshot(key) : { bindings: [], queue: [] } };
}
async function openControlCenter() {
  const url = api.runtime.getURL('control-center.html');
  const tabs = await api.tabs.query({ url });
  if (tabs[0]) { await api.tabs.update(tabs[0].id, { active: true }); return tabs[0].id; }
  const created = await api.tabs.create({ url }); return created.id;
}
api.runtime.onMessage.addListener((message, sender) => {
  if (!message || typeof message.type !== 'string') return undefined;
  if (message.type === 'popup_snapshot') return currentSnapshot(sender.tab?.id || message.tabId);
  if (message.type === 'open_control_center') return openControlCenter();
  if (message.type === 'control_snapshot') return coordinator.snapshot();
  if (message.type === 'queue_edit') return coordinator.edit(message.queueId, message.text, message.revision);
  if (message.type === 'queue_manual') return coordinator.addManual(message.bindingId, message.text);
  if (message.type === 'queue_state') return coordinator.setState(message.queueId, message.action);
  if (message.type === 'queue_reorder') return coordinator.reorder(message.queueId, message.direction);
  if (message.type === 'queue_batch') return coordinator.batch(message.conversationKey);
  return undefined;
});
api.alarms?.onAlarm.addListener(async alarm => { if (alarm.name !== 'easy-mcp-poll') return; /* Transport is intentionally mock-only in this milestone. */ });
api.runtime.onInstalled?.addListener(() => api.alarms?.create('easy-mcp-poll', { periodInMinutes: 1 }));
