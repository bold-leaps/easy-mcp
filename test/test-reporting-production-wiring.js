'use strict';

// Plan 15 P15-D2 production wiring controls. A real disposable Easy MCP server
// is driven only through its public surfaces, and the only tracker it can reach
// is a fixture `gh` executable inside the disposable root. That fixture records
// every invocation, so these controls prove (a) a default installation performs
// no tracker access at all, (b) read-only discovery against the verified live
// GitHub schema shape stays fail-closed with zero mutation attempts, and
// (c) even hypothetical future read-only capability booleans cannot expose a
// writer on HTTP, legacy SSE or direct /call without verified effect evidence.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const path = require('node:path');
const harness = require('./disposable-agent-harness');

const master = 'fixture-supervisor-token', admin = 'fixture-report-prod-admin';
const agentId = 'tab:0/pane:7';

const rpc = (method, id = 1, params = {}) => ({ jsonrpc: '2.0', id, method, params });
const REPORT_ARGS = { kind: 'enhancement', component: 'terminal',
  operation: 'terminal.send_agent_message', problem_key: 'production-wiring',
  title: 'Wire production reporting safely', summary: 'A bounded summary.',
  observed: 'The capability is unavailable.',
  proposed_outcome: 'A bounded, proven capability.' };
// Three of the four canonical labels: the fingerprint label stays unresolved,
// so label setup can never be proven and no effect may run.
const DISCOVERED_LABELS = ['emcp:report:v1', 'emcp:area:terminal',
  'emcp:op:send-agent-message'].map((name, index) =>
  ({ id: `LA_kwFixture${index}`, name }));

// A fixture `gh` answering only the fixed read-only discovery commands the
// adapter may send, recording every invocation and failing loudly on a
// mutation. `declared` selects the hypothetical future schema (all three
// capability booleans) instead of the verified live one (create only).
function writeFakeGh({ binDir, log, declared }) {
  const file = path.join(binDir, 'gh');
  fs.mkdirSync(binDir, { recursive: true });
  const fields = declared === true ? ['viewerCanCreateIssues', 'viewerCanUpdateIssues',
    'viewerCanLabelIssues'] : ['viewerCanCreateIssues'];
  const body = [
    '#!/usr/bin/env node',
    "const fs=require('node:fs');",
    'const args=process.argv.slice(2);',
    `fs.appendFileSync(${JSON.stringify(log)},JSON.stringify(args)+'\\n');`,
    "if(args.some(arg=>/^mutation\\(/.test(arg)||/createIssue\\(|addComment\\(|updateIssue\\(|addLabelsToLabelable\\(/.test(arg))){",
    `  fs.appendFileSync(${JSON.stringify(log)},'MUTATION_ATTEMPT\\n');process.exit(9);`,
    '}',
    "if(args[0]==='version'){process.stdout.write('gh version 2.45.0\\n');process.exit(0);}",
    "const query=args.find(arg=>arg.startsWith('query='))||'';",
    // The hypothetical schema is reachable only through GitHub's own
    // introspection: the adapter selects a capability field only if this
    // response declares it, so an invented field can never be exercised.
    `const capabilityFields=${JSON.stringify(fields)};`,
    'function reply(payload){process.stdout.write(JSON.stringify(payload));process.exit(0);}',
    'if(query.includes("__type(")){',
    '  const fields=capabilityFields.map(name=>({name})).concat([{name:"id"},',
    '    {name:"nameWithOwner"},{name:"hasIssuesEnabled"},{name:"viewerPermission"},',
    '    {name:"issueTypes"},{name:"labels"}]);',
    '  reply({data:{__type:{fields:fields}}});',
    '}',
    'const repository={id:"R_FixtureRepo",nameWithOwner:"fixture-owner/fixture-repo",',
    '  hasIssuesEnabled:true,viewerPermission:"ADMIN",viewerCanCreateIssues:true};',
    'if(capabilityFields.includes("viewerCanUpdateIssues"))repository.viewerCanUpdateIssues=true;',
    'if(capabilityFields.includes("viewerCanLabelIssues"))repository.viewerCanLabelIssues=true;',
    'if(query.includes("issueTypes")){',
    '  repository.issueTypes={nodes:[{id:"IT_Feature",name:"Feature"},{id:"IT_Bug",name:"Bug"}],',
    '    pageInfo:{hasNextPage:false}};',
    '  reply({data:{repository:repository}});',
    '}',
    `const labels={nodes:${JSON.stringify(DISCOVERED_LABELS)},pageInfo:{hasNextPage:false}};`,
    'if(query.includes("labels")){',
    '  repository.labels=labels;',
    '  reply({data:{repository:repository}});',
    '}',
    "process.stderr.write('fixture gh: unsupported fixed command\\n');process.exit(7);",
    ''
  ].join('\n');
  fs.writeFileSync(file, body);
  fs.chmodSync(file, 0o755);
  // A broken fixture would otherwise look like a silent fail-closed result.
  require('node:child_process').execFileSync(process.execPath, ['--check', file], { stdio: 'pipe' });
  return file;
}

