import { catRegistry } from '@cat-cafe/shared';
import type { AcpMcpServer } from '../../../domains/cats/services/agents/providers/acp/types.js';
import { usesDelegatedAcpProfile } from '../../cat-account-binding.js';
import { resolveBinaryRoot } from '../capability-orchestrator.js';
import { assertMappedCapabilitySource, resolveInvokeCapabilityRoot } from '../invoke-capability-root.js';
import { readInvocationMcpConfig } from '../invoke-mcp-config.js';
import { isRetiredHostMcpDescriptor } from '../mcp-constants.js';
import { captureSessionMcpServers } from './acp-mcp-materialization.js';
import { resolveAcpMcpServers, resolveDisabledServerIds, resolveUserProjectMcpServers } from './acp-mcp-resolver.js';

/** Share source admission between normal turns and the definition-only check. */
export async function captureAcpMcpSources(input: {
  projectRoot: string;
  catId: string;
  mcpSupport: boolean;
  mcpWhitelist: readonly string[] | null;
  userProjectRoot?: string;
  legacyServers?: AcpMcpServer[];
  explicitExternalMcpOnly?: boolean;
}) {
  const { projectRoot, catId, mcpSupport, mcpWhitelist, userProjectRoot } = input;
  const binaryRoot = resolveBinaryRoot(projectRoot);
  const explicitExternalMcpOnly =
    input.explicitExternalMcpOnly ?? usesDelegatedAcpProfile(catRegistry.tryGet(catId)?.config);
  let servers: AcpMcpServer[];
  if (!mcpSupport) servers = [];
  else if (mcpWhitelist !== null) {
    const capabilitiesRoot = await resolveInvokeCapabilityRoot(binaryRoot);
    const { config, configSourceRoot, accessScope } = readInvocationMcpConfig(capabilitiesRoot, userProjectRoot);
    assertMappedCapabilitySource(config !== null, binaryRoot, capabilitiesRoot);
    const skipPluginProjection = explicitExternalMcpOnly && mcpWhitelist.length === 0;
    const disabled = resolveDisabledServerIds(projectRoot, catId, config, { accessScope, skipPluginProjection });
    servers = await resolveAcpMcpServers(projectRoot, [...mcpWhitelist], {
      mcpSupport,
      disabledServerIds: disabled,
      catId,
      capabilitiesConfig: config,
      configSourceRoot,
      accessScope,
      ...(explicitExternalMcpOnly ? { explicitExternalMcpOnly: true, userProjectRoot } : {}),
    });
  } else servers = input.legacyServers ?? [];
  if (mcpSupport && !explicitExternalMcpOnly && userProjectRoot && userProjectRoot !== projectRoot) {
    const names = new Set(servers.map((server) => server.name));
    servers = [...servers, ...resolveUserProjectMcpServers(userProjectRoot, names)];
  }
  return captureSessionMcpServers(
    servers.filter((server) => !('command' in server && isRetiredHostMcpDescriptor(server.name, server, binaryRoot))),
  );
}
