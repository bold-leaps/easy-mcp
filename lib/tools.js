'use strict';

const fs = require('fs');
const path = require('path');
const https = require('https');
const dns = require('dns');
const { spawn, execFile } = require('child_process');

const {
  resolveInProject,
  assertNotGitInternal,
  relOf,
  isPrivateHost,
  realpathOrAncestor
} = require('./security');
const { recordCall } = require('./stats');
const { jobs, startJob, killJob, shellCommand } = require('./jobs');

const SKIP_DIRS = new Set(['node_modules', '.git', '.next', 'dist', 'build', '__pycache__']);

function walkFiles(dir, out = [], depth = 0) {
  if (depth > 12 || out.length > 5000) return out;
  let entries;
  try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return out; }
  for (const e of entries) {
    if (e.isDirectory() && SKIP_DIRS.has(e.name)) continue;
    const full = path.join(dir, e.name);
    if (e.isDirectory()) walkFiles(full, out, depth + 1);
    else if (e.isFile()) out.push(full);
  }
  return out;
}

const MAX_READ_BYTES = 10 * 1024 * 1024;
function readTextFile(abs) {
  const size = fs.statSync(abs).size;
  if (size > MAX_READ_BYTES) {
    throw new Error(`File too large to read as text (${(size / 1048576).toFixed(1)} MB, limit 10 MB)`);
  }
  const buf = fs.readFileSync(abs);
  if (buf.includes(0)) throw new Error('Binary file, cannot read as text');
  return buf.toString('utf8');
}

function runCommand(command, projectRoot, timeoutMs = 120000) {
  return new Promise((resolve) => {
    const { file, args: sargs } = shellCommand(command);
    const child = spawn(file, sargs, { cwd: projectRoot, windowsHide: true });
    let out = '';
    const push = d => {
      out += d.toString();
      if (out.length > 300000) out = out.slice(-300000);
    };
    child.stdout.on('data', push);
    child.stderr.on('data', push);
    const timer = setTimeout(() => {
      killJob({ pid: child.pid });
      out += '\n[timed out]';
    }, timeoutMs);
    child.on('close', code => {
      clearTimeout(timer);
      resolve({ exitCode: code, output: out.trim() });
    });
    child.on('error', err => {
      clearTimeout(timer);
      resolve({ exitCode: -1, output: err.message });
    });
  });
}

// git runs WITHOUT a shell (argv array), so tool input can never become a
// command. Anti-execution flags stop git config/attributes from spawning
// external programs (pager, fsmonitor, external diff drivers).
function runGit(gitArgs, projectRoot, skipJail, timeoutMs = 30000) {
  const safeArgs = ['--no-pager', '-c', 'core.pager=cat', '-c', 'core.fsmonitor=false', '-c', 'diff.external=', ...gitArgs];
  const env = { ...process.env };
  if (!skipJail) env.GIT_CEILING_DIRECTORIES = path.dirname(realpathOrAncestor(projectRoot));
  return new Promise((resolve) => {
    execFile('git', safeArgs, { cwd: projectRoot, shell: false, windowsHide: true, timeout: timeoutMs, maxBuffer: 10 * 1024 * 1024, env }, (err, stdout, stderr) => {
      if (err && err.code === 'ENOENT') return resolve({ exitCode: -1, output: 'git not found on this machine' });
      resolve({
        exitCode: err ? (typeof err.code === 'number' ? err.code : -1) : 0,
        output: ((stdout || '') + (stderr || '')).trim()
      });
    });
  });
}

