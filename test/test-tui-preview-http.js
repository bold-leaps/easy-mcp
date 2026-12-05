'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const { once } = require('node:events');
const h = require('./disposable-agent-harness');

test('P08-CMD: actual shell command previews are private, bounded and controlled by the local owner', async () => {
  const root = h.tempRoot('emcp-preview-http-');
  const home = path.join(root, 'home');
  const project = path.join(root, 'project');
  const binDir = path.join(root, 'bin');
  const panesFile = path.join(root, 'panes.json');
  const modeFile = path.join(root, 'mode');
  const logDir = path.join(root, 'logs');
  const admin = 'fixture-preview-admin';
  const token = 'fixture-supervisor-token';
  fs.mkdirSync(home); fs.mkdirSync(project);
  h.writePanes(panesFile, []);
  const zellijBin = h.writeZellijShim({ binDir, panesFile, modeFile });
  const port = await h.freePort();
  let child;
  const command = "printf '%s' fixture-preview-command";
  const jobCommand = "printf '%s' fixture-preview-job";
  const base = 'http://127.0.0.1:' + port;
  const adminHeaders = { 'x-easy-mcp-admin': admin };
  const rpcHeaders = { authorization: 'Bearer ' + token, 'content-type': 'application/json' };
  const call = (name, args) => fetch(base + '/call', { method: 'POST', headers: rpcHeaders,
    body: JSON.stringify({ name, arguments: args }) }).then(async r => ({ status: r.status, body: await r.json() }));
  const dashboard = () => fetch(base + '/api/dashboard', { headers: adminHeaders });
  try {
    child = await h.startServer(h.serverEnvironment({ home, port, project, session: 'preview-fixture',
      zellijBin, admin, extra: { EASY_MCP_ENABLE_SHELL: '1', EASY_MCP_LOG_DIR: logDir } }));
    const result = await call('execute_command', { command });
    assert.equal(result.status, 200);
    assert.match(result.body.result, /fixture-preview-command/);
    const job = await call('start_job', { command: jobCommand });
    assert.equal(job.status, 200);
    const jobId = /Started (job-\d+)/.exec(job.body.result)[1];
    await h.waitForAsync(async () => /exited/.test((await call('job_status', { id: jobId })).body.result), 5000, 'disposable job exit');
    let response = await dashboard();
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    let data = await response.json();
    assert.ok(data.recentCalls.some(c => c.tool === 'execute_command' && c.preview === 'command=' + command));
    assert.ok(data.recentCalls.some(c => c.tool === 'start_job' && c.preview === 'command=' + jobCommand));
    for (const headers of [{}, rpcHeaders, { ...adminHeaders, 'x-forwarded-for': '192.0.2.1' }]) {
      response = await fetch(base + '/api/dashboard', { headers });
      assert.notEqual(response.status, 200);
      assert.ok(!(await response.text()).includes('fixture-preview-command'));
    }
    const publicResponse = await fetch(base + '/mcp', { headers: rpcHeaders });
    assert.ok(!(await publicResponse.text()).includes('fixture-preview-command'));
    const settings = await fetch(base + '/api/settings', { method: 'POST', headers: { ...adminHeaders, 'content-type': 'application/json' },
      body: JSON.stringify({ showToolArgumentPreviews: false }) });
    assert.equal(settings.status, 200);
    data = await (await dashboard()).json();
    assert.equal(data.showToolArgumentPreviews, false);
    assert.ok(data.recentCalls.some(c => c.tool === 'execute_command'));
    assert.ok(data.recentCalls.every(c => !Object.hasOwn(c, 'preview') && !Object.hasOwn(c, 'preview_truncated')));
    const records = fs.readdirSync(logDir).map(file => fs.readFileSync(path.join(logDir, file), 'utf8')).join('\n');
    assert.ok(records.includes('tool_call'));
    assert.ok(!records.includes('fixture-preview-command') && !records.includes('fixture-preview-job'));
  } finally {
    await h.stopServer(child);
    if (child && child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill('SIGKILL'); await exited;
    }
    fs.rmSync(root, { recursive: true, force: true });
  }
});
