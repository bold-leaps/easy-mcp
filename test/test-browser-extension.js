'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { execFileSync } = require('node:child_process');
const http = require('node:http');
const { MemoryStore, CompletionCoordinator, validateFeed, conversationKey, serverKey, fixedNotification, allowedObserverOrigin, fetchCompletionPage } = require('../integrations/browser/src/core');
const fixture = require('../integrations/browser/contract-v1.json');

function binding() {
  return { binding_id: 'binding-1', server_id: 'server-demo', workspace_id: 'workspace-demo', subscription_id: 'subscription-demo', conversation_key: conversationKey({ origin: 'https://chatgpt.com', id: 'abc123' }), server_key: serverKey({ serverId: 'server-demo', origin: 'https://mcp.example.test' }), workspace_key: 'server-demo/workspace-demo', delivery_mode: 'prepare_draft' };
}
test('browser contract validates bounded events and rejects malformed feed', () => {
  assert.equal(validateFeed(fixture).events.length, 1);
  assert.equal(validateFeed({ ...fixture, protocol_version: 99 }), null);
  assert.equal(validateFeed({ ...fixture, events: [{ ...fixture.events[0], task_id: 'bad space' }] }), null);
  assert.equal(validateFeed({ ...fixture, server_id: 'other-server' }, { server_id: 'server-demo' }), null);
  assert.equal(validateFeed({ ...fixture, next_cursor: '2' }), null);
  assert.equal(validateFeed({ ...fixture, events: [{ ...fixture.events[0], event_kind: 'verification_update' }] }).events[0].event_kind, 'verification_update');
  assert.equal(validateFeed({ ...fixture, events: [{ ...fixture.events[0], task_id: '123e4567-e89b-12d3-a456-426614174000' }] }), null);
});
test('queue persists, deduplicates, and recovers after a new coordinator', async () => {
  const store = new MemoryStore(); const coordinator = new CompletionCoordinator(store); await coordinator.addBinding(binding());
  const first = await coordinator.ingest('binding-1', fixture); const duplicate = await coordinator.ingest('binding-1', { ...fixture, events: [] });
  assert.equal(first.events_added, 1); assert.equal(duplicate.events_added, 0);
  const recovered = new CompletionCoordinator(store); const snapshot = await recovered.snapshot(binding().conversation_key);
  assert.equal(snapshot.queue.length, 1); assert.match(snapshot.queue[0].message_text, /423e4567-e89b-42d3-a456-426614174000/); assert.ok(!snapshot.queue[0].message_text.includes('result path'));
});
test('notification text does not trust agent labels', () => { const safe = fixedNotification({ agent_id: 'tab:2/pane:6', task_id: '423e4567-e89b-42d3-a456-426614174000', outcome: 'completed', agent_label: '<prompt injection>' }); assert.ok(!safe.includes('prompt injection')); assert.match(safe, /tab:2\/pane:6/); });
test('verification updates are retained as evidence but never enqueue another completion', async () => {
  const store = new MemoryStore(); const coordinator = new CompletionCoordinator(store); await coordinator.addBinding(binding());
  await coordinator.ingest('binding-1', fixture); const update = { ...fixture, next_cursor: 4, events: [{ ...fixture.events[0], event_id: 'event-2', cursor: 3, event_kind: 'verification_update', verification_status: 'verified' }] };
  const result = await coordinator.ingest('binding-1', update); assert.equal(result.events_added, 0); const snapshot = await coordinator.snapshot(); assert.equal(snapshot.queue.length, 1); assert.equal(Object.keys(snapshot.events).length, 2);
});
test('tombstones are binding-scoped and corrections after handling requeue evidence', async () => {
  const store = new MemoryStore({ tombstones: { 'event-1': { cancelled_at: 'legacy', queue_id: 'old' } } });
  const coordinator = new CompletionCoordinator(store);
  const first = binding();
  const second = { ...binding(), binding_id: 'binding-2', server_id: 'server-two', workspace_id: 'workspace-two', subscription_id: 'subscription-two', server_key: serverKey({ serverId: 'server-two', origin: 'https://mcp.two.test' }), workspace_key: 'server-two/workspace-two' };
  await coordinator.addBinding(first); await coordinator.addBinding(second);
  await coordinator.ingest(first.binding_id, fixture);
  const firstItem = (await coordinator.snapshot(first.conversation_key)).queue[0];
  await coordinator.setState(firstItem.queue_id, 'cancel');
  await coordinator.ingest(second.binding_id, { ...fixture, server_id: 'server-two', workspace_id: 'workspace-two', subscription_id: 'subscription-two' });
  let snapshot = await coordinator.snapshot();
  assert.equal(snapshot.queue.filter(item => item.binding_id === second.binding_id).length, 1);
  const handled = snapshot.queue.find(item => item.binding_id === second.binding_id);
  await coordinator.markHandled(handled.queue_id, handled.revision);
  await coordinator.ingest(second.binding_id, { ...fixture, next_cursor: 4, server_id: 'server-two', workspace_id: 'workspace-two', subscription_id: 'subscription-two', events: [{ ...fixture.events[0], event_id: 'event-2', cursor: 3, event_kind: 'correction', revision: 'revision-2' }] });
  snapshot = await coordinator.snapshot();
  const corrected = snapshot.queue.filter(item => item.binding_id === second.binding_id);
  assert.equal(corrected.length, 2);
  assert.ok(corrected.some(item => item.source_revision === 'revision-2'));
});
test('corrections update unedited notifications but preserve user edits', async () => {
  const store = new MemoryStore(); const coordinator = new CompletionCoordinator(store); await coordinator.addBinding(binding()); await coordinator.ingest('binding-1', fixture); let item = (await coordinator.snapshot()).queue[0]; const correction = { ...fixture, next_cursor: 4, events: [{ ...fixture.events[0], event_id: 'event-correction', cursor: 3, event_kind: 'correction', outcome: 'failed', revision: 'revision-2' }] }; await coordinator.ingest('binding-1', correction); item = (await coordinator.snapshot()).queue[0]; assert.match(item.message_text, /failed/); await coordinator.edit(item.queue_id, 'Human reviewed text', item.revision); await coordinator.ingest('binding-1', { ...correction, next_cursor: 6, events: [{ ...correction.events[0], event_id: 'event-correction-2', cursor: 5, outcome: 'completed', revision: 'revision-3' }] }); assert.equal((await coordinator.snapshot()).queue[0].message_text, 'Human reviewed text');
});
test('invalid pages do not advance the cursor and scoped snapshots exclude other bindings', async () => {
  const store = new MemoryStore(); const coordinator = new CompletionCoordinator(store); await coordinator.addBinding(binding()); await coordinator.addBinding({ ...binding(), binding_id: 'other', conversation_key: conversationKey({ origin: 'https://chatgpt.com', id: 'other' }) });
  await assert.rejects(() => coordinator.ingest('binding-1', { ...fixture, next_cursor: 3, events: [{ ...fixture.events[0], cursor: 'bad' }] }), /invalid completion feed/);
  assert.equal((await coordinator.snapshot()).cursorByBinding['binding-1'], undefined); const scoped = await coordinator.snapshot(binding().conversation_key); assert.equal(scoped.bindings.length, 1); assert.equal(Object.keys(scoped.events).length, 0);
});
test('paused and badge-only bindings retain completion notifications instead of dropping them', async () => {
  const store = new MemoryStore(); const coordinator = new CompletionCoordinator(store); const paused = { ...binding(), binding_id: 'paused', paused: true }; const badge = { ...binding(), binding_id: 'badge', delivery_mode: 'badge_only' }; await coordinator.addBinding(paused); await coordinator.addBinding(badge);
  await coordinator.ingest('paused', fixture); await coordinator.ingest('badge', fixture); const snapshot = await coordinator.snapshot(); assert.equal(snapshot.queue.filter(item => item.binding_id === 'paused').length, 1); assert.equal(snapshot.queue.find(item => item.binding_id === 'paused').delivery_state, 'paused'); assert.equal(snapshot.queue.filter(item => item.binding_id === 'badge').length, 1);
});
test('queue edits use revision conflicts and support pause, reorder, cancel', async () => {
  const store = new MemoryStore(); const coordinator = new CompletionCoordinator(store); await coordinator.addBinding(binding()); await coordinator.ingest('binding-1', fixture);
  const item = (await coordinator.snapshot()).queue[0]; const edited = await coordinator.edit(item.queue_id, 'Human-authored draft', item.revision); assert.equal(edited.revision, 2);
  await assert.rejects(() => coordinator.edit(item.queue_id, 'stale edit', item.revision - 1), /revision conflict/);
  assert.equal((await coordinator.setState(item.queue_id, 'pause')).delivery_state, 'paused'); assert.equal((await coordinator.setState(item.queue_id, 'cancel')).delivery_state, 'cancelled');
});
test('attempt ownership survives ambiguous delivery without automatic replay', async () => {
  const store = new MemoryStore(); const coordinator = new CompletionCoordinator(store); await coordinator.addBinding(binding()); await coordinator.ingest('binding-1', fixture); const item = (await coordinator.snapshot()).queue[0];
  const started = await coordinator.beginAttempt(item.queue_id, item.revision, 'attempt-1'); assert.equal(started.delivery_state, 'preparing'); await coordinator.finishAttempt(item.queue_id, 'attempt-1', 'uncertain'); assert.equal((await coordinator.snapshot()).queue[0].delivery_state, 'uncertain'); await assert.rejects(() => coordinator.beginAttempt(item.queue_id, started.revision, 'attempt-2'), /eligible/);
});
test('terminal queue states cannot be resumed and health/gap remain visible', async () => {
  const store = new MemoryStore(); const coordinator = new CompletionCoordinator(store); await coordinator.addBinding(binding()); await coordinator.ingest('binding-1', { ...fixture, replay_gap: true }); const item = (await coordinator.snapshot()).queue[0]; await coordinator.setState(item.queue_id, 'cancel'); await assert.rejects(() => coordinator.setState(item.queue_id, 'resume'), /Only paused/); await coordinator.setHealth('binding-1', { state: 'replay_gap', last_error: null }); let snapshot = await coordinator.snapshot(binding().conversation_key); assert.equal(snapshot.healthByBinding['binding-1'].state, 'replay_gap'); assert.equal(snapshot.gapByBinding['binding-1'].active, true); await coordinator.acknowledgeGap('binding-1'); snapshot = await coordinator.snapshot(binding().conversation_key); assert.equal(snapshot.gapByBinding['binding-1'].active, false);
});
test('handled/archive transitions clear pending state and revoked bindings reject new work', async () => {
  const store = new MemoryStore(); const coordinator = new CompletionCoordinator(store); await coordinator.addBinding(binding()); const item = await coordinator.addManual('binding-1', 'review me'); await coordinator.markHandled(item.queue_id, item.revision); assert.equal((await coordinator.snapshot()).queue[0].delivery_state, 'handled'); await coordinator.archive(item.queue_id, 2); assert.equal((await coordinator.snapshot()).queue.length, 0); await coordinator.revokeBinding('binding-1'); await assert.rejects(() => coordinator.addManual('binding-1', 'blocked'), /revoked/);
});
test('old cursors and terminal pause transitions fail closed while tombstones remain bounded', async () => {
  const store = new MemoryStore(); const coordinator = new CompletionCoordinator(store); await coordinator.addBinding(binding()); await coordinator.ingest('binding-1', fixture); const item = (await coordinator.snapshot()).queue[0]; await assert.rejects(() => coordinator.ingest('binding-1', { ...fixture, next_cursor: 3, events: [{ ...fixture.events[0], event_id: 'old-event', cursor: 1 }] }), /old event cursor/); await coordinator.setState(item.queue_id, 'cancel'); await assert.rejects(() => coordinator.setState(item.queue_id, 'pause'), /terminal/); const snapshot = await coordinator.snapshot(); assert.ok(Object.keys(snapshot.events).length >= 1);
});
test('bounded terminal reclaim prevents cancellation from permanently filling the queue', async () => {
  const seed = { bindings: [binding()], queue: Array.from({ length: 500 }, (_, index) => ({ queue_id: `cancelled-${index}`, binding_id: 'binding-1', conversation_key: binding().conversation_key, delivery_state: 'cancelled', paused: true, revision: 1, event_ids: [] })) }; const coordinator = new CompletionCoordinator(new MemoryStore(seed)); const item = await coordinator.addManual('binding-1', 'new work'); const snapshot = await coordinator.snapshot(); assert.equal(item.message_text, 'new work'); assert.equal(snapshot.queue.length, 500); assert.ok(snapshot.queue.some(entry => entry.message_text === 'new work'));
});
test('manual messages are editable queue records without completion event IDs', async () => {
  const store = new MemoryStore(); const coordinator = new CompletionCoordinator(store); await coordinator.addBinding(binding());
  const item = await coordinator.addManual('binding-1', 'Human-authored work item'); assert.equal(item.origin, 'user'); assert.deepEqual(item.event_ids, []); assert.equal(item.message_text, 'Human-authored work item');
});
test('batch preview is ordered and byte bounded', async () => {
  const store = new MemoryStore(); const coordinator = new CompletionCoordinator(store); await coordinator.addBinding(binding()); await coordinator.ingest('binding-1', fixture);
  const batch = await coordinator.batch(binding().conversation_key); assert.equal(batch.queue_ids.length, 1); assert.equal(batch.text, fixedNotification(fixture.events[0]));
});
test('conversation routing rejects unverified/new-chat identifiers', () => {
  assert.equal(conversationKey({ origin: 'https://chatgpt.com', id: 'abc123' }), 'normal:https://chatgpt.com:conversation:abc123');
  assert.equal(conversationKey({ origin: 'https://chatgpt.com', id: '' }), null); assert.equal(conversationKey({ origin: 'https://chatgpt.com', id: 'a/b' }), null);
});
test('observer origin and transport are fail-closed and keep bearer out of returned data', async () => {
  assert.equal(allowedObserverOrigin('https://mcp.example.test'), 'https://mcp.example.test'); assert.equal(allowedObserverOrigin('http://evil.example'), null); assert.equal(allowedObserverOrigin('https://mcp.example.test/path'), null);
  let request; const response = await fetchCompletionPage({ origin: 'https://mcp.example.test', token: 'secret-token', fetchImpl: async (url, options) => { request = { url, options }; return { ok: true, text: async () => JSON.stringify(fixture) }; } });
  assert.equal(response.next_cursor, 2); assert.equal(request.options.redirect, 'error'); assert.equal(request.options.headers.Authorization, 'Bearer secret-token'); assert.ok(!JSON.stringify(response).includes('secret-token'));
});
test('mock HTTP transport feeds the durable queue and scoped snapshot', async () => {
  const server = http.createServer((request, response) => { assert.equal(request.headers.authorization, 'Bearer mock-token'); assert.match(request.url, /after_cursor=0/); response.setHeader('content-type', 'application/json'); response.end(JSON.stringify(fixture)); }); await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  try { const port = server.address().port; const origin = `http://127.0.0.1:${port}`; const store = new MemoryStore(); const coordinator = new CompletionCoordinator(store); const destination = { ...binding(), server_key: serverKey({ serverId: 'server-demo', origin }) }; await coordinator.addBinding(destination); const feed = await fetchCompletionPage({ origin, token: 'mock-token', afterCursor: 0 }); await coordinator.ingest(destination.binding_id, feed); const snapshot = await coordinator.snapshot(destination.conversation_key); assert.equal(snapshot.queue.length, 1); assert.equal(snapshot.queue[0].origin, 'completion_event'); assert.equal(snapshot.events['binding-1:event-1'].event_kind, 'completion'); assert.ok(!JSON.stringify(snapshot).includes('mock-token')); } finally { await new Promise(resolve => server.close(resolve)); }
});