function fetchUrl(url, hops = 0) {
  return new Promise((resolve, reject) => {
    if (!/^https:\/\//.test(url)) return reject(new Error('Only https:// URLs are allowed'));
    let host;
    try { host = new URL(url).hostname; } catch { return reject(new Error('Invalid URL')); }
    if (isPrivateHost(host)) return reject(new Error('Blocked: private/loopback addresses are not allowed'));
    if (hops > 5) return reject(new Error('Too many redirects (limit 5)'));
    // A public name can still resolve to a private address — check DNS too.
    dns.promises.lookup(host, { all: true }).then(addrs => {
      if (addrs.some(a => isPrivateHost(a.address))) return reject(new Error('Blocked: host resolves to a private/loopback address'));
      doFetch();
    }).catch(() => doFetch());

    function doFetch() {
      https.get(url, { headers: { 'User-Agent': 'easy-mcp' }, timeout: 20000 }, (res) => {
        if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
          res.resume();
          return resolve(fetchUrl(new URL(res.headers.location, url).toString(), hops + 1));
        }
        let body = '';
        res.setEncoding('utf8');
        res.on('data', d => {
          body += d;
          if (body.length > 300000) res.destroy();
        });
        res.on('end', () => resolve(body.slice(0, 300000)));
      }).on('error', reject);
    }
  });
}

