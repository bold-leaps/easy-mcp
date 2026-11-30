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

const ZELLIJ_AGENT_CONTEXT = `This Easy MCP server is running inside a Zellij terminal multiplexer. Zellij terminal panes are treated as separate remote agents: a pane becomes addressable only after the human enables it in the Easy MCP TUI's Zellij Agents panel (press a). No panes are enabled by default. Agent IDs have the form tab:<tab-id>/pane:<pane-id>; use the exact ID returned by list_agents rather than a tab title or screen position. Pane titles and tab names are display metadata and can change. These tools operate on the selected pane through Zellij actions; they do not create a new process or provide an in-process API to the program running in that pane.`;
const MCP_TOOL_CONTEXT = `You are using Easy MCP, a local MCP server that exposes one human-selected project folder. Relative paths resolve beneath the server's current project folder. The human can disable individual tools in the TUI with o, enable read-only mode, block shell execution, and enforce the folder jail. Respect those controls and treat an error mentioning a safety boundary as intentional; do not work around it by using another tool. Changes made by write tools affect the real project immediately. Read the relevant files and inspect the current state before making edits.`;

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

function createTools(state, setProjectFn, zellij = null) {
  const tools = [
    {
      name: 'read_file',
      description: 'Read a UTF-8 text file from the current project folder. The path may be relative to the project root; folder jail rules apply. Returns the file content with line numbers, and fails for binary or oversized files.',
      inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
      run: ({ path: p }) => {
        const abs = resolveInProject(p, state.projectRoot, state.skipJail);
        const lines = readTextFile(abs).split('\n');
        return `File: ${relOf(abs, state.projectRoot)} (${lines.length} lines)\n\n` + lines.map((l, i) => `${String(i + 1).padStart(4)} | ${l}`).join('\n');
      }
    },
    {
      name: 'read_files',
      description: 'Read several UTF-8 text files from the current project folder in one call. Returns a labeled section for each requested path; an individual unreadable file is reported in its section while other files continue.',
      inputSchema: { type: 'object', properties: { paths: { type: 'array', items: { type: 'string' } } }, required: ['paths'] },
      run: ({ paths }) => paths.map(p => {
        try { return `===== ${p} =====\n${readTextFile(resolveInProject(p, state.projectRoot, state.skipJail))}`; }
        catch (e) { return `===== ${p} =====\n[error] ${e.message}`; }
      }).join('\n\n')
    },
    {
      name: 'write_file',
      description: 'Create or overwrite one UTF-8 text file in the current project folder. Parent directories are created as needed. This is an immediate destructive project change and is blocked by read-only mode, the folder jail, or Git-internal protection.',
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
      description: 'Create or overwrite several UTF-8 text files in the current project folder. Parent directories are created as needed. This applies changes immediately and may partially complete before an error, so use it only with a complete, deliberate file list; read-only, jail, and Git-internal protections still apply.',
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
      description: 'Replace exactly one occurrence of old_text in a UTF-8 project file. It fails safely if the text is absent or appears more than once, preventing an ambiguous edit. The change is immediate and subject to read-only, folder-jail, and Git-internal protections.',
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
      description: 'List immediate files and folders in a project directory. The path defaults to the project root, folder jail rules apply, directories are marked [DIR], and regular files include their byte size.',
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
      description: 'Search text contents across the project for a literal substring. It skips node_modules, .git, common build/cache directories, binary files, files over 2 MiB, and returns at most 200 matching lines with relative paths and line numbers.',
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
      description: 'Return structured metadata for one project file or folder: jailed relative path, file/directory type, byte size, modified timestamp, and creation timestamp.',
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
      description: 'Run a shell command in the current project folder and return its exit code plus combined stdout/stderr. Shell execution is disabled by default and controlled by the human; ask them to enable Shell rather than retrying around the error. The timeout is capped at 600000 ms and defaults to 120000 ms.',
      inputSchema: { type: 'object', properties: { command: { type: 'string' }, timeout_ms: { type: 'number' } }, required: ['command'] },
      shell: true,
      run: async ({ command, timeout_ms }) => {
        const r = await runCommand(command, state.projectRoot, Math.min(Number(timeout_ms) || 120000, 600000));
        return `Exit code: ${r.exitCode}\n\n${r.output || '(no output)'}`;
      }
    },
    {
      name: 'start_job',
      description: 'Start a long-running shell command in the current project folder, such as a dev server or watcher. Shell must be enabled by the human. Returns a job ID; use job_status to inspect it and stop_job to terminate it.',
      inputSchema: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
      shell: true,
      run: ({ command }) => {
        const job = startJob(command, state.projectRoot);
        return `Started ${job.id} (pid ${job.pid}): ${command}`;
      }
    },
    {
      name: 'job_status',
      description: 'Inspect one background job by ID. Returns its lifecycle status, exit code when available, command, start time, and up to the most recent 4000 characters of captured output.',
      inputSchema: { type: 'object', properties: { id: { type: 'string' } }, required: ['id'] },
      run: ({ id }) => {
        const job = jobs.get(id);
        if (!job) throw new Error(`Unknown job: ${id}`);
        return `${job.id}: ${job.status}${job.exitCode !== null ? ` (exit ${job.exitCode})` : ''}\nCommand: ${job.command}\nStarted: ${job.startedAt}\n\n${job.log.slice(-4000) || '(no output yet)'}`;
      }
    },
    {
      name: 'stop_job',
      description: 'Terminate one background job by ID and mark it stopped. Use only for a job you intentionally started or verified; it does not undo files or other side effects already produced by that process.',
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
      description: 'List all tracked background jobs with their IDs, statuses, and commands. Use these IDs with job_status or stop_job; returns No jobs. when the job registry is empty.',
      inputSchema: { type: 'object', properties: {} },
      run: () => jobs.size
        ? [...jobs.values()].map(j => `${j.id}: ${j.status} — ${j.command}`).join('\n')
        : 'No jobs.'
    },
    {
      name: 'git_status',
      description: 'Run a safe, non-interactive git status in the current project folder and return branch/working-tree status. The server disables external pagers and shell-like Git integrations; folder jail rules still apply.',
      inputSchema: { type: 'object', properties: {} },
      run: async () => (await runGit(['status', '--short', '--branch'], state.projectRoot, state.skipJail)).output || '(clean)'
    },
    {
      name: 'git_diff',
      description: 'Run a safe, non-interactive git diff in the current project folder. An optional path is resolved inside the project and passed as a literal path; external diff/textconv/pager integrations are disabled.',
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
      description: 'Fetch an HTTPS URL and return its text for documentation or public API references. HTTP, private/loopback destinations, and unsafe redirects are blocked; redirects are limited and the response is capped. This accesses the network outside the project folder.',
      inputSchema: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] },
      run: ({ url }) => fetchUrl(url)
    },
    {
      name: 'get_current_project',
      description: 'Return the absolute folder currently used as the root for all project-relative tools. This is the authoritative path to use when explaining where a read or write occurred.',
      inputSchema: { type: 'object', properties: {} },
      run: () => state.projectRoot
    },
    {
      name: 'set_project',
      description: 'Switch the server to a different project folder. Normally the folder jail hides this tool from MCP clients so the AI cannot move its own security boundary; the human should switch projects through the TUI/dashboard. When available, the requested folder becomes the root for subsequent tools.',
      inputSchema: { type: 'object', properties: { path: { type: 'string' } }, required: ['path'] },
      run: ({ path: p }) => {
        setProjectFn(p);
        return `Project folder: ${state.projectRoot}`;
      }
    }
  ];

  if (zellij?.available) {
    tools.push(
      {
        name: 'agent_status',
        description: `${ZELLIJ_AGENT_CONTEXT} Determine the best-effort runtime status of one enabled agent or all enabled agents. The detector combines Zellij lifecycle metadata, pane title/spinner signals, recent terminal-screen changes, and known UI markers for Codex, Claude, Pi, Pig, and generic terminal agents. It never has privileged access to an agent's internal state: status may be unknown and always includes confidence, detector, evidence signals, and observation time. Normalized states are working, waiting_for_input, compacting_context, idle, exited, unavailable, and unknown. accepts_input is reported separately because some agents accept interruption or new input while working. Query this before sending work, then use read_agent_terminal to inspect progress after sending; this tool never writes to a pane.`,
        inputSchema: {
          type: 'object',
          properties: {
            agent_id: {
              type: 'string',
              description: 'Optional exact agent_id from list_agents. Omit it to inspect every enabled agent.'
            }
          },
          additionalProperties: false
        },
        agentTool: true,
        run: async ({ agent_id }) => JSON.stringify(await zellij.statusSnapshot(state.enabledAgents, agent_id || null))
      },
      {
        name: 'list_agents',
        description: `${ZELLIJ_AGENT_CONTEXT} List the currently enabled panes before attempting any other agent operation. The result is a JSON array containing agent_id, display name, tab name, title, command, working directory, and focus state. An empty array means that the human has not enabled any panes; do not guess pane IDs or attempt to address disabled panes.`,
        inputSchema: {
          type: 'object',
          properties: {},
          additionalProperties: false
        },
        agentTool: true,
        run: () => {
          const agents = zellij.snapshot(state.enabledAgents).panes
            .filter(pane => pane.enabled)
            .map(pane => ({
              agent_id: pane.agentId,
              name: pane.label,
              tab_name: pane.tabName,
              title: pane.title,
              command: pane.command || null,
              cwd: pane.cwd || null,
              focused: pane.focused
            }));
          return JSON.stringify(agents);
        }
      },
      {
        name: 'send_agent_message',
        description: `${ZELLIJ_AGENT_CONTEXT} Send a prompt or task to one enabled agent. Easy MCP writes the text to a unique 0600 temporary file, then uses targeted Zellij paste/input actions to type exactly this instruction into the pane and press Enter: "read instructions from <temporary-path> now". The file is retained for up to one hour so the pane can read it and stale files are cleaned automatically. This tool submits input but does not wait for the agent to finish or return its answer; call read_agent_terminal afterward to inspect progress. The target pane must be enabled and still exist. Do not use a title, tab name, or guessed ID. Sending is blocked while Easy MCP is in read-only mode.`,
        inputSchema: {
          type: 'object',
          properties: {
            agent_id: {
              type: 'string',
              description: 'Exact agent_id from list_agents, in the form tab:<tab-id>/pane:<pane-id>.'
            },
            text: {
              type: 'string',
              description: 'The complete instructions to place in the temporary file for the agent to read. Must be non-empty; maximum 100 KiB UTF-8.'
            }
          },
          required: ['agent_id', 'text'],
          additionalProperties: false
        },
        agentTool: true,
        write: true,
        run: async ({ agent_id, text }) => {
          const result = await zellij.sendMessage(agent_id, state.enabledAgents, text);
          return `Sent instructions to ${result.pane} (${result.bytes} bytes). Temporary file: ${result.path}`;
        }
      },
      {
        name: 'read_agent_terminal',
        description: `${ZELLIJ_AGENT_CONTEXT} Read terminal evidence from one enabled agent. Easy MCP asks Zellij for the pane's full retained scrollback, removes terminal styling/control sequences, and returns only the final requested lines. This is raw terminal output, not a parsed status or an agent response; use it to verify whether the agent received instructions, inspect logs, or determine what it is currently doing. A pane may disappear or be replaced, so treat its output as observational and use the current agent_id from list_agents. The result is limited to at most 1,000 lines and defaults to 50.`,
        inputSchema: {
          type: 'object',
          properties: {
            agent_id: {
              type: 'string',
              description: 'Exact agent_id from list_agents, in the form tab:<tab-id>/pane:<pane-id>.'
            },
            lines: {
              type: 'integer',
              minimum: 1,
              maximum: 1000,
              default: 50,
              description: 'Number of final scrollback lines to return. Defaults to 50; maximum 1000.'
            }
          },
          required: ['agent_id'],
          additionalProperties: false
        },
        agentTool: true,
        run: async ({ agent_id, lines }) => {
          const result = await zellij.readTerminal(agent_id, state.enabledAgents, lines);
          return `Agent: ${result.pane}\n\n${result.lines || '(terminal is empty)'}`;
        }
      }
    );
  }

  return tools;
}

