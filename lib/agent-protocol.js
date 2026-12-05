'use strict';

// These are the public vocabulary used by agent_status and the agent delivery
// tools. Keep the values here in sync with the classifier and schemas.
const EXECUTION_STATUSES = ['working', 'waiting_for_input', 'compacting_context', 'idle', 'exited', 'unavailable', 'unknown'];
const INPUT_READINESS = ['ready', 'draft_present', 'not_ready', 'unknown'];
const INPUT_SAFETY = ['safe_to_prompt', 'defer_background_work', 'requires_explicit_interrupt', 'unknown'];
const SUBMISSION_MODES = ['auto', 'queue', 'steer', 'interrupt'];
const DELIVERY_STATES = ['submitted', 'acknowledged', 'unknown', 'target_unavailable', 'target_replaced'];
const TASK_STATES = ['submitted', 'acknowledged', 'running', 'completed', 'failed', 'cancelled', 'unknown'];
const VERIFICATION_OUTCOMES = ['verified', 'rejected'];
const GOAL_STATES = ['active', 'paused', 'achieved', 'budget_limited', 'blocked', 'failed', 'cleared', 'unknown'];

const AGENT_STATUS_SCHEMA = {
  type: 'object',
  properties: {
    available: { type: 'boolean' },
    agents: { type: 'array', items: { $ref: '#/$defs/agentStatus' } }
  },
  required: ['available', 'agents'],
  additionalProperties: false,
  $defs: {
    agentStatus: {
      type: 'object',
      properties: {
        agent_id: { type: 'string' }, name: { type: ['string', 'null'] }, tab_name: { type: ['string', 'null'] },
        title: { type: ['string', 'null'] }, command: { type: ['string', 'null'] }, cwd: { type: ['string', 'null'] },
        focused: { type: 'boolean' }, focused_in_tab: { type: 'boolean' }, focus_scope: { type: 'string' },
        pane_cwd: { type: ['string', 'null'] }, cwd_note: { type: 'string' }, child_cwd: { type: ['string', 'null'] },
        child_cwd_source: { type: 'string' }, status: { enum: EXECUTION_STATUSES }, accepts_input: { type: ['boolean', 'null'] },
        input_mode: { type: 'string' }, input_readiness: { enum: INPUT_READINESS }, input_safety: { enum: INPUT_SAFETY },
        foreground_input_ready: { type: ['boolean', 'null'] }, background_working: { type: ['boolean', 'null'] },
        submission_modes: { type: 'array', items: { enum: SUBMISSION_MODES } },
        selected_submission_mode: { type: ['string', 'null'], enum: [...SUBMISSION_MODES, null] },
        draft_present: { type: 'boolean' }, detector: { type: 'string' }, signals: { type: 'array', description: 'Unique privacy-safe evidence labels; ambiguous or historical composer text is reported as unknown.', items: { type: 'string' } },
        confidence: { type: 'number', minimum: 0, maximum: 1 }, observed_at: { type: 'string', description: 'Timestamp of the terminal observation.' },
        context_fault: { type: ['object', 'null'], description: 'Ephemeral, suggest-only 413 terminal observation; task and session identity are unknown unless independently verified.', properties: { fault_id: { type: 'string' }, observation_state: { enum: ['detected', 'unknown'] }, category: { type: 'string' }, http_status: { const: 413 }, source: { type: 'string' }, diagnosis: { type: 'string' }, observed_at: { type: 'string' }, adapter: { type: 'string' }, agent_id: { type: ['string', 'null'] }, session_identity_state: { type: 'string' }, task_identity_state: { type: 'string' }, scope: { type: 'string' }, confidence: { type: 'number', minimum: 0, maximum: 1 }, retryability: { type: 'string' }, context_exhausted: { type: ['boolean', 'null'] }, evidence: { type: 'string' }, recovery_actions: { type: 'array', items: { type: 'string' } } }, required: ['fault_id', 'observation_state', 'category', 'http_status', 'source', 'diagnosis', 'observed_at', 'adapter', 'session_identity_state', 'task_identity_state', 'scope', 'confidence', 'retryability', 'context_exhausted', 'evidence'], additionalProperties: true },
        error: { type: 'string' }
      },
      required: ['agent_id', 'status', 'accepts_input', 'input_readiness', 'input_safety', 'submission_modes', 'draft_present', 'detector', 'signals', 'confidence', 'observed_at'],
      additionalProperties: true
    }
  }
};

