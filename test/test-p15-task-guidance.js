'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const storage = fs.mkdtempSync(path.join(os.tmpdir(), 'easy-mcp-p15-task-guidance-'));
process.env.EASY_MCP_AGENT_STORAGE_DIR = path.join(storage, 'storage');
process.env.EASY_MCP_LEGACY_TASK_ROOT = path.join(storage, 'legacy');
const { createTask, getTask } = require('../lib/agent-tasks');
const { MAX_INSTRUCTION_BYTES } = require('../lib/zellij');
const { reportingGuidance } = require('../lib/issue-report-guidance');

test.after(() => fs.rmSync(storage, { recursive: true, force: true }));

test('server guidance is separate from task text and does not change task receipt or user payload identity', async () => {
  const agentId = 'tab:30/pane:31';
  const projectRoot = path.join(storage, 'project');
  fs.mkdirSync(projectRoot);
  const messages = [];
  const zellij = {
    listPanes: () => [{ agentId, tabId: 30, id: 31 }],
    sendMessage: async (target, grants, text) => {
      assert.equal(target, agentId);
      assert.deepEqual(grants, [agentId]);
      messages.push(text);
      return { request_id: 'fixture-request', target_signature: agentId, delivery_state: 'submitted', transport_state: 'submitted' };
    }
  };
  const text = 'Do the fixture task.\nUser-supplied marker: preserve exactly.';
  const input = { zellij, agentId, enabledAgents: [agentId], projectRoot, text, correlationKey: 'fixture-guidance' };
  const result = await createTask(input);
  assert.equal(messages.length, 1);
  assert.ok(messages[0].endsWith('\n\nUser task:\n' + text));
  assert.ok(messages[0].includes('Easy MCP reporting guidance:\n' + reportingGuidance()));
  assert.match(messages[0], /"result_contract_version":2/);
  assert.match(messages[0], /actual current UTC clock/);
  assert.match(messages[0], /only the supervisor can verify artifacts/);
  const receipt = getTask(result.task_id, projectRoot, [agentId], zellij);
  assert.equal(receipt.payload_hash, crypto.createHash('sha256').update(text).digest('hex'));
  assert.equal(receipt.result_contract_version, 2);
  assert.ok(!receipt.result_available);
  const replay = await createTask(input);
  assert.equal(replay.task_id, result.task_id);
  assert.equal(replay.idempotent_replay, true);
  assert.equal(messages.length, 1);

  // The transport bound applies to the complete envelope, not merely the
  // caller text. A rejected envelope must not create another durable task.
  const registry = path.join(storage, 'storage', 'tasks', 'registry.json');
  const before = fs.readFileSync(registry, 'utf8');
  await assert.rejects(createTask({ ...input, correlationKey: 'oversize-envelope', text: 'a'.repeat(MAX_INSTRUCTION_BYTES) }),
    /including the server contract and reporting guidance.*100 KiB/);
  assert.equal(fs.readFileSync(registry, 'utf8'), before);
  assert.equal(messages.length, 1);
});
