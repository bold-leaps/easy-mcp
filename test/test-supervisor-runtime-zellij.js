'use strict';

// Disposable acceptance of the operator runtime against the installed Zellij
// transport. This is intentionally process-level: the workers are real PTY
// processes in a private session and delivery goes through createZellijController.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { execFile, spawn } = require('node:child_process');

function run(file, args, options = {}) {
  return new Promise((resolve, reject) => execFile(file, args, options, (error, stdout, stderr) => error ? reject(Object.assign(error, { stdout, stderr })) : resolve({ stdout, stderr })));
}
function waitFor(check, timeout = 30000, label = 'condition') {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const poll = () => {
      try { const value = check(); if (value) return resolve(value); } catch {}
      if (Date.now() - started > timeout) return reject(new Error(`timed out waiting for disposable Zellij worker: ${label}`));
      setTimeout(poll, 100);
    };
    poll();
  });
}
function waitForExit(child) {
  if (child.exitCode != null || child.signalCode != null) return Promise.resolve();
  return new Promise(resolve => child.once('exit', resolve));
}

test('operator runtime dispatches through real Zellij PTYs and survives replacement', { skip: process.env.EASY_MCP_RUN_ZELLIJ_ACCEPTANCE !== '1' }, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-zellij-runtime-'));
  const storage = path.join(root, 'storage');
  const project = path.join(root, 'project');
  const manifest = path.join(root, 'manifest.json');
  const session = `easy-mcp-accept-${process.pid}-${Date.now()}`;
  const worker = path.join(root, 'codex');
  fs.mkdirSync(project);
  fs.writeFileSync(manifest, JSON.stringify({ schema_version: 1, criteria_revision: 1, purpose: 'Versioned acceptance objectives only; this manifest is not a grant, completion record or dispatch authorization.', items: [
    { id: 'work-a', objective: 'Create worker A artifact', depends_on: [], acceptance_scope: 'dag-v1', criteria_revision: 1, priority: 10 },
    { id: 'work-c', objective: 'Create independent worker C artifact', depends_on: [], acceptance_scope: 'dag-v1', criteria_revision: 1, priority: 9 },
    { id: 'work-b', objective: 'Create dependent worker B artifact after A review', depends_on: ['work-a'], acceptance_scope: 'dag-v1', criteria_revision: 1, priority: 8 }
  ] }));
  fs.writeFileSync(worker, `#!/usr/bin/env node
const fs = require('fs');
let buffer = ''; let draft = '';
process.stdin.setRawMode?.(true); process.stdin.resume();
function writeResult(text) {
  const fileInstruction = /Open and read (\\/tmp\\/easy-mcp-agent-instructions\\/[^.]+\\.txt)/.exec(text)?.[1];
  if (fileInstruction) { try { text = fs.readFileSync(fileInstruction, 'utf8'); } catch {} }
  const id = /Task ID: ([0-9a-f-]{36})/.exec(text)?.[1];
  const file = /atomically writing JSON to ([^\\n]+\\.json)/.exec(text)?.[1];
  if (!id || !file) return;
  const artifact = 'worker-' + id + '.txt';
  // The concrete effect must exist before the result becomes observable.
  fs.writeFileSync(process.env.EASY_MCP_PROJECT + '/' + artifact, 'safe disposable change for ' + id + '\\n');
  fs.writeFileSync(file + '.tmp-' + process.pid, JSON.stringify({ result_contract_version: 2, task_id: id, state: 'completed', summary: 'disposable PTY worker completed the instruction', artifacts: [artifact] }));
  fs.renameSync(file + '.tmp-' + process.pid, file);
}
function prompt() { process.stdout.write('\\x1b[2J\\x1b[H\\n› Ask Codex to do anything\\nGPT-5 medium\\n'); }
prompt();
process.stdin.on('data', chunk => {
  const text = chunk.toString();
  buffer += text.replace(/\\x1b\\[200~/g, '').replace(/\\x1b\\[201~/g, '');
  if (!buffer.includes('\\r') && !buffer.includes('\\n')) process.stdout.write('\\r\\x1b[2K› ' + buffer + '\\nGPT-5 medium\\n');
  if (buffer.includes('\\r') || buffer.includes('\\n')) {
    draft = buffer.replace(/[\\r\\n]+$/, ''); buffer = ''; writeResult(draft); process.stdout.write('\\ncompleted\\n'); prompt();
  }
});
`, { mode: 0o755 });
  const env = { ...process.env, EASY_MCP_AGENT_STORAGE_DIR: storage, EASY_MCP_PROJECT: project };
  // The acceptance itself may run inside the operator's Zellij. Never let
  // inherited ZELLIJ metadata redirect setup/cleanup CLI commands to that
  // enclosing session; only the runtime under test receives a session-bound
  // ZELLIJ environment below.
  const cliEnv = { ...env, ZELLIJ: undefined, ZELLIJ_SESSION_NAME: undefined };
  const children = [];
  const supervisors = [];
  try {
    await run('zellij', ['attach', '--create-background', session], { env: cliEnv });
    // Keep the disposable workers out of the session's initial shell pane;
    // this also exercises binding on ordinary non-zero pane identifiers.
    await run('zellij', ['--session', session, 'action', 'new-tab'], { env: cliEnv });
    await run('zellij', ['--session', session, 'action', 'go-to-tab', '1'], { env: cliEnv });
    // Keep the tab's initial shell from being reused as a floating worker
    // pane; the dummy is disposable and makes both enrolled worker panes
    // unambiguously child-created panes.
    await run('zellij', ['--session', session, 'run', '--cwd', project, '--', 'sleep', '120'], { env: cliEnv });
    for (let i = 0; i < 2; i += 1) {
      // Zellij 0.44 supplies the actual pane id and session name to the
      // child environment. Do not guess or overwrite either identity field.
      const child = spawn('zellij', ['--session', session, 'run', '--floating', '--width', '100%', '--height', '100%', '--close-on-exit', '--cwd', project, '--', worker, `--worker-${i}`], { env: cliEnv, stdio: 'ignore' });
      children.push(child);
      await new Promise((resolve, reject) => { child.once('error', reject); child.once('exit', code => code === 0 ? resolve() : reject(new Error(`zellij run exited ${code}`))); });
    }
    // Let both real panes finish their initial redraw before the strict idle
    // observation used by production delivery.
    // Floating-pane creation and the first full-screen redraw can complete at
    // different times on the installed Zellij. Settle both enrolled panes
    // before the supervisor takes its strict-idle snapshot.
    await new Promise(resolve => setTimeout(resolve, 7000));
    const panes = await waitFor(async () => {
      try {
        const candidates = JSON.parse((await run('zellij', ['--session', session, 'action', 'list-panes', '--all', '--command', '--state', '--tab', '--json'], { env: cliEnv })).stdout)
          .filter(pane => !pane.is_plugin && !pane.exited && /codex/.test(pane.pane_command || ''));
        return candidates.length === 2 ? candidates : null;
      } catch { return null; }
    }, 30000, 'two disposable worker panes');
    const agents = panes.map(pane => `tab:${pane.tab_id}/pane:${pane.id}`);
    const runtimeEnv = { ...env, ZELLIJ: '1', ZELLIJ_SESSION_NAME: session, EASY_MCP_ENABLE_SUPERVISOR_DISPATCH: '1', EASY_MCP_ENABLE_AGENT_TASK_REPORTING: '1' };
    const { createZellijController } = require('../lib/zellij');
    const probeController = createZellijController({ env: runtimeEnv, workspaceGeneration: () => 'disposable-generation' });
    assert.ok(agents.every(agent => probeController.authorizationTarget(agent, agents).continuity.process_lifetime), JSON.stringify(agents.map(agent => probeController.authorizationTarget(agent, agents))));
    await run(process.execPath, ['supervisor.js', 'init', '--project', project, '--installation-id', 'disposable-install', '--scope', 'disposable-runtime', '--manifest', manifest], { cwd: process.cwd(), env: runtimeEnv, maxBuffer: 1024 * 1024 });
    const first = spawn(process.execPath, ['supervisor.js', 'start', '--dispatch', '--interval-ms', '500', '--project', project, '--installation-id', 'disposable-install', '--scope', 'disposable-runtime', '--agents', agents.join(',')], { cwd: process.cwd(), env: runtimeEnv, stdio: ['ignore', 'pipe', 'pipe'] });
    supervisors.push(first);
    let firstOutput = ''; let firstError = ''; first.stdout.on('data', chunk => { firstOutput += chunk; }); first.stderr.on('data', chunk => { firstError += chunk; });
    try { await waitFor(() => firstOutput.includes('"state": "running"'), 60000, 'runtime start'); }
    catch (error) {
      const taskDump = fs.existsSync(path.join(storage, 'tasks')) ? fs.readdirSync(path.join(storage, 'tasks')).map(file => `${file}:${fs.readFileSync(path.join(storage, 'tasks', file), 'utf8').slice(-1200)}`).join(' | ') : '';
      let paneDump = '';
      try { paneDump = (await run('zellij', ['--session', session, 'action', 'list-panes', '--all', '--command', '--state', '--tab', '--json'], { env: cliEnv })).stdout.slice(-6000); } catch {}
      throw new Error(`${error.message}; stdout=${firstOutput.slice(-1000)} stderr=${firstError.slice(-1000)} panes=${paneDump} tasks=${taskDump}`);
    }
    try { await waitFor(() => fs.existsSync(path.join(storage, 'tasks')) && fs.readdirSync(path.join(storage, 'tasks')).filter(file => file.endsWith('.json') && file !== 'registry.json').length >= 2, 30000, 'initial DAG result files'); }
    catch (error) {
      const taskDump = fs.existsSync(path.join(storage, 'tasks')) ? fs.readdirSync(path.join(storage, 'tasks')).map(file => `${file}:${fs.readFileSync(path.join(storage, 'tasks', file), 'utf8').slice(-1200)}`).join(' | ') : '';
      throw new Error(`${error.message}; stdout=${firstOutput.slice(-1000)} stderr=${firstError.slice(-1000)} tasks=${taskDump}`);
    }
    assert.equal(first.exitCode, null, `supervisor exited before its first review gate: stdout=${firstOutput} stderr=${firstError}`);
    const taskFiles = fs.readdirSync(path.join(storage, 'tasks')).filter(file => file.endsWith('.json') && file !== 'registry.json');
    assert.ok(taskFiles.length >= 2);
    await waitFor(() => taskFiles.every(file => JSON.parse(fs.readFileSync(path.join(storage, 'tasks', file), 'utf8')).state === 'completed'), 30000, 'worker result acceptance');
    for (const file of taskFiles) {
      const result = JSON.parse(fs.readFileSync(path.join(storage, 'tasks', file), 'utf8'));
      assert.equal(result.result_contract_version, 2);
      assert.equal(result.state, 'completed');
      assert.deepEqual(result.artifacts, [`worker-${result.task_id}.txt`]);
      const artifact = path.resolve(project, result.artifacts[0]);
      assert.equal(path.dirname(artifact), project);
      assert.equal(fs.readFileSync(artifact, 'utf8'), `safe disposable change for ${result.task_id}\n`);
    }
    const initialTaskIds = taskFiles.map(file => JSON.parse(fs.readFileSync(path.join(storage, 'tasks', file), 'utf8')).task_id);
    await run(process.execPath, ['-e', `const { verifyTask }=require('./lib/agent-tasks'); const wait=ms=>Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,ms); const verify=(id)=>{ for(let attempt=0;;attempt++){ try { return verifyTask(id, ${JSON.stringify(project)}, null, null, { outcome:'verified', evidence:'independent disposable review of the PTY-written result and project artifact', scope:'dag-v1', criteria_revision:1 }); } catch(error) { if(!/Metadata store is busy/.test(String(error?.message)) || attempt>=40) throw error; wait(50); } } }; for (const id of ${JSON.stringify(initialTaskIds)}) verify(id);`], { cwd: process.cwd(), env: runtimeEnv });
    // The original supervisor must remain alive while the independent review
    // unlocks the dependent objective and the next recurring tick dispatches it.
    try {
      await waitFor(() => {
        if (first.exitCode != null || first.signalCode != null) throw new Error(`original supervisor exited before dependent continuation: code=${first.exitCode} signal=${first.signalCode} stdout=${firstOutput} stderr=${firstError}`);
        return fs.readdirSync(path.join(storage, 'tasks')).filter(file => file.endsWith('.json') && file !== 'registry.json').length >= 3;
      }, 30000, 'dependent continuation result files');
    } catch (error) {
      let status = '';
      try { status = (await run(process.execPath, ['supervisor.js', 'status', '--project', project, '--installation-id', 'disposable-install', '--scope', 'disposable-runtime', '--agents', agents.join(',')], { cwd: process.cwd(), env: runtimeEnv, maxBuffer: 2 * 1024 * 1024 })).stdout; } catch {}
      throw new Error(`${error.message}; runtime_status=${status}`);
    }
    const continuationFiles = fs.readdirSync(path.join(storage, 'tasks')).filter(file => file.endsWith('.json') && file !== 'registry.json');
    await waitFor(() => continuationFiles.every(file => JSON.parse(fs.readFileSync(path.join(storage, 'tasks', file), 'utf8')).state === 'completed'), 30000, 'continuation result acceptance');
    for (const file of continuationFiles) {
      const result = JSON.parse(fs.readFileSync(path.join(storage, 'tasks', file), 'utf8'));
      const artifact = path.resolve(project, result.artifacts[0]);
      assert.equal(path.dirname(artifact), project);
      assert.equal(fs.readFileSync(artifact, 'utf8'), `safe disposable change for ${result.task_id}\n`);
    }
    const allTaskIds = continuationFiles.map(file => JSON.parse(fs.readFileSync(path.join(storage, 'tasks', file), 'utf8')).task_id);
    await run(process.execPath, ['-e', `const { verifyTask }=require('./lib/agent-tasks'); const wait=ms=>Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0,ms); const verify=(id)=>{ for(let attempt=0;;attempt++){ try { return verifyTask(id, ${JSON.stringify(project)}, null, null, { outcome:'verified', evidence:'second independent review after replacement', scope:'dag-v1', criteria_revision:1 }); } catch(error) { if(!/Metadata store is busy/.test(String(error?.message)) || attempt>=40) throw error; wait(50); } } }; for (const id of ${JSON.stringify(allTaskIds)}) verify(id);`], { cwd: process.cwd(), env: runtimeEnv });
    assert.equal(first.exitCode, null, 'original supervisor did not remain alive through dependent continuation');
    first.kill('SIGKILL');
    await waitForExit(first);

    // Replacement after actual process death must take over the durable lease
    // without replaying any already-submitted effect.
    const replacement = await run(process.execPath, ['supervisor.js', 'once', '--dispatch', '--project', project, '--installation-id', 'disposable-install', '--scope', 'disposable-runtime', '--agents', agents[0]], { cwd: process.cwd(), env: runtimeEnv, maxBuffer: 2 * 1024 * 1024 });
    const replacementResult = JSON.parse(replacement.stdout);
    const replacementCycle = replacementResult.result?.reconciliation_cycle || replacementResult.reconciliation_cycle || replacementResult.first?.result?.reconciliation_cycle;
    assert.ok(replacementCycle, `replacement did not return a reconciliation cycle: stdout=${replacement.stdout} stderr=${replacement.stderr}`);
    assert.equal(replacementCycle.decisions.filter(decision => decision.state === 'submitted').length, 0);
    const noReplay = await run(process.execPath, ['supervisor.js', 'once', '--dispatch', '--project', project, '--installation-id', 'disposable-install', '--scope', 'disposable-runtime', '--agents', agents[0]], { cwd: process.cwd(), env: runtimeEnv, maxBuffer: 2 * 1024 * 1024 });
    const noReplayResult = JSON.parse(noReplay.stdout);
    const noReplayCycle = noReplayResult.result?.reconciliation_cycle || noReplayResult.reconciliation_cycle || noReplayResult.first?.result?.reconciliation_cycle;
    assert.ok(noReplayCycle, `no-replay did not return a reconciliation cycle: stdout=${noReplay.stdout} stderr=${noReplay.stderr}`);
    assert.equal(noReplayCycle.decisions.filter(decision => decision.state === 'submitted').length, 0);
    assert.equal(fs.readdirSync(project).filter(file => file.startsWith('worker-')).length, 3);
    // A distinct operator process fences a fresh long-running supervisor; its
    // next production tick tears down the timer and lets the process exit.
    const keeper = spawn(process.execPath, ['supervisor.js', 'start', '--dispatch', '--interval-ms', '500', '--project', project, '--installation-id', 'disposable-install', '--scope', 'disposable-runtime', '--agents', agents[0]], { cwd: process.cwd(), env: runtimeEnv, stdio: ['ignore', 'pipe', 'pipe'] });
    supervisors.push(keeper);
    let keeperOutput = ''; keeper.stdout.on('data', chunk => { keeperOutput += chunk; });
    await waitFor(() => keeperOutput.includes('"state": "running"'), 60000, 'stop-test runtime start');
    const stop = await run(process.execPath, ['supervisor.js', 'stop', '--project', project, '--installation-id', 'disposable-install', '--scope', 'disposable-runtime'], { cwd: process.cwd(), env: runtimeEnv, maxBuffer: 1024 * 1024 });
    assert.equal(JSON.parse(stop.stdout).state, 'stopped');
    await waitForExit(keeper);
    await run('git', ['init', '--initial-branch=main', project], { env });
    await run('git', ['-C', project, 'config', 'user.name', 'Easy MCP Disposable'], { env });
    await run('git', ['-C', project, 'config', 'user.email', 'easy-mcp-disposable@example.invalid'], { env });
    await run('git', ['-C', project, 'add', '--', '.'], { env });
    await run('git', ['-C', project, 'commit', '-qm', 'initial disposable state'], { env });
    fs.writeFileSync(path.join(project, 'reviewed.txt'), 'reviewed safe change\n');
    const gitWire = await run(process.execPath, ['-e', `const { createTools }=require('./lib/tools'); const { handleRpc }=require('./lib/mcp'); const state={ projectRoot:process.env.EASY_MCP_PROJECT, enabledAgents:[], disabledTools:[], readOnly:false, disableShell:true, skipJail:false, gitCommitEnabled:true, gitCommitSupported:true, agentTaskReportingEnabled:true }; const tools=createTools(state,()=>{},null); (async()=>{ const call=async(name,arguments_)=>{ const r=await handleRpc({jsonrpc:'2.0',id:name,method:'tools/call',params:{name,arguments:arguments_}},{tools,state,role:'supervisor'}); if(r.result?.isError) throw new Error(r.result.content?.[0]?.text||name); return JSON.parse(r.result.content[0].text); }; const preview=await call('git_commit_preview',{repository:'.',paths:['reviewed.txt'],message:'disposable reviewed authority'}); const committed=await call('git_commit',{preview_id:preview.preview_id,correlation_key:'disposable-git-1'}); process.stdout.write(JSON.stringify({preview,committed})); })().catch(error=>{ console.error(error.stack); process.exitCode=1; });`], { cwd: process.cwd(), env: { ...runtimeEnv, EASY_MCP_PROJECT: project }, maxBuffer: 2 * 1024 * 1024 });
    const gitResult = JSON.parse(gitWire.stdout);
    assert.equal(gitResult.committed.state, 'committed');
    assert.equal((await run('git', ['-C', project, 'show', '--format=%s', '--no-patch', 'HEAD'], { env })).stdout.trim(), 'disposable reviewed authority');
  } finally {
    const supervisorExits = supervisors.map(child => {
      if (child.exitCode != null || child.signalCode != null) return Promise.resolve();
      return new Promise(resolve => { child.once('exit', resolve); child.kill('SIGTERM'); });
    });
    await Promise.all(supervisorExits);
    const exits = children.map(child => {
      if (child.exitCode != null || child.signalCode != null) return Promise.resolve();
      return new Promise(resolve => { child.once('exit', resolve); child.kill('SIGTERM'); });
    });
    await Promise.all(exits);
    try { await run('zellij', ['kill-session', session], { env: cliEnv }); } catch {}
    fs.rmSync(root, { recursive: true, force: true });
  }
});
