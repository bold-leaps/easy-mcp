'use strict';
const api = globalThis.browser || globalThis.chrome;
function render(data) {
  const bindings = document.querySelector('#bindings'); const queue = document.querySelector('#queue');
  bindings.textContent = `${data.bindings?.length || 0} configured binding(s)`; queue.innerHTML = '';
  for (const item of data.queue || []) {
    const row = document.createElement('article'); const text = document.createElement('textarea'); text.value = item.message_text; text.maxLength = 16384; row.append(text);
    const label = document.createElement('small'); label.textContent = `${item.conversation_key} · ${item.delivery_state}`; row.prepend(label);
    const save = document.createElement('button'); save.textContent = 'Save'; save.onclick = () => api.runtime.sendMessage({ type: 'queue_edit', queueId: item.queue_id, text: text.value, revision: item.revision }).then(render);
    const pause = document.createElement('button'); pause.textContent = item.paused ? 'Resume' : 'Pause'; pause.onclick = () => api.runtime.sendMessage({ type: 'queue_state', queueId: item.queue_id, action: item.paused ? 'resume' : 'pause' }).then(render);
    const cancel = document.createElement('button'); cancel.textContent = 'Cancel'; cancel.onclick = () => api.runtime.sendMessage({ type: 'queue_state', queueId: item.queue_id, action: 'cancel' }).then(render);
    const up = document.createElement('button'); up.textContent = 'Move up'; up.onclick = () => api.runtime.sendMessage({ type: 'queue_reorder', queueId: item.queue_id, direction: 'up' }).then(render);
    const down = document.createElement('button'); down.textContent = 'Move down'; down.onclick = () => api.runtime.sendMessage({ type: 'queue_reorder', queueId: item.queue_id, direction: 'down' }).then(render);
    row.append(save, pause, cancel, up, down); queue.append(row);
  }
}
let current;
api.runtime.sendMessage({ type: 'control_snapshot' }).then(data => { current = data; render(data); }).catch(error => { document.querySelector('#queue').textContent = error.message; });
document.querySelector('#manual').onclick = () => { const binding = current?.bindings?.[0]; const text = window.prompt('Manual message text'); if (binding && text) api.runtime.sendMessage({ type: 'queue_manual', bindingId: binding.binding_id, text }).then(() => api.runtime.sendMessage({ type: 'control_snapshot' })).then(data => { current = data; render(data); }); };
document.querySelector('#batch').onclick = () => { const binding = current?.bindings?.[0]; if (binding) api.runtime.sendMessage({ type: 'queue_batch', conversationKey: binding.conversation_key }).then(batch => window.alert(batch.text || 'No eligible queued items')); };