function createTools(state, setProjectFn) {
  return [
    {
      name: 'read_file',
      description: 'Read a UTF-8 text file from the project folder. Returns line-numbered content.',
      inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
      run: ({ path: p }) => {
        const abs = resolveInProject(p, state.projectRoot, state.skipJail);
        const lines = readTextFile(abs).split('\n');
        return `File: ${relOf(abs, state.projectRoot)} (${lines.length} lines)\n\n` + lines.map((l, i) => `${String(i + 1).padStart(4)} | ${l}`).join('\n');
      }
    },
    {
      name: 'read_files',
      description: 'Read several text files at once.',
      inputSchema: { type: 'object', properties: { paths: { type: 'array', items: { type: 'string' } } }, required: ['paths'] },
      run: ({ paths }) => paths.map(p => {
        try { return `===== ${p} =====\n${readTextFile(resolveInProject(p, state.projectRoot, state.skipJail))}`; }
        catch (e) { return `===== ${p} =====\n[error] ${e.message}`; }
      }).join('\n\n')
    },
    {
      name: 'write_file',
      description: 'Create or overwrite a text file in the project folder.',
      inputSchema: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] },
      write: true,
      run: ({ path: p, content }) => {
        const abs = resolveInProject(p, state.projectRoot, state.skipJail);
        assertNotGitInternal(abs, state.projectRoot, state.disableShell);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, content, 'utf8');
        return `Wrote ${relOf(abs, state.projectRoot)} (${Buffer.byteLength(content)} bytes)`;
      }
    },
    {
      name: 'write_files',
      description: 'Create or overwrite several text files at once.',
      inputSchema: { type: 'object', properties: { files: { type: 'array', items: { type: 'object', properties: { path: { type: 'string' }, content: { type: 'string' } }, required: ['path', 'content'] } } }, required: ['files'] },
      write: true,
      run: ({ files }) => files.map(f => {
        const abs = resolveInProject(f.path, state.projectRoot, state.skipJail);
        assertNotGitInternal(abs, state.projectRoot, state.disableShell);
        fs.mkdirSync(path.dirname(abs), { recursive: true });
        fs.writeFileSync(abs, f.content, 'utf8');
        return `Wrote ${relOf(abs, state.projectRoot)}`;
      }).join('\n')
    },
    {
      name: 'edit_file',
      description: 'Replace an exact text snippet in a file. Fails if old_text is not found or not unique.',
      inputSchema: { type: 'object', properties: { path: { type: 'string' }, old_text: { type: 'string' }, new_text: { type: 'string' } }, required: ['path', 'old_text', 'new_text'] },
      write: true,
      run: ({ path: p, old_text, new_text }) => {
        const abs = resolveInProject(p, state.projectRoot, state.skipJail);
        assertNotGitInternal(abs, state.projectRoot, state.disableShell);
        const text = readTextFile(abs);
        const first = text.indexOf(old_text);
        if (first < 0) throw new Error('old_text not found');
        if (text.indexOf(old_text, first + 1) >= 0) throw new Error('old_text is not unique');
        fs.writeFileSync(abs, text.slice(0, first) + new_text + text.slice(first + old_text.length), 'utf8');
        return `Edited ${relOf(abs, state.projectRoot)}`;
      }
    },
    {
      name: 'list_directory',
      description: 'List files and folders in a project directory.',
      inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
      run: ({ path: p }) => {
        const abs = resolveInProject(p || '.', state.projectRoot, state.skipJail);
        const entries = fs.readdirSync(abs, { withFileTypes: true });
        const lines = entries.map(e => {
          const full = path.join(abs, e.name);
          if (e.isDirectory()) return `[DIR]  ${e.name}/`;
          let size = 0; try { size = fs.statSync(full).size; } catch {}
          return `[FILE] ${e.name} (${size} bytes)`;
        });
        return `Directory: ${relOf(abs, state.projectRoot)}\n\n${lines.join('\n') || '(empty)'}`;
      }
    },
    {
      name: 'search_files',
      description: 'Search file contents for a text query across the project (skips node_modules/.git and binary files).',
      inputSchema: { type: 'object', properties: { query: { type: 'string' }, path: { type: 'string' } }, required: ['query'] },
      run: ({ query, path: p }) => {
        const base = resolveInProject(p || '.', state.projectRoot, state.skipJail);
        const files = fs.statSync(base).isDirectory() ? walkFiles(base) : [base];
        const hits = [];
        for (const f of files) {
          try { if (fs.statSync(f).size > 2 * 1024 * 1024) continue; } catch { continue; }
          let text; try { text = readTextFile(f); } catch { continue; }
          text.split('\n').forEach((line, i) => {
            if (line.includes(query) && hits.length < 200) {
              hits.push(`${relOf(f, state.projectRoot)}:${i + 1}: ${line.trim().slice(0, 200)}`);
            }
          });
        }
        return hits.length ? hits.join('\n') : 'No matches.';
      }
    },
    {
      name: 'get_file_info',
      description: 'Get size, type and timestamps for a file or folder.',
      inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
      run: ({ path: p }) => {
        const abs = resolveInProject(p, state.projectRoot, state.skipJail);
        const st = fs.statSync(abs);
        return JSON.stringify({
          path: relOf(abs, state.projectRoot),
          type: st.isDirectory() ? 'directory' : 'file',
          size: st.size,
          modified: st.mtime.toISOString(),
          created: st.birthtime.toISOString()
        }, null, 2);
      }
    },
    {
      name: 'execute_command',
      description: 'Run a shell command inside the project folder (cmd on Windows, sh elsewhere). Returns exit code and output. Shell is OFF by default — if this errors, ask the user to enable Shell in the Easy MCP dashboard.',
      inputSchema: { type: 'object', properties: { command: { type: 'string' }, timeout_ms: { type: 'number' } }, required: ['command'] },
      shell: true,
      run: async ({ command, timeout_ms }) => {
        const r = await runCommand(command, state.projectRoot, Math.min(Number(timeout_ms) || 120000, 600000));
        return `Exit code: ${r.exitCode}\n\n${r.output || '(no output)'}`;
      }
    },
    {
      name: 'start_job',
      description: 'Start a long-running background command (dev server, watcher). Returns a job id.',
      inputSchema: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
      shell: true,
      run: ({ command }) => {
        const job = startJob(command, state.projectRoot);
        return `Started ${job.id} (pid ${job.pid}): ${command}`;
      }
    },
    {
      name: 'job_status',
      description: 'Check a background job status and recent output.',
      inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
      run: ({ id }) => {
        const job = jobs.get(id);
        if (!job) throw new Error(`Unknown job: ${id}`);
        return `${job.id}: ${job.status}${job.exitCode !== null ? ` (exit ${job.exitCode})` : ''}\nCommand: ${job.command}\nStarted: ${job.startedAt}\n\n${job.log.slice(-4000) || '(no output yet)'}`;
      }
    },
    {
      name: 'stop_job',
      description: 'Stop a background job.',
      inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
      run: ({ id }) => {
        const job = jobs.get(id);
        if (!job) throw new Error(`Unknown job: ${id}`);
        killJob(job);
        job.status = 'stopped';
        return `Stopped ${id}`;
      }
    },
    {
      name: 'list_jobs',
      description: 'List background jobs.',
      inputSchema: { type: 'object', properties: {} },
      run: () => jobs.size
        ? [...jobs.values()].map(j => `${j.id}: ${j.status} — ${j.command}`).join('\n')
        : 'No jobs.'
    },
    {
      name: 'git_status',
      description: 'Run git status in the project folder.',
      inputSchema: { type: 'object', properties: {} },
      run: async () => (await runGit(['status', '--short', '--branch'], state.projectRoot, state.skipJail)).output || '(clean)'
    },
    {
      name: 'git_diff',
      description: 'Run git diff in the project folder (optionally for one path).',
      inputSchema: { type: 'object', properties: { path: { type: 'string' } } },
      run: async ({ path: p }) => {
        const args = ['diff', '--no-ext-diff', '--no-textconv'];
        if (p) {
          if (String(p).includes('\0')) throw new Error('Invalid path');
          const abs = resolveInProject(p, state.projectRoot, state.skipJail);
          const rel = path.relative(realpathOrAncestor(state.projectRoot), abs).split(path.sep).join('/');
          if (!rel || rel.startsWith('..') || path.isAbsolute(rel) || rel.startsWith(':')) throw new Error(`Path escapes project folder: ${p}`);
          args.push('--', rel);
        }
        return (await runGit(args, state.projectRoot, state.skipJail)).output || '(no diff)';
      }
    },
    {
      name: 'fetch_url',
      description: 'Fetch an https URL (documentation, API reference) and return its text.',
      inputSchema: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] },
      run: ({ url }) => fetchUrl(url)
    },
    {
      name: 'get_current_project',
      description: 'Return the current project folder.',
      inputSchema: { type: 'object', properties: {} },
      run: () => state.projectRoot
    },
    {
      name: 'set_project',
      description: 'Switch the project folder all tools operate on.',
      inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
      run: ({ path: p }) => {
        setProjectFn(p);
        return `Project folder: ${state.projectRoot}`;
      }
    }
  ];
}

