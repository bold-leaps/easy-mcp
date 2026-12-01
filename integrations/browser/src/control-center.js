'use strict';
const api = globalThis.browser || globalThis.chrome;
const unwrap = response => { if (!response?.ok) throw new Error(response?.error || 'Extension request failed'); return response.result; };
let current; let selectedBindingId;
function button(label, callback) { const result = document.createElement('button'); result.type = 'button'; result.textContent = label; result.onclick = callback; return result; }
function refresh() { return api.runtime.sendMessage({ type: 'control_snapshot' }).then(unwrap).then(data => { current = data; render(data); }); }
function render(data) {
  const bindings = document.querySelector('#bindings'); const queue = document.querySelector('#queue'); bindings.innerHTML = ''; queue.innerHTML = '';
  const groups = new Map(); for (const binding of data.bindings || []) { const key = `${binding.server_id}/${binding.workspace_id}`; if (!groups.has(key)) groups.set(key, []); groups.get(key).push(binding); }
  bindings.setAttribute('aria-label', 'Configured servers and conversations');
  if (!groups.size) { bindings.textContent = 'No servers configured. Use Explicit binding below to provision a server and exact conversation.'; }
  for (const [groupName, group] of groups) {
    const section = document.createElement('section'); const heading = document.createElement('h2'); heading.textContent = groupName; section.append(heading);
    for (const binding of group) {
      const row = document.createElement('article'); const health = data.healthByBinding?.[binding.binding_id]; const gap = data.gapByBinding?.[binding.binding_id]; row.setAttribute('aria-label', `Binding ${binding.binding_id}`);
      const title = document.createElement('strong'); title.textContent = `${binding.conversation_key} · ${binding.status || 'active'} · ${health?.state || 'not polled'}`; row.append(title);
      const detail = document.createElement('p'); detail.textContent = `Binding ${binding.binding_id}, revision ${binding.revision}. Profile and conversation are immutable; create a new binding to change them.`; row.append(detail);
      if (health?.last_error) { const error = document.createElement('p'); error.textContent = `Health detail: ${health.last_error}`; row.append(error); }
      if (gap?.active) { const warning = document.createElement('p'); warning.textContent = 'Action required: replay gap detected; review queue before acknowledging.'; row.append(warning); row.append(button('Acknowledge replay gap', () => api.runtime.sendMessage({ type: 'acknowledge_gap', surface: 'control', bindingId: binding.binding_id }).then(unwrap).then(refresh))); }
      row.append(button('Revoke binding', () => api.runtime.sendMessage({ type: 'revoke_binding', surface: 'control', bindingId: binding.binding_id }).then(unwrap).then(refresh))); section.append(row);
    }
    bindings.append(section);
  }
  const destination = document.querySelector('#destination'); destination.innerHTML = ''; for (const binding of data.bindings || []) { const option = document.createElement('option'); option.value = binding.binding_id; option.textContent = `${binding.server_id}/${binding.workspace_id} → ${binding.conversation_key}`; destination.append(option); } if (selectedBindingId) destination.value = selectedBindingId;
  for (const item of data.queue || []) {
    const row = document.createElement('article'); const text = document.createElement('textarea'); text.value = item.message_text; text.maxLength = 16384; text.setAttribute('aria-label', 'Queued message'); const label = document.createElement('small'); label.textContent = `${item.conversation_key} · ${item.delivery_state} · revision ${item.revision}`; row.append(label, text);
    const binding = data.bindings.find(entry => entry.binding_id === item.binding_id); const common = { surface: 'control', bindingId: item.binding_id, bindingRevision: binding?.revision }; const reload = response => Promise.resolve(unwrap(response)).then(refresh).catch(error => { label.textContent = `Action failed: ${error.message}`; });
    row.append(button('Save', () => api.runtime.sendMessage({ ...common, type: 'queue_edit', queueId: item.queue_id, text: text.value, revision: item.revision }).then(reload)), button(item.paused ? 'Resume' : 'Pause', () => api.runtime.sendMessage({ ...common, type: 'queue_state', queueId: item.queue_id, action: item.paused ? 'resume' : 'pause' }).then(reload)), button('Cancel', () => api.runtime.sendMessage({ ...common, type: 'queue_state', queueId: item.queue_id, action: 'cancel' }).then(reload)), button('Mark handled', () => api.runtime.sendMessage({ ...common, type: 'queue_handled', queueId: item.queue_id, revision: item.revision }).then(reload)), button('Archive', () => api.runtime.sendMessage({ ...common, type: 'queue_archive', queueId: item.queue_id, revision: item.revision }).then(reload)), button('Move up', () => api.runtime.sendMessage({ ...common, type: 'queue_reorder', queueId: item.queue_id, direction: 'up' }).then(reload)), button('Move down', () => api.runtime.sendMessage({ ...common, type: 'queue_reorder', queueId: item.queue_id, direction: 'down' }).then(reload))); queue.append(row);
  }
}
refresh().catch(error => { document.querySelector('#queue').textContent = error.message; });
document.querySelector('#destination').onchange = event => { selectedBindingId = event.target.value; };
document.querySelector('#manual').onclick = () => { const text = window.prompt('Manual message text'); const binding = current?.bindings?.find(item => item.binding_id === selectedBindingId); if (binding && text) api.runtime.sendMessage({ type: 'queue_manual', surface: 'control', bindingId: selectedBindingId, bindingRevision: binding.revision, text }).then(unwrap).then(refresh); };
document.querySelector('#batch').onclick = () => { const binding = current?.bindings?.find(item => item.binding_id === selectedBindingId); if (binding) api.runtime.sendMessage({ type: 'queue_batch', surface: 'control', bindingId: binding.binding_id, bindingRevision: binding.revision, conversationKey: binding.conversation_key }).then(unwrap).then(batch => window.alert(batch.text || 'No eligible queued items')); };
document.querySelector('#binding-form').onsubmit = async event => { event.preventDefault(); const values = Object.fromEntries(new FormData(event.target)); try { const origin = new URL(values.origin); if (!((origin.protocol === 'https:') || (origin.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(origin.hostname))) || origin.pathname !== '/' || origin.username || origin.password) throw new Error('Use an HTTPS origin or http://localhost/127.0.0.1 without a path'); if (api.permissions?.request && !await api.permissions.request({ origins: [`${origin.origin}/*`] })) throw new Error('Origin permission was not granted'); await api.runtime.sendMessage({ type: 'configure_binding', ...values }).then(unwrap); await refresh(); event.target.reset(); } catch (error) { window.alert(error.message); } };
