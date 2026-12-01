'use strict';
const api = globalThis.browser || globalThis.chrome;
const unwrap = response => { if (!response?.ok) throw new Error(response?.error || 'Extension request failed'); return response.result; };
function actionButton(label, callback, disabled = false) { const button = document.createElement('button'); button.type = 'button'; button.textContent = label; button.disabled = disabled; button.onclick = callback; return button; }
function render(data) {
  const scope = document.querySelector('#scope'); const queue = document.querySelector('#queue'); queue.innerHTML = '';
  if (!data?.supported) { scope.textContent = 'Current conversation unavailable. Open a supported ChatGPT conversation and reopen this popup.'; return; }
  const bindingsById = new Map((data.snapshot.bindings || []).map(binding => [binding.binding_id, binding])); const scopedHealth = (data.snapshot.bindings || []).map(binding => data.snapshot.healthByBinding?.[binding.binding_id]?.state || 'not polled'); const hasGap = (data.snapshot.bindings || []).some(binding => data.snapshot.gapByBinding?.[binding.binding_id]?.active);
  scope.textContent = `Current conversation: ${data.conversationKey} · ${scopedHealth.join(', ') || 'Health: not polled'}${hasGap ? ' · replay gap needs review' : ''}`;
  if (hasGap) { const warning = document.createElement('p'); warning.textContent = 'The server reported a replay gap. Use Control Center to acknowledge it after reviewing the queue.'; queue.append(warning); }
  for (const item of data.snapshot.queue || []) {
    const row = document.createElement('article'); row.setAttribute('aria-label', `Completion ${item.task_id || 'manual'} ${item.delivery_state}`);
    const binding = bindingsById.get(item.binding_id); const editable = ['queued', 'paused'].includes(item.delivery_state); const text = document.createElement('textarea'); text.value = item.message_text; text.maxLength = 16384; text.readOnly = !editable; text.setAttribute('aria-label', 'Queued message');
    const label = document.createElement('small'); label.textContent = `${item.delivery_state} · ${item.task_id || 'manual'} · revision ${item.revision}`; row.append(label, text);
    const common = { surface: 'popup', tabId: data.tabId, conversationKey: data.conversationKey, bindingId: item.binding_id, bindingRevision: binding?.revision, queueId: item.queue_id, revision: item.revision };
    const invoke = message => Promise.resolve().then(() => api.runtime.sendMessage(message)).then(unwrap);
    const refresh = () => invoke({ type: 'popup_snapshot', tabId: data.tabId }).then(render).catch(error => { label.textContent = `Action failed; nothing was applied: ${error.message}`; });
    const mutate = message => invoke(message).then(refresh).catch(error => { label.textContent = `Action failed; nothing was applied: ${error.message}`; });
    const copy = actionButton('Copy', async () => {
      try {
        const tabs = await Promise.resolve().then(() => api.tabs.query({ active: true, currentWindow: true })); const active = tabs?.[0]; const latest = await invoke({ type: 'popup_snapshot', tabId: active?.id }); const latestItem = latest?.supported && latest.conversationKey === data.conversationKey ? latest.snapshot.queue.find(entry => entry.queue_id === item.queue_id) : null;
        if (!active || active.id !== data.tabId || !latestItem || latestItem.revision !== item.revision || latestItem.binding_id !== item.binding_id) throw new Error('active conversation or queue revision changed');
        if (!navigator.clipboard || typeof navigator.clipboard.writeText !== 'function') throw new Error('clipboard API unavailable');
        await navigator.clipboard.writeText(text.value); label.textContent = text.value === item.message_text ? 'Copied; paste into the current conversation when ready.' : 'Copied unsaved edited text; save it first if the queue should retain the edit.';
      } catch (error) { label.textContent = `Copy unavailable; nothing was copied: ${error.message}`; }
    });
    const save = actionButton('Save', () => invoke({ type: 'queue_edit', ...common, text: text.value }).then(refresh).catch(error => { label.textContent = `Save failed; refresh required: ${error.message}`; }), !editable);
    const pause = actionButton(item.paused ? 'Resume' : 'Pause', () => mutate({ type: 'queue_state', ...common, action: item.paused ? 'resume' : 'pause' }), !['queued', 'paused'].includes(item.delivery_state));
    const cancel = actionButton('Cancel', () => mutate({ type: 'queue_state', ...common, action: 'cancel' }), ['cancelled', 'handled', 'archived'].includes(item.delivery_state));
    const handled = actionButton('Mark handled', () => mutate({ type: 'queue_handled', ...common }), ['cancelled', 'handled', 'archived', 'preparing'].includes(item.delivery_state));
    const archive = actionButton('Archive', () => mutate({ type: 'queue_archive', ...common }), !['handled', 'cancelled', 'failed', 'expired', 'uncertain', 'prepared'].includes(item.delivery_state));
    row.append(copy, save, pause, cancel, handled, archive); queue.append(row);
  }
  if (!data.snapshot.queue?.length) { const empty = document.createElement('p'); empty.textContent = 'No queued completions for this conversation.'; queue.append(empty); }
}
api.tabs.query({ active: true, currentWindow: true }).then(tabs => api.runtime.sendMessage({ type: 'popup_snapshot', tabId: tabs[0]?.id })).then(unwrap).then(render).catch(() => render({ supported: false }));
document.querySelector('#control').onclick = () => api.runtime.sendMessage({ type: 'open_control_center' }).then(unwrap).catch(() => {});
