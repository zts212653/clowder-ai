import { existsSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { McpServerDescriptor } from '@cat-cafe/shared';
import {
  resolveBinaryRoot,
  resolvePencilCommand,
  resolveServersForCat,
} from '../../../../../config/capabilities/capability-orchestrator.js';
import {
  assertMappedCapabilitySource,
  resolveInvokeCapabilityRoot,
} from '../../../../../config/capabilities/invoke-capability-root.js';
import { readInvocationMcpConfig } from '../../../../../config/capabilities/invoke-mcp-config.js';
import { resolveManagedMcpEntrypoint } from '../../../../../config/capabilities/managed-mcp-config.js';
import { resolveWorkspaceRoot } from '../../../../../config/capabilities/mcp-config-adapters.js';
import {
  CAT_CAFE_SPLIT_ENTRYPOINTS,
  isManagedCatCafeSplit,
  resolveCatCafeNodeCommand,
} from '../../../../../config/capabilities/mcp-constants.js';
import {
  resolveMcpArgs,
  resolveMcpCommand,
  resolveMcpWorkingDir,
} from '../../../../../config/capabilities/mcp-launch-paths.js';
import { pluginMcpEnvironment } from '../../../../../config/capabilities/plugin-mcp-environment.js';
import { resolveEnvReferences } from '../../../../../utils/env-references.js';
import { findMonorepoRoot } from '../../../../../utils/monorepo-root.js';
import { SHARED_BROWSER_RESOLVER, sharedBrowserStdioServer } from '../../../../browser/shared-browser-descriptor.js';

type CapturedCodexMcpServer = McpServerDescriptor & {
  readonly catCafe: boolean;
  readonly plugin: boolean;
  readonly legacyCodexDiscovery?: true;
};

export interface CodexMcpInputPlan {
  readonly available: boolean;
  readonly resolved: boolean;
  readonly globalPolicy?: true;
  readonly allowedWorkspaceDirs: string;
  readonly servers: ReadonlyArray<CapturedCodexMcpServer>;
}

/** Capture existing Codex resolution rules; one-shot wrappers and callback credentials belong to launch. */
export async function captureCodexMcpInput(
  catId?: string,
  workingDirectory?: string,
  globalPolicy = false,
): Promise<CodexMcpInputPlan> {
  const fileDir = dirname(fileURLToPath(import.meta.url));
  const candidates = [
    resolveBinaryRoot(),
    process.cwd(),
    findMonorepoRoot(fileDir),
    resolve(fileDir, '../../../../../../../..'),
  ].filter((root): root is string => !!root);
  const mcpDistDir = candidates
    .map((root) => resolve(root, 'packages/mcp-server/dist'))
    .find((directory) => existsSync(resolve(directory, 'index.js')));
  if (!mcpDistDir) return { available: false, resolved: false, allowedWorkspaceDirs: '', servers: [] };
  const binaryRoot = resolve(mcpDistDir, '../../..');
  const capabilityRoot = await resolveInvokeCapabilityRoot(binaryRoot);
  const allowedWorkspaceDirs = resolveWorkspaceRoot(workingDirectory);
  const servers: CapturedCodexMcpServer[] = [];
  let resolved = false;
  try {
    const { config, configSourceRoot, accessScope } = readInvocationMcpConfig(
      capabilityRoot,
      globalPolicy ? undefined : workingDirectory,
    );
    if (config && catId) {
      const legacyNodeRepl = config.capabilities.find((cap) => cap.id === 'node_repl' && cap.type === 'mcp');
      const legacyCodexDiscovery =
        legacyNodeRepl?.source === 'external' &&
        legacyNodeRepl.discoveredFrom === 'codex' &&
        !legacyNodeRepl.mcpServerOverride &&
        !legacyNodeRepl.allowCrossCarrier &&
        !legacyNodeRepl.discoveredFromAliases?.length &&
        !legacyNodeRepl.sourceVariants?.length;
      for (const server of resolveServersForCat(config, catId, { accessScope })) {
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
          servers.push({
            ...server,
            command: resolveMcpCommand(server.command, workingDir, configSourceRoot),
            args: resolveMcpArgs(server.args, workingDir, configSourceRoot),
            workingDir,
            env,
            catCafe: false,
            plugin: server.source === 'plugin' && Boolean(env?.CLOWDER_PLUGIN_ACTION_TOKEN),
            ...(legacyCodexDiscovery && server.capabilityId === 'node_repl' ? { legacyCodexDiscovery: true } : {}),
          });
        }
      }
      resolved = true;
    }
  } catch {
    // Preserve the existing best-effort fallback and already resolved entries.
  }
  assertMappedCapabilitySource(resolved, binaryRoot, capabilityRoot);
  if (!resolved)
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
    available: true,
    resolved,
    allowedWorkspaceDirs,
    servers,
    ...(globalPolicy ? { globalPolicy: true as const } : {}),
  });
}
