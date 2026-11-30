'use strict';
const api = globalThis.browser || globalThis.chrome;
function render(data) {
  const scope = document.querySelector('#scope'); const queue = document.querySelector('#queue');
  if (!data?.supported) { scope.textContent = 'This popup is scoped to the active ChatGPT conversation. No verified conversation is active.'; queue.textContent = ''; return; }
  scope.textContent = `Current conversation: ${data.conversationKey}`;
  queue.innerHTML = '';
  for (const item of data.snapshot.queue || []) { const row = document.createElement('article'); row.textContent = `${item.delivery_state}: ${item.message_text}`; queue.append(row); }
}
api.tabs.query({ active: true, currentWindow: true }).then(tabs => api.runtime.sendMessage({ type: 'popup_snapshot', tabId: tabs[0]?.id })).then(render).catch(() => render({ supported: false }));
document.querySelector('#control').onclick = () => api.runtime.sendMessage({ type: 'open_control_center' });
