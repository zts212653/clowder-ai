import { resolveBinaryRoot } from '../../../../../../../config/capabilities/capability-orchestrator.js';
import {
  assertMappedCapabilitySource,
  resolveInvokeCapabilityRoot,
} from '../../../../../../../config/capabilities/invoke-capability-root.js';
import { readInvocationMcpConfig } from '../../../../../../../config/capabilities/invoke-mcp-config.js';
import {
  resolveAcpMcpServers,
  resolveAcpUserProjectExcludeNames,
  resolveDisabledServerIds,
  resolveUserProjectMcpServers,
} from '../acp-mcp-resolver.js';
import { captureSessionMcpServers } from '../acp-session-env.js';
import type { AcpMcpServer } from '../types.js';

/** Share source admission between normal turns and the definition-only check. */
export async function captureAcpMcpSources(input: {
  projectRoot: string;
  catId: string;
  mcpSupport: boolean;
  mcpWhitelist: readonly string[] | null;
  userProjectRoot?: string;
  legacyServers?: AcpMcpServer[];
  /**
   * Opt-in (default false): when true (standard Kimi preload-adapted launches),
   * enable Host single-source takeover of project-root `.mcp.json` for same-root
   * and Git-root subdirectories. When omitted or false (DSH connection checks,
   * custom Kimi wrappers, HTTP-stream / other ACP clients), retain the original
   * `userProjectRoot !== projectRoot` direct `.mcp.json` merge only.
   */
  includeExtendedProjectMcp?: boolean;
}) {
  const { projectRoot, catId, mcpSupport, mcpWhitelist, userProjectRoot } = input;
  const includeExtended = input.includeExtendedProjectMcp === true;
  let servers: AcpMcpServer[];
  let disabled: ReadonlySet<string> | undefined;
  if (!mcpSupport) servers = [];
  else if (mcpWhitelist !== null) {
    const binaryRoot = resolveBinaryRoot(projectRoot);
    const capabilitiesRoot = await resolveInvokeCapabilityRoot(binaryRoot);
    const { config, configSourceRoot, accessScope } = readInvocationMcpConfig(capabilitiesRoot, userProjectRoot);
    assertMappedCapabilitySource(config !== null, binaryRoot, capabilitiesRoot);
    disabled = resolveDisabledServerIds(projectRoot, catId, config, { accessScope });
    servers = await resolveAcpMcpServers(projectRoot, [...mcpWhitelist], undefined, {
      mcpSupport,
      disabledServerIds: disabled,
      catId,
      capabilitiesConfig: config,
      configSourceRoot,
      accessScope,
    });
  } else servers = input.legacyServers ?? [];
  if (mcpSupport && userProjectRoot && (includeExtended || userProjectRoot !== projectRoot)) {
    const names = resolveAcpUserProjectExcludeNames(
      servers.map((server) => server.name),
      disabled,
    );
    servers = [
      ...servers,
      ...resolveUserProjectMcpServers(userProjectRoot, names, {
        hostProjectRoot: projectRoot,
        allowGitRootFallback: includeExtended,
      }),
    ];
  }
  return captureSessionMcpServers(servers);
}
