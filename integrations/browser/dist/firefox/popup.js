'use strict';
const api = globalThis.browser || globalThis.chrome;
const unwrap = response => { if (!response?.ok) throw new Error(response?.error || 'Extension request failed'); return response.result; };
function actionButton(label, callback, disabled = false) { const button = document.createElement('button'); button.type = 'button'; button.textContent = label; button.disabled = disabled; button.onclick = callback; return button; }
function rowButtons(row) { return Array.from(row.children).filter(child => child.tagName === 'BUTTON' || child.tagName === 'button'); }
function render(data) {
  const scope = document.querySelector('#scope'); const queue = document.querySelector('#queue'); queue.innerHTML = '';
  if (!data?.supported) { scope.textContent = data?.error || 'Current conversation unavailable. Open chatgpt.com/c/<conversation-id> or chatgpt.com/g/<project-slug>/c/<conversation-id>, then reopen this popup.'; return; }
  scope.dataset = scope.dataset || {}; scope.dataset.conversationKey = data.conversationKey;
  const bindingsById = new Map((data.snapshot.bindings || []).map(binding => [binding.binding_id, binding])); const scopedHealth = (data.snapshot.bindings || []).map(binding => `${binding.binding_id}: ${data.snapshot.healthByBinding?.[binding.binding_id]?.state || 'not polled'}`); const hasGap = (data.snapshot.bindings || []).some(binding => data.snapshot.gapByBinding?.[binding.binding_id]?.active);
  scope.textContent = `Current conversation: ${data.conversationKey} · ${scopedHealth.join(', ') || 'Health: not polled'}${hasGap ? ' · replay gap needs review' : ''}`;
  if (hasGap) { const warning = document.createElement('p'); warning.textContent = 'The server reported a replay gap. Use Control Center to acknowledge it after reviewing the queue.'; queue.append(warning); }
  for (const item of data.snapshot.queue || []) {
    const row = document.createElement('article'); row.setAttribute('aria-label', `Completion ${item.task_id || 'manual'} ${item.delivery_state}`);
    const binding = bindingsById.get(item.binding_id); const editable = ['queued', 'paused'].includes(item.delivery_state); const text = document.createElement('textarea'); text.value = item.message_text; text.maxLength = 16384; text.readOnly = !editable; text.setAttribute('aria-label', 'Queued message');
    const label = document.createElement('small'); label.textContent = `${item.delivery_state} · ${item.task_id || 'manual'} · revision ${item.revision}`; row.append(label, text);
    const common = { surface: 'popup', tabId: data.tabId, conversationKey: data.conversationKey, bindingId: item.binding_id, bindingRevision: binding?.revision, queueId: item.queue_id, revision: item.revision };
    const invoke = message => Promise.resolve().then(() => api.runtime.sendMessage(message)).then(response => { if (!response?.ok) { const error = new Error(response?.error || 'Extension rejected the mutation'); error.kind = 'rejected'; throw error; } return response.result; }, error => { error.kind = 'transport'; throw error; });
    const lockRow = () => rowButtons(row).forEach(button => { button.disabled = true; });
    const refreshAfterMutation = () => invoke({ type: 'popup_snapshot', tabId: data.tabId }).then(render).catch(error => { label.textContent = `Mutation succeeded, but refresh failed; reopen the popup to reconcile: ${error.message}`; lockRow(); });
    const mutate = message => invoke(message).then(refreshAfterMutation).catch(error => { label.textContent = error.kind === 'rejected' ? `Mutation rejected; no change was applied: ${error.message}` : `Mutation outcome unknown; reopen the popup to reconcile: ${error.message}`; lockRow(); });
    const copy = actionButton('Copy', async () => {
      try {
        const tabs = await Promise.resolve().then(() => api.tabs.query({ active: true, currentWindow: true })); const active = tabs?.[0]; const latest = await invoke({ type: 'popup_snapshot', tabId: active?.id }); const latestItem = latest?.supported && latest.conversationKey === data.conversationKey ? latest.snapshot.queue.find(entry => entry.queue_id === item.queue_id) : null;
        if (!active || active.id !== data.tabId || !latestItem || latestItem.revision !== item.revision || latestItem.binding_id !== item.binding_id) throw new Error('active conversation or queue revision changed');
        if (!navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') throw new Error('clipboard API unavailable');
        await navigator.clipboard.writeText(text.value); label.textContent = text.value === item.message_text ? 'Copied; paste into the current conversation when ready.' : 'Copied unsaved edited text; save it first if the queue should retain the edit.';
      } catch (error) { label.textContent = `Copy unavailable; nothing was copied: ${error.message}`; }
    });
    const save = actionButton('Save', () => mutate({ type: 'queue_edit', ...common, text: text.value }), !editable);
    const pause = actionButton(item.paused ? 'Resume' : 'Pause', () => mutate({ type: 'queue_state', ...common, action: item.paused ? 'resume' : 'pause' }), !['queued', 'paused'].includes(item.delivery_state));
    const cancel = actionButton('Cancel', () => mutate({ type: 'queue_state', ...common, action: 'cancel' }), ['cancelled', 'handled', 'archived'].includes(item.delivery_state));
    const handled = actionButton('Mark handled', () => mutate({ type: 'queue_handled', ...common }), ['cancelled', 'handled', 'archived', 'preparing'].includes(item.delivery_state));
    const archive = actionButton('Archive', () => mutate({ type: 'queue_archive', ...common }), !['handled', 'cancelled', 'failed', 'expired', 'uncertain', 'prepared'].includes(item.delivery_state));
    row.append(copy, save, pause, cancel, handled, archive); queue.append(row);
  }
  if (!data.snapshot.queue?.length) { const empty = document.createElement('p'); empty.textContent = 'No queued completions for this conversation.'; queue.append(empty); }
}
function connectionError(error) {
  const message = error?.message || String(error || 'Unknown extension error');
  if (/supported ChatGPT conversation|No supported ChatGPT conversation/.test(message)) return message;
  if (/Could not open Easy MCP Control Center/.test(message)) return `${message} Open chrome://extensions (or about:debugging in Firefox), select Easy MCP, inspect Errors/service worker, and reload the correct browser package.`;
  return `Easy MCP background service is unavailable: ${message}. Open the extension manager, inspect Errors/service worker, and reload the correct browser package (Chrome uses integrations/browser/dist/chrome; Firefox uses integrations/browser/dist/firefox).`;
}
api.tabs.query({ active: true, currentWindow: true }).then(tabs => { if (!tabs?.[0]?.id) throw new Error('Cannot inspect the active tab. Check the extension Tabs permission.'); return api.runtime.sendMessage({ type: 'popup_snapshot', tabId: tabs[0].id }); }).then(unwrap).then(render).catch(error => render({ supported: false, error: connectionError(error) }));
document.querySelector('#control').onclick = () => { const scope = document.querySelector('#scope'); return api.tabs.query({ active: true, currentWindow: true }).then(tabs => api.runtime.sendMessage({ type: 'open_control_center', tabId: tabs?.[0]?.id, conversationKey: scope.dataset?.conversationKey })).then(unwrap).catch(error => { scope.textContent = connectionError(error); }); };