const AGENT_LIST_SCHEMA = {
  type: 'object',
  properties: {
    agents: {
      type: 'array',
      items: {
        type: 'object',
        properties: {
          agent_id: { type: 'string' }, name: { type: 'string' }, tab_name: { type: 'string' }, title: { type: ['string', 'null'] },
          command: { type: ['string', 'null'] }, cwd: { type: ['string', 'null'] }, pane_cwd: { type: ['string', 'null'] },
          cwd_note: { type: 'string' }, child_cwd: { type: ['string', 'null'] }, child_cwd_source: { type: 'string' },
          focused: { type: 'boolean' }, focused_in_tab: { type: 'boolean' }, focus_scope: { type: 'string' }
        },
        required: ['agent_id', 'name', 'tab_name', 'focus_scope', 'pane_cwd', 'cwd_note'],
        additionalProperties: true
      }
    }
  },
  required: ['agents'],
  additionalProperties: false
};

const DELIVERY_SCHEMA = {
  type: 'object',
  properties: {
    request_id: { type: 'string' }, agent_id: { type: 'string' }, pane: { type: ['string', 'null'] },
    target_signature: { type: ['string', 'null'] }, path: { type: ['string', 'null'] }, bytes: { type: ['integer', 'null'] },
    delivery_state: { enum: DELIVERY_STATES }, transport_state: { type: 'string' }, submission_mode: { enum: SUBMISSION_MODES },
    submission_semantics: { type: 'string' }, correlation_key: { type: ['string', 'null'] }, evidence: { type: ['string', 'null', 'array'] }, evidence_note: { type: ['string', 'null'] },
    force_submit_status: { type: ['string', 'null'] }, force_submit_attempts: { type: 'array', items: { type: 'object' } },
    availability: { type: 'object', properties: { state: { enum: ['available', 'temporarily_missing', 'target_replaced', 'target_unavailable'] }, reason: { type: 'string' }, confidence: { type: 'number', minimum: 0, maximum: 1 }, observed_at: { type: 'string' } }, required: ['state', 'reason', 'confidence', 'observed_at'], additionalProperties: false }
  },
  required: ['request_id', 'agent_id', 'delivery_state'],
  additionalProperties: true
};

const TASK_STATUS_SCHEMA = {
  type: 'object',
  properties: {
    task_id: { type: 'string' }, request_id: { type: ['string', 'null'] }, agent_id: { type: 'string' },
    target: { type: ['object', 'null'] }, target_signature: { type: ['string', 'null'] }, project_root: { type: ['string', 'null'] }, state: { enum: TASK_STATES },
    result_contract_version: { type: 'integer' }, server_submitted_at: { type: ['string', 'null'] }, result_available: { type: 'boolean' }, submitted_at: { type: ['string', 'null'] }, evidence: { type: 'string' },
    snapshots: { type: 'array', items: { type: 'object' } }, result: { type: ['object', 'null'] },
    lifecycle_observations: { type: 'array', items: { type: 'object' } }, timestamp_diagnostics: { type: 'array', items: { type: 'object' } }, timestamp_corrections: { type: 'array', items: { type: 'object' } },
    agent_reports: { type: 'array', items: { type: 'object' } },
    supervisor_verification: { type: ['object', 'null'] }
  },
  required: ['task_id', 'agent_id', 'project_root', 'state', 'result_available', 'submitted_at', 'evidence', 'snapshots'],
  additionalProperties: true
};

const TASK_SUBMISSION_SCHEMA = {
  type: 'object',
  properties: {
    task_id: { type: 'string' }, request_id: { type: 'string' }, agent_id: { type: 'string' }, result_path: { type: 'string' }, server_submitted_at: { type: 'string' },
    state: { enum: ['submitted'] }, submission_mode: { enum: SUBMISSION_MODES }, submission_semantics: { type: 'string' }
  },
  required: ['task_id', 'request_id', 'agent_id', 'result_path', 'state'],
  additionalProperties: false
};

const CAPABILITIES_SCHEMA = {
  type: 'object',
  properties: {
    version: { type: 'string' }, catalog_revision: { type: 'string', description: 'Additive MCP catalog/schema revision; refresh tools/list when it changes.' }, agent_enablement_policy: { enum: ['memory_only', 'remembered_opt_in'] }, project_root: { type: 'string' }, read_only: { type: 'boolean' }, shell_enabled: { type: 'boolean' },
    folder_jail_enabled: { type: 'boolean' }, git_commit_enabled: { type: 'boolean' }, git_commit_supported: { type: 'boolean' }, agent_task_reporting_enabled: { type: 'boolean' }, native_agent_interfaces_supported: { type: 'boolean' }, allow_unknown_readiness: { type: 'boolean' }, installation_id: { type: 'string' }, workspace_id: { type: 'string' }, restoration: { type: 'object' }, enabled_agents: { type: 'array', items: { type: 'string' } },
    discoverable_tools: { type: 'array', items: { type: 'string' } }, callable_tools: { type: 'array', items: { type: 'string' } }, native_adapter_manifests: { type: 'array', items: { type: 'object' } },
    issue_reporting: { type: 'object' }, unavailable_reasons: { type: 'object', additionalProperties: { type: 'string' } }, limitations: { type: 'array', items: { type: 'string' } }
  },
  required: ['version', 'catalog_revision', 'agent_enablement_policy', 'project_root', 'read_only', 'shell_enabled', 'folder_jail_enabled', 'git_commit_enabled', 'git_commit_supported', 'agent_task_reporting_enabled', 'native_agent_interfaces_supported', 'allow_unknown_readiness', 'enabled_agents', 'discoverable_tools', 'callable_tools', 'native_adapter_manifests', 'unavailable_reasons', 'limitations'],
  additionalProperties: false
};

