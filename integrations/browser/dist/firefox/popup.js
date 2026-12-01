'use strict';
const api = globalThis.browser || globalThis.chrome;
const unwrap = response => { if (!response?.ok) throw new Error(response?.error || 'Extension request failed'); return response.result; };
function actionButton(label, callback, disabled = false) { const button = document.createElement('button'); button.type = 'button'; button.textContent = label; button.disabled = disabled; button.onclick = callback; return button; }
function render(data) {
  const scope = document.querySelector('#scope'); const queue = document.querySelector('#queue'); queue.innerHTML = '';
  if (!data?.supported) { scope.textContent = 'Current conversation unavailable. Open a supported ChatGPT conversation and reopen this popup.'; return; }
  const binding = data.snapshot.bindings?.[0]; const health = binding && data.snapshot.healthByBinding?.[binding.binding_id]; const gap = binding && data.snapshot.gapByBinding?.[binding.binding_id];
  scope.textContent = `Current conversation: ${data.conversationKey} · Health: ${health?.state || 'not polled'}${gap?.active ? ' · replay gap needs review' : ''}`;
  if (gap?.active) { const warning = document.createElement('p'); warning.textContent = 'The server reported a replay gap. Use Control Center to acknowledge it after reviewing the queue.'; queue.append(warning); }
  for (const item of data.snapshot.queue || []) {
    const row = document.createElement('article'); row.setAttribute('aria-label', `Completion ${item.task_id || 'manual'} ${item.delivery_state}`);
    const text = document.createElement('textarea'); text.value = item.message_text; text.maxLength = 16384; text.setAttribute('aria-label', 'Queued message');
    const label = document.createElement('small'); label.textContent = `${item.delivery_state} · ${item.task_id || 'manual'} · revision ${item.revision}`; row.append(label, text);
    const common = { surface: 'popup', tabId: data.tabId, conversationKey: data.conversationKey, bindingId: item.binding_id, bindingRevision: binding?.revision, queueId: item.queue_id, revision: item.revision };
    const refresh = response => unwrap(response).then(() => api.runtime.sendMessage({ type: 'popup_snapshot', tabId: data.tabId })).then(unwrap).then(render).catch(error => { label.textContent = `Action failed: ${error.message}`; });
    const copy = actionButton('Copy', async () => { try { await navigator.clipboard?.writeText(text.value); label.textContent = 'Copied; paste into the current conversation when ready.'; } catch { label.textContent = 'Copy unavailable; select the text manually.'; } });
    const pause = actionButton(item.paused ? 'Resume' : 'Pause', () => api.runtime.sendMessage({ type: 'queue_state', ...common, action: item.paused ? 'resume' : 'pause' }).then(refresh));
    const cancel = actionButton('Cancel', () => api.runtime.sendMessage({ type: 'queue_state', ...common, action: 'cancel' }).then(refresh));
    const handled = actionButton('Mark handled', () => api.runtime.sendMessage({ type: 'queue_handled', ...common }).then(refresh));
    const archive = actionButton('Archive', () => api.runtime.sendMessage({ type: 'queue_archive', ...common }).then(refresh));
    row.append(copy, pause, cancel, handled, archive); queue.append(row);
  }
  if (!data.snapshot.queue?.length) { const empty = document.createElement('p'); empty.textContent = 'No queued completions for this conversation.'; queue.append(empty); }
}
api.tabs.query({ active: true, currentWindow: true }).then(tabs => api.runtime.sendMessage({ type: 'popup_snapshot', tabId: tabs[0]?.id })).then(unwrap).then(render).catch(() => render({ supported: false }));
document.querySelector('#control').onclick = () => api.runtime.sendMessage({ type: 'open_control_center' }).then(unwrap).catch(() => {});