function reportingConfig(ghPath, { probeEnabled } = {}) {
  const tracker = { host: 'github.example.test', owner: 'fixture-owner',
    repository: 'fixture-repo', repository_id: 'R_FixtureRepo',
    native_type_mapping: { enhancement: { name: 'Feature', id: 'IT_Feature' },
      bug: { name: 'Bug', id: 'IT_Bug' } },
    disclosure_policy: 'sanitized_only' };
  if (probeEnabled !== undefined) tracker.probe_enabled = probeEnabled;
  // Human-owned absolute executable path only; the fixture keeps every
  // discovery call inside the disposable root.
  tracker.gh_path = ghPath;
  return { reportingEnabled: true, reportingBudget: 3, reportingTracker: tracker };
}

function ghCalls(log) {
  if (!fs.existsSync(log)) return [];
  return fs.readFileSync(log, 'utf8').split('\n').filter(Boolean)
    .map(line => line.startsWith('MUTATION_ATTEMPT') ? line : JSON.parse(line));
}

async function fixtureServer(t, { probeEnabled, declared }) {
  const root = harness.tempRoot('emcp-reporting-prod-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home'), project = path.join(root, 'project'),
    bin = path.join(root, 'bin');
  for (const dir of [home, project, bin]) fs.mkdirSync(dir);
  fs.mkdirSync(path.join(home, '.easy-mcp'));
  const log = path.join(root, 'gh-calls.log');
  const ghPath = writeFakeGh({ binDir: bin, log, declared });
  fs.writeFileSync(path.join(home, '.easy-mcp', 'config.json'),
    JSON.stringify(reportingConfig(ghPath, { probeEnabled })));
  const session = `report-prod-${process.pid}-${Math.floor(Math.random() * 1e6)}`;
  const panesFile = path.join(root, 'panes.json'), modeFile = path.join(root, 'mode');
  const agent = harness.spawnAgentProcess({ binDir: bin, name: 'codex', cwd: project,
    paneId: 7, session });
  t.after(() => agent.child.kill('SIGKILL'));
  harness.writePanes(panesFile, [harness.paneEntry({ id: 7,
    command: 'node ' + agent.file, cwd: project })]);
  harness.setTransportMode(modeFile, 'complete');
  const zellijBin = harness.writeZellijShim({ binDir: bin, panesFile, modeFile });
  const port = await harness.freePort();
  const env = harness.serverEnvironment({ home, project, port, session, zellijBin, admin,
    extra: { EASY_MCP_ENABLE_AGENT_TASK_REPORTING: '1' } });
  const child = await harness.startServer(env);
  t.after(() => harness.stopServer(child));
  const request = (route, body, token = null, adminToken = null) =>
    harness.request(port, route, { method: 'POST', body, token, admin: adminToken });
  const mcp = async (message, token) => (await request('/mcp', message, token)).body.result;
  assert.equal((await request('/api/settings', { enabledAgents: [agentId] }, null, admin)).status, 200);
  const pairing = await request('/api/agent-task-pairing', { role: 'agent', agent_id: agentId }, null, admin);
  const registration = await request('/agent/register',
    { pairingCode: pairing.body.pairing_code, agentId, projectRoot: project });
  assert.equal(registration.status, 200);
  const agentToken = registration.body.token;
  // Legacy SSE transport: the same catalog behind a real session.
  return { root, log, request, mcp, agentToken,
    sseToolNames: () => sseToolNames(port, agentToken) };
}