const GIT_COMMIT_PREVIEW_SCHEMA = {
  type: 'object',
  properties: {
    state: { enum: ['refused', 'previewed'] }, preview_id: { type: 'string' }, expires_at: { type: 'string' },
    repository: { type: 'string' }, repository_identity: { type: 'string' }, branch: { type: 'string' }, head: { type: 'string' },
    selected: { type: 'array', items: { type: 'object' } }, content_fingerprint: { type: 'string' }, diff_summary: { type: 'string' },
    warnings: { type: 'array', items: { type: 'string' } }, effective_permission: { type: 'string' }, no_changes: { type: 'boolean' },
    error_code: { type: 'string' }, error: { type: 'string' }, hazards: { type: 'array', items: { type: 'string' } }
  },
  required: ['state'], additionalProperties: true
};
const GIT_COMMIT_SCHEMA = {
  type: 'object', properties: {
    state: { enum: ['committed', 'refused', 'no_changes', 'unknown'] }, operation_id: { type: 'string' }, repository: { type: 'string' },
    branch: { type: 'string' }, previous_head: { type: 'string' }, commit_hash: { type: ['string', 'null'] }, exact_paths: { type: 'array', items: { type: 'string' } },
    remaining_change_count: { type: 'integer' }, receipt_utc: { type: 'string' }, evidence: { type: 'string' }, error_code: { type: 'string' }, error: { type: 'string' }
  }, required: ['state'], additionalProperties: true
};
const GIT_COMMIT_STATUS_SCHEMA = { type: 'object', properties: { operation_id: { type: 'string' }, state: { type: 'string' }, commit_hash: { type: ['string', 'null'] }, error_code: { type: 'string' } }, required: ['state'], additionalProperties: true };
const GOAL_CAPABILITY_SCHEMA = { type: 'object', properties: { supported: { type: 'boolean' }, client_family: { type: ['string', 'null'] }, client_version: { type: ['string', 'null'] }, operations: { type: 'array', items: { enum: ['pause', 'resume', 'clear'] } }, max_chars: { type: 'integer' }, max_bytes: { type: 'integer' }, reason: { type: ['string', 'null'] } }, required: ['supported', 'operations', 'max_chars', 'max_bytes', 'reason'], additionalProperties: false };
const GOAL_STATUS_SCHEMA = { type: 'object', properties: { goal_id: { type: 'string' }, agent_id: { type: 'string' }, goal_text: { type: 'string' }, state: { enum: GOAL_STATES }, revision: { type: ['integer', 'null'] }, observed_at: { type: 'string' } }, required: ['state'], additionalProperties: true };
const BROWSER_ENVELOPE_SCHEMA = { type: 'object', properties: { protocol_version: { const: 1 }, kind: { enum: ['task_assignment', 'task_event', 'supervisor_wakeup', 'human_message', 'control_notice'] }, event_id: { type: 'string' }, revision: { type: 'integer', minimum: 1 }, scope: { type: 'object' }, role_intent: { enum: ['supervisor', 'worker'] }, assignment_id: { type: ['string', 'null'] }, payload: { type: 'object' } }, required: ['protocol_version', 'kind', 'event_id', 'revision', 'scope', 'role_intent', 'payload'], additionalProperties: false };

module.exports = {
  EXECUTION_STATUSES, INPUT_READINESS, INPUT_SAFETY, SUBMISSION_MODES, DELIVERY_STATES, TASK_STATES, VERIFICATION_OUTCOMES,
  AGENT_STATUS_SCHEMA, AGENT_LIST_SCHEMA, DELIVERY_SCHEMA, TASK_STATUS_SCHEMA, TASK_SUBMISSION_SCHEMA, CAPABILITIES_SCHEMA, GIT_COMMIT_PREVIEW_SCHEMA, GIT_COMMIT_SCHEMA, GIT_COMMIT_STATUS_SCHEMA, GOAL_STATES, GOAL_CAPABILITY_SCHEMA, GOAL_STATUS_SCHEMA, BROWSER_ENVELOPE_SCHEMA
};
