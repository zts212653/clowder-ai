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
    const executable = win32.basename(acp.command).toLowerCase().replace(/\.(?:exe|cmd|bat)$/, '');
    const [first, second, third, fourth] = acp.startupArgs;
    if (
      isDshLauncher(acp.command, acp.startupArgs) ||
      (executable === 'deepseek harness' &&
        first === '--expose-internals' &&
        win32.normalize(second ?? '').toLowerCase() ===
          win32.join(win32.dirname(acp.command), 'resources/app.asar/dsh/node_modules/@deepseek-ai/dsh-desktop-host/lib/cli.js').toLowerCase() &&
        third === '--profile' &&
        fourth === 'acp')
    ) {
      name = 'DeepSeek Harness';
    } else if (
      (executable === 'agy' && first === 'acp') ||
      executable === 'agy_acp_server.par' ||
      (executable === 'gemini' && acp.startupArgs.includes('--acp'))
    ) {
      name = 'AGY';
    } else if (first === 'acp' && (executable === 'kimi' || executable === 'opencode')) {
      name = firstPartyAgentNames.get(executable);
    } else if (
      executable === 'node' &&
      second === 'acp' &&
      /(?:^|\/)node_modules\/@moonshot-ai\/kimi-code\/dist\/main\.mjs$/i.test(first?.replaceAll('\\', '/') ?? '')
    ) {
      name = 'Kimi';
    }
  }
  if (!name) return;
  return {
    code: 'AGENT_PLUGIN_BINDING_REQUIRED',
    message: '请在成员设置的运行方式中选择并保存受支持的 ' + name + ' 独立 Agent 插件。',
  };
}