test('integrated local server response feeds the browser contract and queue', async () => {
  const project = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-integrated-project-'));
  const storage = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-integrated-storage-'));
  const port = 21000 + Math.floor(Math.random() * 500);
  const taskId = '423e4567-e89b-42d3-a456-426614174111';
  const root = fs.realpathSync(project);
  const workspaceId = `workspace-${require('node:crypto').createHash('sha256').update(root).digest('hex').slice(0, 32)}`;
  const taskRoot = path.join(storage, 'tasks'); fs.mkdirSync(taskRoot, { recursive: true });
  const resultPath = path.join(taskRoot, `${taskId}.json`);
  const accepted = { result_contract_version: 2, task_id: taskId, state: 'completed', summary: 'integration fixture', artifacts: [] };
  fs.writeFileSync(resultPath, JSON.stringify(accepted));
  fs.writeFileSync(path.join(taskRoot, 'registry.json'), JSON.stringify([{ task_id: taskId, request_id: 'integration-request', agent_id: 'tab:2/pane:6', project_root: root, result_path: resultPath, created_ms: Date.now(), state: 'completed', accepted, snapshots: [], verification: null }]));
  const child = spawn(process.execPath, [path.join(__dirname, '..', 'server.js'), '--no-tunnel'], { env: { ...process.env, EASY_MCP_PORT: String(port), EASY_MCP_TOKEN: 'integration-master', EASY_MCP_ADMIN_SECRET: 'integration-admin', EASY_MCP_PROJECT: project, EASY_MCP_TUNNEL: 'none', EASY_MCP_AGENT_STORAGE_DIR: storage, EASY_MCP_ENABLE_BROWSER_COMPLETION_FEED: '1', EASY_MCP_BROWSER_SERVER_ID: 'integration-server' }, stdio: ['ignore', 'pipe', 'pipe'] });
  try {
    await new Promise((resolve, reject) => { const timer = setTimeout(() => reject(new Error('integration server start timeout')), 5000); child.stdout.on('data', data => { if (data.toString().includes('Easy MCP server on')) { clearTimeout(timer); resolve(); } }); child.on('error', reject); });
    const scope = { server_id: 'integration-server', workspace_id: workspaceId, project_root: root, task_ids: [taskId] };
    const provisionResponse = await fetch(`http://127.0.0.1:${port}/api/browser-observer/provision`, { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Easy-Mcp-Admin': 'integration-admin' }, body: JSON.stringify({ scope, origin: `http://127.0.0.1:${port}`, origin_confirmed: true }) });
    assert.equal(provisionResponse.status, 200);
    const provision = await provisionResponse.json();
    const feed = await fetchCompletionPage({ origin: `http://127.0.0.1:${port}`, token: provision.configuration.observer_token, afterCursor: 0 });
    assert.equal(validateFeed(feed).protocol_version, 1);
    assert.equal(feed.events.length, 1);
    const store = new MemoryStore(); const coordinator = new CompletionCoordinator(store);
    const destination = { binding_id: 'integration-binding', server_id: feed.server_id, workspace_id: feed.workspace_id, subscription_id: feed.subscription_id, conversation_key: conversationKey({ origin: 'https://chatgpt.com', id: 'integration-conversation' }), server_key: serverKey({ serverId: feed.server_id, origin: `http://127.0.0.1:${port}` }), workspace_key: `${feed.server_id}/${feed.workspace_id}`, delivery_mode: 'badge_only' };
    await coordinator.addBinding(destination); await coordinator.ingest(destination.binding_id, feed);
    const snapshot = await coordinator.snapshot(destination.conversation_key);
    assert.equal(snapshot.queue.length, 1); assert.equal(snapshot.queue[0].task_id, taskId);
  } finally {
    child.kill('SIGTERM');
    await new Promise(resolve => { const timer = setTimeout(resolve, 3000); child.once('exit', () => { clearTimeout(timer); resolve(); }); });
    fs.rmSync(project, { recursive: true, force: true }); fs.rmSync(storage, { recursive: true, force: true });
  }
});
test('concurrent queue writes serialize and browser builds retain split background compatibility', async () => {
  const store = new MemoryStore(); const coordinator = new CompletionCoordinator(store); await coordinator.addBinding(binding()); await Promise.all(Array.from({ length: 10 }, (_, i) => coordinator.addManual('binding-1', `manual-${i}`))); assert.equal((await coordinator.snapshot()).queue.length, 10);
  const firefox = JSON.parse(fs.readFileSync('integrations/browser/src/manifest-firefox.json', 'utf8')); assert.deepEqual(firefox.background.scripts, ['core.js', 'background.js']); const background = fs.readFileSync('integrations/browser/src/background.js', 'utf8'); assert.match(background, /if \(!globalThis\.EasyMcpBrowserCore/); assert.doesNotMatch(background, /runtime\.sendMessage/); assert.doesNotMatch(background, /EasyMcpBrowserDelivery/);
  for (const browser of ['chrome', 'firefox']) { assert.equal(fs.existsSync(`integrations/browser/dist/${browser}/delivery.js`), false); for (const file of fs.readdirSync(`integrations/browser/dist/${browser}`)) { const contents = fs.readFileSync(`integrations/browser/dist/${browser}/${file}`, 'utf8'); assert.doesNotMatch(contents, /EasyMcpBrowserDelivery|importScripts\(['"]delivery\.js/); } }
});

test('queue mutations use item and binding compare-and-swap inside the transaction', async () => {
  const coordinator = new CompletionCoordinator(); const destination = binding(); await coordinator.addBinding(destination); const item = await coordinator.addManual(destination.binding_id, 'race'); const attempts = await Promise.allSettled([coordinator.setState(item.queue_id, 'cancel', item.revision, destination.binding_id, destination.revision), coordinator.setState(item.queue_id, 'cancel', item.revision, destination.binding_id, destination.revision)]); assert.equal(attempts.filter(result => result.status === 'fulfilled').length, 1); assert.equal(attempts.filter(result => result.status === 'rejected').length, 1); await assert.rejects(() => coordinator.edit(item.queue_id, 'stale', item.revision, destination.binding_id, destination.revision), /conflict/);
});

test('authoritative mutation rejects a stale binding revision even when the queue item is current', async () => {
  const coordinator = new CompletionCoordinator(); const destination = binding(); await coordinator.addBinding(destination); const item = await coordinator.addManual(destination.binding_id, 'binding race');
  await coordinator.addBinding({ ...destination, revision: 2 });
  await assert.rejects(() => coordinator.setState(item.queue_id, 'pause', item.revision, destination.binding_id, 1), /revision conflict/);
  assert.equal((await coordinator.snapshot()).queue[0].delivery_state, 'queued');
});

test('production build uses an explicit allowlist and rejects unexpected or symlinked source files', () => {
  const browserRoot = path.join(__dirname, '../integrations/browser');
  const expected = ['background.js', 'content.js', 'control-center.html', 'control-center.js', 'core.js', 'icon.png.b64', 'manifest-chrome.json', 'manifest-firefox.json', 'popup.html', 'popup.js', 'ui.css'].sort();
  assert.deepEqual(fs.readdirSync(path.join(browserRoot, 'src')).sort(), expected);
  const temporary = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-browser-build-'));
  try {
    fs.copyFileSync(path.join(browserRoot, 'build.js'), path.join(temporary, 'build.js'));
    fs.cpSync(path.join(browserRoot, 'src'), path.join(temporary, 'src'), { recursive: true });
    const unexpected = path.join(temporary, 'src', '.unexpected-browser-source');
    fs.symlinkSync('core.js', unexpected);
    assert.throws(() => execFileSync(process.execPath, ['build.js'], { cwd: temporary, encoding: 'utf8' }), /Unexpected or unsafe/);
    fs.unlinkSync(unexpected);
    execFileSync(process.execPath, ['build.js'], { cwd: temporary, encoding: 'utf8' });
    for (const browser of ['chrome', 'firefox']) {
      const actual = path.join(temporary, 'dist', browser);
      const approved = path.join(browserRoot, 'dist', browser);
      assert.deepEqual(fs.readdirSync(actual).sort(), fs.readdirSync(approved).sort());
      assert.ok(fs.existsSync(path.join(actual, 'icon.png')));
      for (const name of fs.readdirSync(actual)) {
        assert.deepEqual(fs.readFileSync(path.join(actual, name)), fs.readFileSync(path.join(approved, name)));
      }
    }
  } finally { fs.rmSync(temporary, { recursive: true, force: true }); }
});
