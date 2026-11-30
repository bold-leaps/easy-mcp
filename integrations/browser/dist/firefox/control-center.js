'use strict';
const api = globalThis.browser || globalThis.chrome;
const unwrap = response => { if (!response?.ok) throw new Error(response?.error || 'Extension request failed'); return response.result; };
let current; let selectedBindingId;
function render(data) {
  const bindings = document.querySelector('#bindings'); const queue = document.querySelector('#queue');
  bindings.textContent = `${data.bindings?.length || 0} configured binding(s)`; for (const binding of data.bindings || []) { const row = document.createElement('div'); const health = data.healthByBinding?.[binding.binding_id]; row.textContent = `${binding.server_id}/${binding.workspace_id} · ${binding.conversation_key} · ${binding.status || 'active'} · ${health?.state || 'not polled'}`; const revoke = document.createElement('button'); revoke.textContent = 'Revoke'; revoke.onclick = () => api.runtime.sendMessage({ type: 'revoke_binding', surface: 'control', bindingId: binding.binding_id }).then(unwrap).then(() => api.runtime.sendMessage({ type: 'control_snapshot' })).then(unwrap).then(next => { current = next; render(next); }); row.append(revoke); bindings.append(row); } queue.innerHTML = '';
  const destination = document.querySelector('#destination'); destination.innerHTML = ''; for (const binding of data.bindings || []) { const option = document.createElement('option'); option.value = binding.binding_id; option.textContent = `${binding.server_id}/${binding.workspace_id} → ${binding.conversation_key}`; destination.append(option); } if (selectedBindingId) destination.value = selectedBindingId;
  for (const item of data.queue || []) {
    const row = document.createElement('article'); const text = document.createElement('textarea'); text.value = item.message_text; text.maxLength = 16384; row.append(text);
    const label = document.createElement('small'); label.textContent = `${item.conversation_key} · ${item.delivery_state}`; row.prepend(label);
    const binding = data.bindings.find(entry => entry.binding_id === item.binding_id); const common = { surface: 'control', bindingId: item.binding_id, bindingRevision: binding?.revision };
    const refresh = response => unwrap(response).then(() => api.runtime.sendMessage({ type: 'control_snapshot' })).then(unwrap).then(next => { current = next; render(next); });
    const save = document.createElement('button'); save.textContent = 'Save'; save.onclick = () => api.runtime.sendMessage({ ...common, type: 'queue_edit', queueId: item.queue_id, text: text.value, revision: item.revision }).then(refresh);
    const pause = document.createElement('button'); pause.textContent = item.paused ? 'Resume' : 'Pause'; pause.onclick = () => api.runtime.sendMessage({ ...common, type: 'queue_state', queueId: item.queue_id, action: item.paused ? 'resume' : 'pause' }).then(refresh);
    const cancel = document.createElement('button'); cancel.textContent = 'Cancel'; cancel.onclick = () => api.runtime.sendMessage({ ...common, type: 'queue_state', queueId: item.queue_id, action: 'cancel' }).then(refresh);
    const up = document.createElement('button'); up.textContent = 'Move up'; up.onclick = () => api.runtime.sendMessage({ ...common, type: 'queue_reorder', queueId: item.queue_id, direction: 'up' }).then(refresh);
    const down = document.createElement('button'); down.textContent = 'Move down'; down.onclick = () => api.runtime.sendMessage({ ...common, type: 'queue_reorder', queueId: item.queue_id, direction: 'down' }).then(refresh);
    row.append(save, pause, cancel, up, down); queue.append(row);
  }
}
api.runtime.sendMessage({ type: 'control_snapshot' }).then(unwrap).then(data => { current = data; render(data); }).catch(error => { document.querySelector('#queue').textContent = error.message; });
document.querySelector('#destination').onchange = event => { selectedBindingId = event.target.value; };
document.querySelector('#manual').onclick = () => { const text = window.prompt('Manual message text'); const binding = current?.bindings?.find(item => item.binding_id === selectedBindingId); if (binding && text) api.runtime.sendMessage({ type: 'queue_manual', surface: 'control', bindingId: selectedBindingId, bindingRevision: binding.revision, text }).then(unwrap).then(() => api.runtime.sendMessage({ type: 'control_snapshot' })).then(unwrap).then(data => { current = data; render(data); }); };
document.querySelector('#batch').onclick = () => { const binding = current?.bindings?.find(item => item.binding_id === selectedBindingId); if (binding) api.runtime.sendMessage({ type: 'queue_batch', surface: 'control', bindingId: binding.binding_id, bindingRevision: binding.revision, conversationKey: binding.conversation_key }).then(unwrap).then(batch => window.alert(batch.text || 'No eligible queued items')); };
document.querySelector('#binding-form').onsubmit = event => { event.preventDefault(); const values = Object.fromEntries(new FormData(event.target)); api.runtime.sendMessage({ type: 'configure_binding', ...values }).then(unwrap).then(() => api.runtime.sendMessage({ type: 'control_snapshot' })).then(unwrap).then(data => { current = data; render(data); event.target.reset(); }).catch(error => window.alert(error.message)); };