const READ_ONLY_TOOLS = new Set([
  'read_file', 'read_files', 'list_directory', 'search_files', 'get_file_info',
  'job_status', 'list_jobs', 'git_status', 'git_diff', 'fetch_url', 'get_current_project'
]);

function toolList(tools, skipJail) {
  // The AI must not move its own jail: set_project is hidden while the folder
  // jail is on (the human switches projects in the dashboard instead).
  return tools.filter(t => skipJail || t.name !== 'set_project').map(t => ({
    name: t.name,
    description: t.description,
    inputSchema: t.inputSchema,
    annotations: READ_ONLY_TOOLS.has(t.name)
      ? { readOnlyHint: true, destructiveHint: false, openWorldHint: t.name === 'fetch_url' }
      : { readOnlyHint: false, destructiveHint: true, openWorldHint: false }
  }));
}

async function callTool(tools, name, toolArgs, state) {
  const tool = tools.find(t => t.name === name);
  if (!tool) throw new Error(`Unknown tool: ${name}`);
  if (name === 'set_project' && !state.skipJail) throw new Error('set_project is disabled while the folder jail is on; switch projects in the Easy MCP dashboard');
  if (state.readOnly && tool.write) throw new Error('Server is read-only');
  if (state.disableShell && tool.shell) throw new Error('Shell is off (the default). If you need to run tests or a build, ask the user to turn on Shell in the Easy MCP dashboard.');
  const t0 = Date.now();
  try {
    const result = await tool.run(toolArgs || {});
    recordCall(name, true, Date.now() - t0);
    return String(result);
  } catch (err) {
    recordCall(name, false, Date.now() - t0);
    throw err;
  }
}

module.exports = {
  createTools,
  toolList,
  callTool,
  walkFiles,
  readTextFile,
  runCommand,
  runGit,
  fetchUrl,
  READ_ONLY_TOOLS
};
