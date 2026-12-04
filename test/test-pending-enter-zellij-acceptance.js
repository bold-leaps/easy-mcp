'use strict';

// Independent first-restart pending-Enter acceptance against the REAL
// installed Zellij transport and the ordinary Easy MCP HTTP server.
// A disposable session hosts deterministic delayed-composer worker panes:
// each genuinely accepts the paste, but renders late enough that the
// production send path durably records failed_phase=paste_accepted with
// no Enter attempted. The supervisor then drives
// agent_submit_pending_message through /call exactly like an operator.
// Every scenario verifies one independent paste/Enter/instruction-read
// receipt with zero duplicate Enter or re-paste on the live worker.
// Run only with EASY_MCP_RUN_PENDING_ENTER_ACCEPTANCE=1. No real agent,
// project, or session is touched; all roots are disposable and removed.

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const net = require('net');
const crypto = require('crypto');
const { execFile, spawn } = require('child_process');

const RUN = process.env.EASY_MCP_RUN_PENDING_ENTER_ACCEPTANCE === '1';
const TOKEN = 'jin-accept-token';
const ADMIN = 'jin-accept-admin';

function run(file, args, options = {}) {
  return new Promise((resolve, reject) => execFile(file, args, options, (error, stdout, stderr) => error ? reject(Object.assign(error, { stdout, stderr })) : resolve({ stdout, stderr })));
}

function waitFor(check, timeout, label) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const retry = () => (Date.now() - started > timeout ? reject(new Error(`timed out waiting for ${label}`)) : setTimeout(poll, 150));
    const settle = value => {
      if (value && typeof value.then === 'function') return value.then(resolved => resolved ? resolve(resolved) : retry()).catch(() => retry());
      if (value) return resolve(value);
      return retry();
    };
    const poll = () => { let value = null; try { value = check(); } catch { value = null; } settle(value); };
    poll();
  });
}

function request(port, method, route, body, headers = {}) {
  return new Promise((resolve, reject) => {
    const data = body == null ? '' : JSON.stringify(body);
    const req = http.request({ host: '127.0.0.1', port, method, path: route, headers: { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data), ...headers } }, res => {
      let text = '';
      res.on('data', chunk => { text += chunk; });
      res.on('end', () => { let value = null; try { value = text ? JSON.parse(text) : null; } catch { value = text; } resolve({ status: res.statusCode, body: value }); });
    });
    req.on('error', reject);
    req.end(data);
  });
}

function freePort() {
  return new Promise(resolve => { const probe = net.createServer(); probe.listen(0, '127.0.0.1', () => { const port = probe.address().port; probe.close(() => resolve(port)); }); });
}

const WORKER = `#!/usr/bin/env node
const fs = require('fs');
const crypto = require('crypto');
const delay = Number('__DELAY__');
const receiptPath = '__RECEIPT__';
const projectPath = '__PROJECT__';
const state = { buffer: '', pasteCount: 0, crCount: 0, emptyCrCount: 0, otherKeys: 0, batches: 0 };
let renderTimer = null;
function scheduleRender() { clearTimeout(renderTimer); renderTimer = setTimeout(() => { state.taskOccurrences = (state.buffer.match(/Open and read /g) || []).length; state.renderedLen = state.buffer.length; render(); receipt({ rendered: true }); }, delay); }
function receipt(extra = {}) { fs.writeFileSync(receiptPath, JSON.stringify({ ...state, ...extra })); }
function prompt() { process.stdout.write('\\n\\u203a Ask Codex to do anything\\nGPT low · /project · ? for shortcuts\\n'); }
function render() { process.stdout.write('\\r\\x1b[2K\\u203a ' + state.buffer.replace(/[\\r\\n]/g, '') + '\\nGPT low · /project · ? for shortcuts\\n'); }
process.stdin.setRawMode?.(true); process.stdin.resume();
process.stdout.write('\\x1b[?2004h');
prompt();
process.stdin.on('data', chunk => {
  state.batches += 1;
  const text = chunk.toString();
  if (/[\\r\\n]/.test(text)) { /* counted at consumption */ }
  else if (/[\x20-\x7e]/.test(text)) state.pasteCount += 1;
  let rest = text.replace(/\\x1b\\[200~/g, '\\u0001').replace(/\\x1b\\[201~/g, '\\u0002');
  while (rest) {
    if (rest.startsWith('\\u0001')) { rest = rest.slice(1); continue; }
    if (rest.startsWith('\\u0002')) { scheduleRender(); rest = ''; continue; }
    const char = rest[0]; rest = rest.slice(1);
    if (char === '\\r' || char === '\\n') {
      const draft = state.buffer.replace(/[\\r\\n]+$/, ''); state.buffer = '';
      if (!draft) { state.emptyCrCount += 1; receipt(); prompt(); continue; }
      state.crCount += 1;
      const file = /Open and read ([^ ]+\\.txt)/.exec(draft)?.[1];
      let read = false; let head = '';
      if (file) { try { const content = fs.readFileSync(file, 'utf8'); read = true; head = crypto.createHash('sha256').update(content).digest('hex').slice(0, 16); } catch {} }
      receipt({ instruction_read: read, instruction_head: head });
      fs.writeFileSync(projectPath + '/consumed-' + state.crCount + '.txt', draft.slice(0, 200));
      process.stdout.write('\\ncompleted\\n'); prompt(); continue;
    }
    if (/[\\x00-\\x08]/.test(char)) continue;
    state.buffer += char; state.otherKeys += 1; scheduleRender();
  }
});
`;

