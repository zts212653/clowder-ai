import { catRegistry } from '@cat-cafe/shared';
import { captureAcpMcpSources } from '../../../../../config/capabilities/agent-mcp/acp-mcp-source.js';
import { captureInvocationPluginMcpCurrentness } from '../../../../../config/capabilities/invocation-plugin-mcp-view.js';
import { usesDelegatedAcpProfile } from '../../../../../config/cat-account-binding.js';
import { getRegisteredAcpConfig } from '../../../../../config/cat-config-loader.js';
import { resolveActiveProjectRoot } from '../../../../../utils/active-project-root.js';
import type { HostSessionImplementation } from '../../../../cats/services/agents/session-contract/implementation-registry.js';

type CaptureOptions = NonNullable<HostSessionImplementation['captureInvocationOptions']>;

export async function freezeAcpInvocationOptions(catId: string, input: Parameters<CaptureOptions>[0]) {
  const member = catRegistry.tryGet(catId)?.config;
  if (member?.carrier !== 'acp') return {};
  const projectRoot = resolveActiveProjectRoot();
  const acp = getRegisteredAcpConfig(catId, projectRoot, { persistMigrations: false });
  const frozenAcpMcpServers = await captureAcpMcpSources({
    projectRoot,
    catId,
    mcpSupport: input.mcpSupport ?? member.mcpSupport !== false,
    mcpWhitelist: input.mcpWhitelist ?? acp?.mcpWhitelist ?? [],
    userProjectRoot: input.workingDirectory,
    explicitExternalMcpOnly: usesDelegatedAcpProfile(member),
  });
  return {
    frozenAcpMcpServers,
    frozenAcpMcpCurrentness: captureInvocationPluginMcpCurrentness(frozenAcpMcpServers),
  };
}
