import { win32 } from 'node:path';
import type { CatConfig } from '@cat-cafe/shared';
import { type AcpVariantConfig, agentAdapterLegacyAcpSchema } from '@clowder-ai/agent-contract';
import type { AgentRegistrationFailure } from '../../cats/services/agents/registry/AgentServiceUnavailableError.js';
import { retiredAgentExecutionFailure } from '../../cats/services/agents/registry/retired-agent-execution.js';
import type { SessionImplementationRef } from '../../cats/services/agents/session-contract/implementation-registry.js';
import { BUNDLED_AGENT_DEFINITIONS } from '../bundled-plugin-definitions.js';

const reservedBindings = BUNDLED_AGENT_DEFINITIONS.flatMap(({ manifest, producer }) =>
  producer.adapterDeclaration.adapters.map(({ clientId, implicitBinding, legacyAcp }) => {
    const migration = agentAdapterLegacyAcpSchema.optional().parse(legacyAcp);
    return { clientId, implicitBinding, label: migration?.label ?? manifest.name, launchers: migration?.launchers };
  }),
);

/** Retired clients stay unavailable, and first-party members require a plugin binding. */
export function windowsPluginAgentBindingFailure(
  enabled: boolean,
  member: Pick<CatConfig, 'clientId' | 'carrier' | 'agentProvider'>,
  acp:
    | Pick<AcpVariantConfig, 'agentProvider' | 'command' | 'startupArgs' | 'protocolAdapter' | 'transport'>
    | undefined,
  ref: SessionImplementationRef | undefined,
): AgentRegistrationFailure | undefined {
  const retired = retiredAgentExecutionFailure(member, acp);
  if (retired) return retired;
  if (!enabled) return;
  const choice = member.agentProvider === undefined ? acp?.agentProvider : member.agentProvider;
  if (ref && 'pluginId' in ref && choice !== null) return;

  let name = reservedBindings.find(
    ({ clientId, implicitBinding }) => clientId === member.clientId && implicitBinding !== false,
  )?.label;
  if (member.carrier === 'acp' && acp) {
    const executable = win32
      .basename(acp.command)
      .toLowerCase()
      .replace(/\.(?:exe|cmd|bat)$/, '');
    const legacy = reservedBindings.find(({ launchers }) =>
      launchers?.some(
        (launcher) =>
          launcher.executable === executable &&
          (launcher.args ?? []).every((rule) => {
            const arg = rule.index === undefined ? undefined : acp.startupArgs[rule.index];
            if ('equals' in rule)
              return rule.index === undefined ? acp.startupArgs.includes(rule.equals) : arg === rule.equals;
            if (!arg) return false;
            if ('pathSuffix' in rule) {
              const path = arg.replaceAll('\\', '/').toLowerCase();
              const suffix = rule.pathSuffix.toLowerCase();
              return path === suffix || path.endsWith('/' + suffix);
            }
            return (
              win32.normalize(arg).toLowerCase() ===
              win32.join(win32.dirname(acp.command), rule.besideExecutable).toLowerCase()
            );
          }),
      ),
    );
    name = legacy?.label ?? name;
  }
  if (!name) return;
  return {
    code: 'AGENT_PLUGIN_BINDING_REQUIRED',
    message: '请在成员设置的运行方式中选择并保存受支持的 ' + name + ' 独立 Agent 插件。',
  };
}
