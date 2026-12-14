import type { RuntimeChoice } from './member-runtime-draft';
/** Manual fallbacks for supported clients. */
export const MANUAL_RUNTIME_CHOICES: RuntimeChoice[] = [
  ['anthropic', 'Claude Code'],
  ['openai', 'Codex'],
  ['google', 'AGY Native'],
  ['kimi', 'Kimi'],
  ['opencode', 'OpenCode'],
  ['acp', '自定义 ACP'],
].map(([clientId, label]) => ({
  id: `manual:${clientId}`,
  label,
  clientId: clientId as RuntimeChoice['clientId'],
  installed: false,
  models: [],
  ...(clientId === 'google' ? { agyCarrier: 'native' as const } : {}),
  ...(clientId === 'acp' ? { acp: { command: '', startupArgs: [] } } : {}),
}));
