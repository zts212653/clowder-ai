import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { isDeepStrictEqual } from 'node:util';
import type { McpServerDescriptor } from '@cat-cafe/shared';
import {
  SHARED_BROWSER_RESOLVER,
  sharedBrowserStdioServer,
} from '../../../domains/browser/shared-browser-descriptor.js';
import { resolveEnvReferences } from '../../../utils/env-references.js';
import { findMonorepoRoot } from '../../../utils/monorepo-root.js';
import {
  resolveBinaryRoot,
  resolveClientIdForCat,
  resolveDiscoveredVariant,
  resolvePencilCommand,
  resolveServersForCat,
} from '../capability-orchestrator.js';
import { assertMappedCapabilitySource, resolveInvokeCapabilityRoot } from '../invoke-capability-root.js';
import { readInvocationMcpConfig } from '../invoke-mcp-config.js';
import { resolveManagedMcpEntrypoint } from '../managed-mcp-config.js';
import { resolveWorkspaceRoot } from '../mcp-config-adapters.js';
import { CAT_CAFE_SPLIT_ENTRYPOINTS, isManagedCatCafeSplit, resolveCatCafeNodeCommand } from '../mcp-constants.js';
import { resolveMcpArgs, resolveMcpCommand, resolveMcpWorkingDir } from '../mcp-launch-paths.js';
import { pluginMcpEnvironment } from '../plugin-mcp-environment.js';

type CapturedMemberMcpServer = McpServerDescriptor & {
  readonly catCafe: boolean;
  readonly plugin: boolean;
  readonly legacyCodexDiscovery?: true;
  readonly passiveCodexDiscovery?: true;
  readonly memberNativeDiscovery?: true;
  readonly unavailable?: true;
};

export interface NativeMemberMcpPlan {
  readonly available: boolean;
  readonly resolved: boolean;
  readonly globalPolicy?: true;
  readonly allowedWorkspaceDirs: string;
  readonly servers: ReadonlyArray<CapturedMemberMcpServer>;
}

/** Freeze installed commands, project roots and available tools before adding invocation credentials. */
export async function captureNativeMemberMcp(
  catId?: string,
  workingDirectory?: string,
  globalPolicy = false,
): Promise<NativeMemberMcpPlan> {
  const fileDir = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolveBinaryRoot(),
    process.cwd(),
    findMonorepoRoot(fileDir),
    resolve(fileDir, '../../../../..'),
  ].filter((root): root is string => !!root);
  const mcpDistDir = candidates
    .map((root) => resolve(root, 'packages/mcp-server/dist'))
    .find((directory) => existsSync(resolve(directory, 'index.js')));
  if (!mcpDistDir) return { available: false, resolved: false, allowedWorkspaceDirs: '', servers: [] };
  const binaryRoot = resolve(mcpDistDir, '../../..');
  const { resolved, allowedWorkspaceDirs, servers } = await resolveMemberMcp({
    binaryRoot,
    catId,
    workingDirectory,
    globalPolicy,
  });
  return { available: true, resolved, allowedWorkspaceDirs, servers, ...(globalPolicy && { globalPolicy: true }) };
}