function openSse(port, token) {
  let request, response, buffer = '';
  const frames = [];
  const ready = new Promise((resolve, reject) => {
    request = http.get({ hostname: '127.0.0.1', port, path: '/sse',
      headers: { Authorization: 'Bearer ' + token } }, res => {
      response = res;
      if (res.statusCode !== 200) { res.destroy(); reject(Error('SSE open failed')); return; }
      res.setEncoding('utf8');
      res.on('data', data => {
        buffer += data;
        while (buffer.includes('\n\n')) {
          const split = buffer.indexOf('\n\n'), frame = buffer.slice(0, split);
          buffer = buffer.slice(split + 2);
          const dataLine = frame.split('\n').find(line => line.startsWith('data: '));
          if (frame.startsWith('event: endpoint') && dataLine) resolve(dataLine.slice(6));
          if (frame.startsWith('event: message') && dataLine) frames.push(JSON.parse(dataLine.slice(6)));
        }
      });
      res.on('error', reject);
    });
    request.on('error', reject);
    request.setTimeout(10000, () => request.destroy(Error('SSE timeout')));
  });
  return { ready, frames,
    close() { response?.destroy(); request?.destroy(); } };
}

async function sseToolNames(port, token) {
  const stream = openSse(port, token);
  try {
    const endpoint = await stream.ready;
    await harness.request(port, endpoint, { method: 'POST',
      body: rpc('initialize', 8, { protocolVersion: '2024-11-05', capabilities: {},
        clientInfo: { name: 'fixture', version: '1' } }), token });
    await harness.waitForAsync(() => stream.frames.some(frame => frame.id === 8),
      8000, 'SSE initialize');
    await harness.request(port, endpoint, { method: 'POST', body: rpc('tools/list', 9), token });
    await harness.waitForAsync(() => stream.frames.some(frame => frame.id === 9),
      8000, 'SSE tools/list');
    return stream.frames.find(frame => frame.id === 9).result.tools.map(tool => tool.name);
  } finally { stream.close(); }
}

const toolNames = list => list.tools.map(tool => tool.name);
const writeState = async (mcp, token) => (await mcp(rpc('tools/call', 1,
  { name: 'get_capabilities', arguments: {} }), token)).structuredContent.issue_reporting.write;

test('default-off discovery performs no tracker access and hides the writer on every surface', async t => {
  const f = await fixtureServer(t, { declared: false });
  await new Promise(resolve => setTimeout(resolve, 1000));
  assert.equal((await writeState(f.mcp, master)).available, false);
  assert.equal((await writeState(f.mcp, master)).reason, 'reporting_service_unavailable');
  for (const token of [master, f.agentToken]) {
    const names = toolNames(await f.mcp(rpc('tools/list', 2), token));
    assert.equal(names.includes('submit_issue_report'), false);
    assert.ok(names.includes('issue_report_status'));
  }
  const refused = await f.request('/call', { name: 'submit_issue_report', arguments: REPORT_ARGS }, master);
  assert.equal(refused.body.success, false);
  assert.match(JSON.stringify(refused.body), /unavailable/i);
  // Reporting was enabled but discovery was not, so no tracker process ran.
  assert.equal(ghCalls(f.log).length, 0);
});