const READ_ONLY_TOOLS = new Set([
  'read_file', 'read_files', 'list_directory', 'search_files', 'get_file_info',
  'job_status', 'list_jobs', 'git_status', 'git_diff', 'fetch_url', 'get_current_project',
  'agent_status', 'list_agents', 'read_agent_terminal'
]);

function toolList(tools, skipJail, state = {}) {
  // The AI must not move its own jail: set_project is hidden while the folder
  // jail is on (the human switches projects in the dashboard instead).
  const disabled = new Set(Array.isArray(state.disabledTools) ? state.disabledTools : []);
  return tools.filter(t => !disabled.has(t.name) && (skipJail || t.name !== 'set_project')).map(t => ({
    name: t.name,
    description: t.agentTool ? t.description : `${MCP_TOOL_CONTEXT}\n\n${t.description}`,
    inputSchema: t.inputSchema,
    annotations: READ_ONLY_TOOLS.has(t.name)
      ? { readOnlyHint: true, destructiveHint: false, openWorldHint: t.name === 'fetch_url' }
      : { readOnlyHint: false, destructiveHint: true, openWorldHint: false }
  }));
}

async function callTool(tools, name, toolArgs, state) {
  const tool = tools.find(t => t.name === name);
  if (!tool) throw new Error(`Unknown tool: ${name}`);
  if (Array.isArray(state.disabledTools) && state.disabledTools.includes(name)) {
    throw new Error(`Tool is disabled: ${name}`);
  }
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
