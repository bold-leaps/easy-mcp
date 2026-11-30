'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { resolveInProject, relOf } = require('./security');

const ROOT = path.join(os.tmpdir(), 'easy-mcp-agent-tasks');
const MAX_TASKS = 100;
const MAX_RESULT_BYTES = 100 * 1024;
const tasks = new Map();

function atomicJson(file, value) {
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2), { mode: 0o600 });
  fs.renameSync(tmp, file);
}

function prune() {
  const cutoff = Date.now() - 24 * 60 * 60 * 1000;
  for (const [id, task] of tasks) if (task.created_ms < cutoff) {
    tasks.delete(id);
    try { fs.unlinkSync(task.result_path); } catch {}
  }
  while (tasks.size > MAX_TASKS) tasks.delete(tasks.keys().next().value);
}

function validateResult(task, value, projectRoot) {
  if (!value || value.task_id !== task.task_id || typeof value.state !== 'string') return null;
  const allowed = new Set(['acknowledged', 'running', 'completed', 'failed', 'cancelled']);
  if (!allowed.has(value.state)) return null;
  const result = {
    task_id: task.task_id,
    state: value.state,
    summary: typeof value.summary === 'string' ? value.summary.slice(0, 20000) : '',
    error: typeof value.error === 'string' ? value.error.slice(0, 10000) : null,
    timestamps: value.timestamps && typeof value.timestamps === 'object' ? value.timestamps : {},
    artifacts: []
  };
  if (Array.isArray(value.artifacts)) {
    for (const item of value.artifacts.slice(0, 50)) {
      if (typeof item !== 'string' || item.length > 1000) continue;
      try {
        const abs = resolveInProject(item, projectRoot, false);
        result.artifacts.push(relOf(abs, projectRoot));
      } catch {}
    }
  }
  return result;
}

async function createTask({ zellij, agentId, enabledAgents, text, allowInterrupt, projectRoot }) {
  const message = String(text || '');
  if (!message.trim()) throw new Error('text is required');
  if (Buffer.byteLength(message) > 100 * 1024) throw new Error('text is too large (limit 100 KiB)');
  prune();
  fs.mkdirSync(ROOT, { recursive: true, mode: 0o700 });
  const taskId = crypto.randomUUID();
  const resultPath = path.join(ROOT, `${taskId}.json`);
  const task = { task_id: taskId, agent_id: agentId, result_path: resultPath, created_ms: Date.now(), state: 'submitted' };
  const contract = `This is a structured Easy MCP task. Task ID: ${taskId}. First acknowledge by atomically writing JSON to ${resultPath} with {"task_id":"${taskId}","state":"acknowledged","summary":"...","timestamps":{"acknowledged":"<ISO-8601>"}}. Then execute the user's imperative instructions. While working, replace it with state running. Finish with state completed, failed, or cancelled, a concise untrusted summary, optional error, timestamps, and an artifacts array containing only project-relative paths. Do not claim supervisor verification; only the supervisor can verify artifacts. The result JSON must be written atomically and must not contain secrets.\n\nUser task:\n${message}`;
  const delivery = await zellij.sendMessage(agentId, enabledAgents, contract, { allow_interrupt: allowInterrupt === true });
  task.request_id = delivery.request_id;
  tasks.set(taskId, task);
  return { task_id: taskId, request_id: delivery.request_id, agent_id: agentId, result_path: resultPath, state: 'submitted' };
}

function getTask(taskId, projectRoot, enabledAgents = null) {
  prune();
  const task = tasks.get(String(taskId || ''));
  if (!task) throw new Error(`Unknown task_id: ${taskId}`);
  if (Array.isArray(enabledAgents) && !enabledAgents.includes(task.agent_id)) throw new Error('Task target is no longer enabled');
  let result = null;
  try {
    const stat = fs.statSync(task.result_path);
    if (stat.size <= MAX_RESULT_BYTES) result = validateResult(task, JSON.parse(fs.readFileSync(task.result_path, 'utf8')), projectRoot);
  } catch {}
  return { task_id: task.task_id, request_id: task.request_id || null, agent_id: task.agent_id, state: result?.state || task.state, result_available: Boolean(result), submitted_at: new Date(task.created_ms).toISOString(), result: result || null };
}

function getTaskResult(taskId, projectRoot, enabledAgents = null) {
  const status = getTask(taskId, projectRoot, enabledAgents);
  if (!status.result) throw new Error(`Task ${taskId} has no valid agent result yet; current state is ${status.state}`);
  if (!['completed', 'failed', 'cancelled'].includes(status.result.state)) throw new Error(`Task ${taskId} is not terminal; current state is ${status.result.state}`);
  return status;
}

module.exports = { createTask, getTask, getTaskResult };