test('opt-in discovery against the live schema shape stays fail-closed with zero mutations', async t => {
  const f = await fixtureServer(t, { probeEnabled: true, declared: false });
  // Wait for the whole bounded discovery sequence, not just the first call:
  // introspection, then a repository probe and a label query, all read-only.
  await harness.waitForAsync(async () => {
    const calls = ghCalls(f.log);
    return calls.length >= 3 &&
      calls.some(call => Array.isArray(call) && call.join(' ').includes('__type(')) &&
      calls.some(call => Array.isArray(call) && call.join(' ').includes('viewerCanCreateIssues'));
  }, 10000, 'read-only discovery calls');
  const calls = ghCalls(f.log);
  assert.equal(calls.includes('MUTATION_ATTEMPT'), false);
  assert.equal(calls.every(call => Array.isArray(call)), true);
  assert.equal(calls.every(call => !/mutation\s*\(/.test(call.join(' '))), true);
  assert.ok(calls.some(call => call.join(' ').includes('viewerCanCreateIssues')));
  // The adapter never selects a capability field GitHub's schema does not
  // declare, so it can never be rejected wholesale for an invented field.
  assert.equal(calls.every(call => !call.join(' ').includes('viewerCanUpdateIssues') &&
    !call.join(' ').includes('viewerCanLabelIssues') &&
    !call.join(' ').includes('viewerMutationCapabilities')), true);
  // The verified live schema declares only create, so write capability stays
  // unproven even for an ADMIN viewer, on every surface.
  const write = await writeState(f.mcp, master);
  assert.equal(write.available, false);
  assert.equal(write.reason, 'reporting_service_unavailable');
  for (const token of [master, f.agentToken])
    assert.equal(toolNames(await f.mcp(rpc('tools/list', 2), token)).includes('submit_issue_report'), false);
  const refused = await f.request('/call', { name: 'submit_issue_report', arguments: REPORT_ARGS }, master);
  assert.equal(refused.body.success, false);
  assert.match(JSON.stringify(refused.body), /unavailable/i);
  assert.equal(ghCalls(f.log).includes('MUTATION_ATTEMPT'), false);
});

test('all affirmative read-only capability fields still hide writer on HTTP, SSE and /call', async t => {
  const f = await fixtureServer(t, { probeEnabled: true, declared: true });
  await harness.waitForAsync(async () => (await writeState(f.mcp, master)).reason === 'tracker_write_unverified',
    15000, 'read-only discovery completed');
  const write = await writeState(f.mcp, master);
  assert.equal(write.available, false);
  const httpNames = toolNames(await f.mcp(rpc('tools/list', 2), master));
  const agentNames = toolNames(await f.mcp(rpc('tools/list', 3), f.agentToken));
  assert.equal(httpNames.includes('submit_issue_report'), false);
  assert.equal(agentNames.includes('submit_issue_report'), false);
  const sseNames = await f.sseToolNames();
  assert.deepEqual(sseNames.filter(name => name.startsWith('submit_') || name === 'issue_report_status'),
    httpNames.filter(name => name.startsWith('submit_') || name === 'issue_report_status'));
  assert.equal(sseNames.includes('submit_issue_report'), false);
  assert.ok(sseNames.includes('issue_report_status'));
  for (const token of [master, f.agentToken]) {
    const refused = await f.request('/call', { name: 'submit_issue_report', arguments: REPORT_ARGS }, token);
    assert.equal(refused.body.success, false);
    // The refusal is sanitized: no label node IDs, internal codes, native type
    // or repository details reach the caller.
    const text = JSON.stringify(refused.body);
    assert.match(text, /unavailable/i);
    assert.equal(/LA_kw|LABEL_SETUP|NATIVE_ISSUE|IT_Feature|R_FixtureRepo|fixture-owner/.test(text), false);
  }
  const calls = ghCalls(f.log);
  assert.equal(calls.includes('MUTATION_ATTEMPT'), false);
  assert.equal(calls.every(call => Array.isArray(call) && !/mutation\s*\(/.test(call.join(' '))), true);
});
