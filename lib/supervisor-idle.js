'use strict';

// A target is free for a new instruction only when every safety dimension is
// explicit. A working pane with a safe steer mode remains occupied.
function isStrictIdleStart(agent, expectedAgentId) {
  if (!agent || typeof expectedAgentId !== 'string' || agent.agent_id !== expectedAgentId) return false;
  if (agent.input_readiness !== 'ready' || agent.input_safety !== 'safe_to_prompt') return false;
  if (!['idle', 'waiting_for_input'].includes(agent.status)) return false;
  if (agent.execution_state != null && !['idle', 'waiting_for_input'].includes(agent.execution_state)) return false;
  if (agent.background_working !== false || agent.draft_present !== false || agent.interactive_menu_state !== 'none') return false;
  if (agent.revoked === true || agent.authorization_revoked === true || agent.target_revoked === true) return false;
  return true;
}

module.exports = { isStrictIdleStart };