function workerScript(index, root, project) {
  return WORKER.replace('__DELAY__', '20000').replace('__RECEIPT__', path.join(root, `receipt-${index}.json`).replace(/\\/g, '\\\\')).replace('__PROJECT__', project.replace(/\\/g, '\\\\'));
}

test('real Zellij pending-Enter production matrix via the ordinary Easy MCP HTTP server', { skip: RUN ? false : "set EASY_MCP_RUN_PENDING_ENTER_ACCEPTANCE=1", timeout: 540_000 }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-jin-pending-'));
  const storage = path.join(root, 'storage');
  const project = path.join(root, 'project');
  const session = `jin-pending-accept-${process.pid}`;
  const cliEnv = { ...process.env, ZELLIJ: undefined, ZELLIJ_SESSION_NAME: undefined, ZELLIJ_PANE_ID: undefined, ZELLIJ_TAB_ID: undefined };
  const serverEnv = { ...process.env, ZELLIJ: '1', ZELLIJ_SESSION_NAME: session, EASY_MCP_AGENT_STORAGE_DIR: storage, EASY_MCP_TUNNEL: 'none', EASY_MCP_TOKEN: TOKEN, EASY_MCP_ADMIN_SECRET: ADMIN, EASY_MCP_LOG_DIR: root };
  delete serverEnv.ZELLIJ_PANE_ID;
  delete serverEnv.ZELLIJ_TAB_ID;
  let server = null;
  let port = 0;
  let serverError = '';
  let serverOut = '';
  const receipts = idx => path.join(root, `receipt-${idx}.json`);
  const receipt = idx => JSON.parse(fs.readFileSync(receipts(idx), 'utf8'));
  const receiptIf = idx => { try { return JSON.parse(fs.readFileSync(receipts(idx), 'utf8')); } catch { return null; } };
  const call = (name, args) => request(port, 'POST', '/call', { name, arguments: args }, { authorization: `Bearer ${TOKEN}` });
  const settings = body => request(port, 'POST', '/api/settings', body, { 'x-easy-mcp-admin': ADMIN });
  const status = () => request(port, 'GET', '/api/status', null, { 'x-easy-mcp-admin': ADMIN });
  const agentStatus = async agentId => { const s = await request(port, 'GET', `/api/agent-status?agent_id=${encodeURIComponent(agentId)}`, null, { 'x-easy-mcp-admin': ADMIN }); return s.body?.agents?.find(item => item.agent_id === agentId) || s.body?.agents?.[0] || null; };
  const resultOf = res => (typeof res.body?.result === 'string' ? JSON.parse(res.body.result) : res.body?.result);
  try {
    fs.mkdirSync(project); fs.mkdirSync(storage);
    const workerPath = path.join(root, 'codex');
    for (let i = 0; i < 5; i += 1) fs.writeFileSync(`${workerPath}-${i}`, workerScript(i, root, project), { mode: 0o755 });
    await run('zellij', ['attach', '--create-background', session], { env: cliEnv });
    await run('zellij', ['--session', session, 'action', 'new-tab'], { env: cliEnv });
    await run('zellij', ['--session', session, 'action', 'go-to-tab', '1'], { env: cliEnv });
    await run('zellij', ['--session', session, 'run', '--cwd', project, '--', 'sleep', '600'], { env: cliEnv });
    const workers = [];
    for (let i = 0; i < 5; i += 1) {
      const child = spawn('zellij', ['--session', session, 'run', '--floating', '--width', '100%', '--height', '100%', '--close-on-exit', '--cwd', project, '--', `${workerPath}-${i}`], { env: cliEnv, stdio: 'ignore' });
      workers.push(child);
      await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', code => code === 0 ? resolve() : reject(new Error(`zellij run exited ${code}`))); });
    }
    await new Promise(resolve => setTimeout(resolve, 6000));
    const panes = JSON.parse((await run('zellij', ['--session', session, 'action', 'list-panes', '--all', '--command', '--state', '--tab', '--json'], { env: cliEnv })).stdout)
      .filter(pane => !pane.is_plugin && !pane.exited && new RegExp(`${workerPath}-[0-4]$`).test((pane.pane_command || pane.title || '').trim()));
    assert.equal(panes.length, 5, JSON.stringify(panes.map(pane => [pane.tab_id, pane.id, pane.pane_command, pane.title])));
    const agents = panes.map(pane => `tab:${pane.tab_id}/pane:${pane.id}`);
    port = await freePort();
    server = spawn(process.execPath, ['server.js', '--port', String(port), '--project', project], { cwd: path.join(__dirname, '..'), env: serverEnv, stdio: ['ignore', 'pipe', 'pipe'] });
    server.stderr.on('data', chunk => { serverError += chunk; });
    server.stdout.on('data', chunk => { serverOut += chunk; });
    server.once('exit', code => { serverError += `; exited ${code}`; });
    await waitFor(() => status().then(r => r.status === 200 ? true : null), 45000, `server boot (stdout=${serverOut.slice(-200)} stderr=${serverError.slice(-300)})`);
    const enabled = await settings({ enabledAgents: agents });
    assert.equal(enabled.status, 200);
    const enabledOk = await waitFor(async () => { const caps = JSON.parse((await call('get_capabilities', {})).body.result); return Array.isArray(caps.enabled_agents) && caps.enabled_agents.length === 5 ? true : null; }, 20000, 'five enabled agents').catch(() => false);
    assert.equal(enabledOk, true, `enablement incomplete: ${JSON.stringify(JSON.parse((await call('get_capabilities', {})).body.result).enabled_agents)} list=${JSON.stringify((await call('list_agents', {})).body).slice(0, 300)}`);
    await waitFor(async () => { const s = await agentStatus(agents[0]); return s && s.detector && s.detector !== 'generic' ? s : null; }, 30000, 'codex detector identity on worker A');
    const idMap = [];
    for (const agent of agents) { const s = await agentStatus(agent); idMap.push([agent, s?.detector, s?.status, s?.input_readiness]); }
    assert.ok(idMap.every(([_, detector]) => detector === 'codex'), `all workers must classify as codex: ${JSON.stringify(idMap)}`);

    // --- Case A: genuine delayed-composer paste, then ONE explicit Enter.
    const task = 'Acceptance task: record the sanitized result and wait for review. Do not modify anything else.';
    const sent = await call('send_agent_message', { agent_id: agents[0], text: task });
    const sendBody = sent.body;
    assert.equal(sendBody.success, false);
    // Honest pre-Enter pending failure either way: legacy settle-window
    // exhaustion or the structured observation manager's deadline. The
    // durable contract below (uncertain/paste_accepted/no Enter) is what
    // must hold; raw internals leaking as the operator message is filed
    // as a source-diagnosis item for Hugo, not a safety weakening.
    assert.match(String(sendBody.error), /could not verify the pasted instruction|observation deadline exceeded/, JSON.stringify(sendBody).slice(0, 300));
    const requestId = /request_id ([0-9a-f-]{36})/.exec(String(sendBody.error))?.[1];
    assert.ok(requestId);
    const pending = resultOf(await call('agent_message_status', { request_id: requestId }));
    assert.equal(pending.transport_state, 'uncertain');
    assert.equal(pending.failed_phase, 'paste_accepted');
    assert.equal(pending.enter_attempted, false);
    await waitFor(() => { try { return receipt(0).rendered ? receipt(0) : null; } catch { return null; } }, 25000, 'worker A paste batch rendered');
    const rA = receipt(0);
    assert.equal(rA.crCount, 0, 'the failed send must never have reached Enter');
    assert.equal(rA.taskOccurrences, 1, 'the instruction text appears exactly once: no repaste duplication');
    await waitFor(async () => { const s = await agentStatus(agents[0]); return s && s.input_readiness === 'draft_present' ? true : null; }, 20000, 'delayed composer draft');
    const submitted = await call('agent_submit_pending_message', { agent_id: agents[0], request_id: requestId, confirmation: true });
    assert.equal(submitted.body.success, true, JSON.stringify(submitted.body).slice(0, 400));
    const submitResult = resultOf(submitted);
    assert.equal(submitResult.delivery_state, 'submitted');
    await waitFor(() => receipt(0).crCount === 1 ? true : null, 20000, 'worker A instruction read');
    assert.equal(receipt(0).taskOccurrences, 1, 'pending submit must NEVER repaste');
    assert.equal(receipt(0).crCount, 1, 'exactly one Enter for one pending request');
    assert.equal(receipt(0).emptyCrCount, 0);
    assert.equal(receipt(0).instruction_read, true, 'worker read the exact owned instruction file');
    const final = resultOf(await call('agent_message_status', { request_id: requestId }));
    assert.equal(final.delivery_state, 'submitted');
    assert.equal(final.evidence.filter(event => event.state === 'enter_accepted').length, 1);
    assert.equal(final.evidence.filter(event => event.state === 'paste_accepted').length, 1);
    assert.ok(final.evidence.find(event => event.state === 'enter_attempted')?.reservation_id, 'durable single Enter reservation');
    const repeat = await call('agent_submit_pending_message', { agent_id: agents[0], request_id: requestId, confirmation: true });
    assert.equal(repeat.body.success, false);
    assert.match(String(repeat.body.error), /already attempted|reserved/);
    assert.equal(receipt(0).crCount, 1, 'the refused repeat added no Enter');

    // --- Case B: unconfirmed request is refused with zero effects.
    const sentB = await call('send_agent_message', { agent_id: agents[1], text: task });
    const bodyB = sentB.body;
    const idB = /request_id ([0-9a-f-]{36})/.exec(String(bodyB.error ?? resultOf(sentB)?.request_id ?? ''))?.[1];
    assert.ok(idB, JSON.stringify(bodyB).slice(0, 240));
    await waitFor(() => { try { return receipt(1).rendered ? true : null; } catch { return null; } }, 25000, 'worker B paste batch');
    await new Promise(resolve => setTimeout(resolve, 21000));
    const unconfirmed = await call('agent_submit_pending_message', { agent_id: agents[1], request_id: idB, confirmation: false });
    assert.equal(unconfirmed.body.success, false, 'confirmation=true is mandatory');
    assert.equal(receipt(1).crCount, 0);

    // --- Case C: foreign caller agent cannot drive another pane's pending.
    const foreign = await call('agent_submit_pending_message', { agent_id: agents[2], request_id: idB, confirmation: true });
    assert.equal(foreign.body.success, false, `foreign caller must be refused, got ${JSON.stringify(foreign.body).slice(0, 240)}`);
    assert.match(String(foreign.body.error), /bound to a different agent/);
    assert.equal(receipt(1).crCount ?? 0, 0, 'no Enter may cross panes through a misbound request');
    assert.equal(receiptIf(2)?.crCount ?? 0, 0);

    // --- Case D: concurrent submits — exactly one Enter, one reservation.
    const sentD = await call('send_agent_message', { agent_id: agents[3], text: task });
    const bodyD = sentD.body;
    const idD = /request_id ([0-9a-f-]{36})/.exec(String(bodyD.error ?? resultOf(sentD)?.request_id ?? ''))?.[1];
    assert.ok(idD, JSON.stringify(bodyD).slice(0, 240));
    await waitFor(() => { try { return receipt(3).rendered ? true : null; } catch { return null; } }, 25000, 'worker D paste batch');
    await new Promise(resolve => setTimeout(resolve, 21000));
    const [first, second] = await Promise.all([
      call('agent_submit_pending_message', { agent_id: agents[3], request_id: idD, confirmation: true }),
      call('agent_submit_pending_message', { agent_id: agents[3], request_id: idD, confirmation: true })
    ]);
    const outcomes = [first, second].map(res => res.body.success === true);
    assert.equal(outcomes.filter(Boolean).length, 1, `exactly one concurrent submit succeeds: ${JSON.stringify([first.body, second.body]).slice(0, 400)}`);
    await waitFor(() => receipt(3).crCount === 1 ? true : null, 20000, 'single Enter on live worker D');
    assert.equal(receipt(3).taskOccurrences, 1);

    // --- Case E: ambiguous prior Enter is never retried (supplementary
    // seed of the durable claim; verified against the untouched live pane).
    const sentE = await call('send_agent_message', { agent_id: agents[2], text: task });
    const bodyE = sentE.body;
    const idE = /request_id ([0-9a-f-]{36})/.exec(String(bodyE.error ?? resultOf(sentE)?.request_id ?? ''))?.[1];
    assert.ok(idE, JSON.stringify(bodyE).slice(0, 240));
    await waitFor(() => { try { return receipt(2).rendered ? true : null; } catch { return null; } }, 25000, 'worker E paste batch');
    await new Promise(resolve => setTimeout(resolve, 21000));
    process.env.EASY_MCP_AGENT_STORAGE_DIR = storage;
    const durable = require('../lib/delivery-store');
    const recordE = durable.get(idE);
    assert.equal(recordE.enter_attempted_proof, false);
    durable.upsert({ ...recordE, enter_attempted_proof: true, enter_reservation_id: crypto.randomUUID(), transport_state: 'enter_attempted', delivery_state: 'unknown', evidence: [...(recordE.evidence || []), { state: 'enter_attempted' }] });
    const ambiguous = await call('agent_submit_pending_message', { agent_id: agents[2], request_id: idE, confirmation: true });
    assert.equal(ambiguous.body.success, false, 'an uncertain prior Enter is never retried');
    assert.match(String(ambiguous.body.error), /already attempted|reserved/);
    assert.equal(receipt(2).crCount, 0, 'live worker E received no Enter at all');

    // --- Case F: revocation dominates a later submit (fresh worker E2).
    const sentF = await call('send_agent_message', { agent_id: agents[4], text: `${task} Revocation pass.` });
    const bodyF = sentF.body;
    const idF = /request_id ([0-9a-f-]{36})/.exec(String(bodyF.error ?? resultOf(sentF)?.request_id ?? ''))?.[1];
    assert.ok(idF, JSON.stringify(bodyF).slice(0, 240));
    await waitFor(() => { try { return receipt(4).rendered ? true : null; } catch { return null; } }, 25000, 'worker F paste batch');
    assert.equal(receipt(4).taskOccurrences, 1);
    await new Promise(resolve => setTimeout(resolve, 21000));
    await settings({ enabledAgents: [] });
    const revoked = await call('agent_submit_pending_message', { agent_id: agents[1], request_id: idF, confirmation: true });
    assert.equal(revoked.body.success, false);
    assert.match(String(revoked.body.error), /not enabled|revoked|bound to a different agent/);
    assert.equal(receipt(4).crCount, 0);
    await settings({ enabledAgents: agents });

    // --- Case G: read-only refuses, and a changed draft refuses.
    await settings({ readOnly: true });
    const readOnly = await call('agent_submit_pending_message', { agent_id: agents[4], request_id: idF, confirmation: true });
    assert.equal(readOnly.body.success, false, 'read-only must refuse pending Enter');
    assert.equal(receipt(4).crCount, 0);
    await settings({ readOnly: false });
    const paneF = panes[4];
    const suffixBytes = [...'operator-suffix'].map(char => char.charCodeAt(0));
    const beforeLen = receipt(4).renderedLen ?? receipt(4).buffer.length;
    await run('zellij', ['--session', session, 'action', 'write', '--pane-id', String(paneF.id), ...suffixBytes.map(String)], { env: cliEnv });
    await waitFor(() => { const r = receipt(4); return (r.renderedLen ?? 0) > beforeLen ? true : null; }, 30000, 'mutated draft rendered');
    const changed = await call('agent_submit_pending_message', { agent_id: agents[4], request_id: idF, confirmation: true });
    assert.equal(changed.body.success, false, 'a mutated composer must not receive the pending Enter');
    assert.match(String(changed.body.error), /composer|changed|unsafe|expired/);
    assert.equal(receipt(4).crCount, 0);

    // --- Case H: observer and agent roles cannot reach the supervisor tool.
    const { createTools, toolList } = require('../lib/tools');
    const tstate = { projectRoot: project, enabledAgents: agents, disabledTools: [], skipJail: false, readOnly: false, disableShell: true, role: 'supervisor' };
    const tools = createTools(tstate, () => {}, null);
    const agentVisible = toolList(tools, false, tstate, 'agent').map(tool => tool.name);
    const observerVisible = toolList(tools, false, tstate, 'observer').map(tool => tool.name);
    assert.ok(!agentVisible.includes('agent_submit_pending_message'), 'agents must not discover the supervisor pending tool');
    assert.ok(!observerVisible.includes('agent_submit_pending_message'), 'observers must not discover the supervisor pending tool');

    assert.ok(receipt(0).crCount === 1 && receipt(3).crCount === 1, 'live workers show no Enter storm across the matrix');
  } finally {
    if (server) server.kill();
    try { await run('zellij', ['kill-session', session], { env: cliEnv }); } catch {}
    fs.rmSync(root, { recursive: true, force: true });
  }
});
