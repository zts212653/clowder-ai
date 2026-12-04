import type { PluginManifest } from '@clowder-ai/plugin-contract';
import { parseAgentProviderDeclaration } from '../cats/services/agents/session-contract/plugin-agent-provider.js';
import { agentAdapterDeclaration } from './declared/agent-adapter-contract.js';

/** Capability admission is independent of catalog, bundled or owner upload provenance. */
export function packageCapabilityRejection(
  manifest: Pick<PluginManifest, 'runtime'>,
  agentProvider: unknown,
  packageRoot: string,
  agentAdapter?: unknown,
): string | undefined {
  if (manifest.runtime && !['builtin', 'stdio'].includes(manifest.runtime.transport))
    return 'Package has no supported Host runtime';
  if (agentAdapter !== undefined) {
    if (agentProvider !== undefined) return 'Package declares two agent contribution protocols';
    if (manifest.runtime?.transport !== 'builtin' || !manifest.runtime.entrypoint)
      return 'Agent adapter requires an executable plugin module';
    if (!agentAdapterDeclaration.safeParse(agentAdapter).success) return 'Invalid Agent adapter declaration';
  }
  if (agentProvider === undefined) return undefined;
  const result = parseAgentProviderDeclaration(agentProvider, { packageRoot });
  return result.ok ? undefined : `Invalid ACP declaration: ${result.reason}`;
}
