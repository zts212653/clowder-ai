import type { AgentAccessClientDirectory } from '@clowder-ai/agent-contract';

export const builtInAgentClients: AgentAccessClientDirectory['clients'] = [
  { id: 'anthropic', label: 'Claude' },
  { id: 'openai', label: 'Codex' },
  { id: 'google', label: 'Google / AGY Native' },
  { id: 'kimi', label: 'Kimi' },
  { id: 'opencode', label: 'OpenCode' },
  { id: 'acp', label: 'ACP Client' },
];