export async function resolveMemberMcp({
  binaryRoot,
  catId,
  workingDirectory,
  globalPolicy,
}: {
  binaryRoot: string;
  catId?: string;
  workingDirectory?: string;
  globalPolicy?: boolean;
}) {
  const capabilityRoot = await resolveInvokeCapabilityRoot(binaryRoot);
  const allowedWorkspaceDirs = resolveWorkspaceRoot(workingDirectory);
  const servers: CapturedMemberMcpServer[] = [];
  let resolved = false;
  let configured = 0;
  const configuredNames: string[] = [];
  const managedNames: string[] = [];
  try {
    const { config, configSourceRoot, accessScope } = readInvocationMcpConfig(
      capabilityRoot,
      globalPolicy ? undefined : workingDirectory,
    );
    configured = config?.capabilities.length ?? 0;
    if (config && catId) {
      configuredNames.push(
        ...config.capabilities.flatMap((cap) => (cap.type === 'mcp' ? [cap.id.replace(/:/g, '__')] : [])),
      );
      const mcpCapabilities = new Map(
        config.capabilities.filter((cap) => cap.type === 'mcp').map((cap) => [cap.id, cap]),
      );
      const clientId = resolveClientIdForCat(catId);
      const nodeRepl = mcpCapabilities.get('node_repl');
      const variants = nodeRepl?.sourceVariants ?? [];
      const primaryVariant = variants[0];
      const codexOnlyDiscovery =
        nodeRepl?.source === 'external' &&
        nodeRepl.discoveredFrom === 'codex' &&
        !nodeRepl.mcpServerOverride &&
        !nodeRepl.allowCrossCarrier &&
        !nodeRepl.discoveredFromAliases?.length;
      const legacyCodexDiscovery = codexOnlyDiscovery && variants.length === 0;
      const passiveCodexDiscovery =
        codexOnlyDiscovery &&
        variants.length === 1 &&
        primaryVariant?.discoveredFrom === nodeRepl.discoveredFrom &&
        isDeepStrictEqual(primaryVariant.mcpServer, nodeRepl.mcpServer);
      for (const server of resolveServersForCat(config, catId, { accessScope })) {
        managedNames.push(server.name);
        if (!server.enabled) {
          servers.push({ ...server, env: undefined, headers: undefined, catCafe: false, plugin: false });
          continue;
        }
        if (server.resolver === 'pencil') {
          const pencil = await resolvePencilCommand({ projectRoot: configSourceRoot });
          servers.push({
            ...server,
            transport: 'stdio',
            enabled: Boolean(pencil),
            ...(!pencil && { unavailable: true as const }),
            command: pencil?.command ?? 'echo',
            args: pencil?.args ?? ['disabled-shim'],
            env: undefined,
            headers: undefined,
            catCafe: false,
            plugin: false,
          });
          continue;
        }
        if (server.resolver === SHARED_BROWSER_RESOLVER) {
          // F333: pinned stdio; app-server shared mode nominates it to the shared HTTP route.
          servers.push({
            ...server,
            ...sharedBrowserStdioServer(),
            transport: 'stdio',
            env: undefined,
            headers: undefined,
            catCafe: false,
            plugin: false,
          });
          continue;
        }
        if (server.transport === 'streamableHttp' && server.url) {
          servers.push({
            ...server,
            headers: server.headers ? resolveEnvReferences(server.headers) : undefined,
            catCafe: false,
            plugin: false,
          });
          continue;
        }
        const catCafe = isManagedCatCafeSplit(server);
        const workingDir = resolveMcpWorkingDir(server.workingDir, configSourceRoot);
        if (catCafe) {
          const entrypoint = resolveManagedMcpEntrypoint(CAT_CAFE_SPLIT_ENTRYPOINTS.get(server.name)!);
          if (existsSync(entrypoint))
            servers.push({
              ...server,
              command: resolveCatCafeNodeCommand(),
              args: [entrypoint],
              workingDir,
              env: undefined,
              catCafe: true,
              plugin: false,
            });
        } else if (server.command) {
          const env = pluginMcpEnvironment(server, {});
          const capability = server.capabilityId ? mcpCapabilities.get(server.capabilityId) : undefined;
          const memberNativeDiscovery =
            capability && !capability.mcpServerOverride && resolveDiscoveredVariant(capability, clientId);
          servers.push({
            ...server,
            command: resolveMcpCommand(server.command, workingDir, configSourceRoot),
            args: resolveMcpArgs(server.args, workingDir, configSourceRoot),
            workingDir,
            env,
            catCafe: false,
            plugin: server.source === 'plugin' && Boolean(env?.CLOWDER_PLUGIN_ACTION_TOKEN),
            ...(memberNativeDiscovery ? { memberNativeDiscovery: true } : {}),
            ...(legacyCodexDiscovery && server.capabilityId === 'node_repl' ? { legacyCodexDiscovery: true } : {}),
            ...(passiveCodexDiscovery && server.capabilityId === 'node_repl' ? { passiveCodexDiscovery: true } : {}),
          });
        }
      }
      resolved = true;
    }
  } catch {
    // Preserve the existing best-effort fallback and already resolved entries.
  }
  assertMappedCapabilitySource(resolved, binaryRoot, capabilityRoot);
  // A persisted-but-empty config is an uninitialised clean instance, not an instruction to run
  // without the Host's collaboration MCP. Keep the same core fallback as an absent config.
  if (!resolved || configured === 0)
    for (const [name, entrypoint] of CAT_CAFE_SPLIT_ENTRYPOINTS) {
      const path = resolveManagedMcpEntrypoint(entrypoint);
      if (existsSync(path))
        servers.push({
          name,
          command: resolveCatCafeNodeCommand(),
          args: [path],
          enabled: true,
          source: 'cat-cafe',
          catCafe: true,
          plugin: false,
        });
    }
  return structuredClone({
    configuredNames,
    managedNames,
    resolved,
    allowedWorkspaceDirs,
    servers,
  });
}
