import type { SharedMcpFamily } from '@cat-cafe/mcp-server/dist/shared-invocation-context.js';
import { catRegistry } from '@cat-cafe/shared';
import { resolveActiveProjectRoot } from '../../utils/active-project-root.js';
import { getRegisteredAcpConfig } from '../cat-config-loader.js';
import { resolveAcpMcpServers, resolveDisabledServerIds } from './agent-mcp/acp-mcp-resolver.js';
import { resolveBinaryRoot, resolveServersForCat } from './capability-orchestrator.js';
import { assertMappedCapabilitySource } from './invoke-capability-root.js';
import { readInvocationMcpConfig } from './invoke-mcp-config.js';
import { CAT_CAFE_SPLIT_ENTRYPOINTS, isManagedCatCafeSplit } from './mcp-constants.js';

/** One canonical configuration resolution for the launch bound and each currentness check. */
export async function resolveConfiguredMemberMcpFamilies(
  capabilityRoot: string,
  catId: string,
  workingDirectory?: string,
): Promise<readonly SharedMcpFamily[]> {
  // Member liveness/config belongs to the loaded runtime registry, never the
  // directory that owns persistent or project-local capability settings.
  const member = catRegistry.tryGet(catId)?.config;
  if (member?.mcpSupport !== true) return [];
  const memberRoot = resolveActiveProjectRoot();
  const acp = member.carrier === 'acp' ? getRegisteredAcpConfig(catId, memberRoot) : undefined;
  if (member.carrier === 'acp' && !acp) return [];
  const { config, configSourceRoot, accessScope } = readInvocationMcpConfig(capabilityRoot, workingDirectory);
  assertMappedCapabilitySource(config !== null, resolveBinaryRoot(capabilityRoot), capabilityRoot);
  let names: string[];
  if (acp) {
    const whitelist = acp.mcpWhitelist ?? [];
    const servers = await resolveAcpMcpServers(memberRoot, whitelist, {
      mcpSupport: true,
      catId,
      capabilitiesConfig: config,
      configSourceRoot,
      accessScope,
      disabledServerIds: resolveDisabledServerIds(memberRoot, catId, config, { accessScope }),
    });
    names = servers.map((server) => server.name);
  } else {
    // A clean instance persists an empty capability document. That is an uninitialised member,
    // not an instruction to run without the Host's collaboration families: resolveMemberMcp()
    // publishes the same five-family fallback, so the gateway's launch bound must admit it too.
    const uninitialised = config !== null && config.capabilities.length === 0;
    names =
      config && !uninitialised
        ? resolveServersForCat(config, catId, { accessScope })
            .filter((server) => server.enabled && isManagedCatCafeSplit(server))
            .map((server) => server.name)
        : [...CAT_CAFE_SPLIT_ENTRYPOINTS.keys()];
  }
  return [
    ...new Set(
      names.flatMap((name) => {
        const entry = CAT_CAFE_SPLIT_ENTRYPOINTS.get(name);
        return entry ? [entry.slice(0, -3) as SharedMcpFamily] : [];
      }),
    ),
  ];
}
