import { win32 } from 'node:path';
import type { CatConfig } from '@cat-cafe/shared';
import { isDshLauncher } from '@cat-cafe/shared/dsh-launcher';
import type { AcpVariantConfig } from '@clowder-ai/agent-contract';
import type { AgentRegistrationFailure } from '../../cats/services/agents/registry/AgentServiceUnavailableError.js';
import type { SessionImplementationRef } from '../../cats/services/agents/session-contract/implementation-registry.js';

const firstPartyAgentNames = new Map([
  ['anthropic', 'Claude Code'],
  ['openai', 'Codex'],
  ['google', 'AGY'],
  ['kimi', 'Kimi'],
  ['opencode', 'OpenCode'],
]);

/** A first-party member in the Windows cutover process must not enter its legacy Host adapter. */
export function windowsPluginAgentBindingFailure(
  enabled: boolean,
  member: Pick<CatConfig, 'clientId' | 'carrier' | 'agentProvider'>,
  acp: Pick<AcpVariantConfig, 'agentProvider' | 'command' | 'startupArgs'> | undefined,
  ref: SessionImplementationRef | undefined,
): AgentRegistrationFailure | undefined {
  if (!enabled) return;
  const choice = member.agentProvider === undefined ? acp?.agentProvider : member.agentProvider;
  if (ref && 'pluginId' in ref && choice !== null) return;

  let name = firstPartyAgentNames.get(member.clientId ?? '');
  if (member.carrier === 'acp' && acp) {
    if (isDshLauncher(acp.command, acp.startupArgs)) name = 'DeepSeek Harness';
    else if (/^agy(?:\.exe)?$/i.test(win32.basename(acp.command)) && acp.startupArgs[0] === 'acp') name = 'AGY';
  }
  if (!name) return;
  return {
    code: 'AGENT_PLUGIN_BINDING_REQUIRED',
    message: '请在成员设置的运行方式中选择并保存受支持的 ' + name + ' 独立 Agent 插件。',
  };
}
