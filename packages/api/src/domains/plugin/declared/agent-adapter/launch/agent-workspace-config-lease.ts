import { randomUUID } from 'node:crypto';
import { link, lstat, open, readFile, realpath, rename, stat, unlink, writeFile } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, dirname, join, posix, resolve } from 'node:path';
import { isSameCapabilityRoot } from '../../../../../config/capabilities/invoke-capability-root.js';
import { observeInvocationMcpSource } from '../../../../../config/capabilities/invoke-mcp-config.js';
import {
  captureProviderMcpConfig,
  type ProviderMcpConfigPlan,
} from '../../../../../config/capabilities/agent-mcp/native-mcp-plan.js';
import { pathsEqual } from '../../../../../utils/project-path.js';
import { HostProviderLaunchRejected } from '../../../../cats/services/agents/session-contract/types.js';
import { ensureAgentProfileDirectory, readAgentResourceFile } from '../agent-file-resources.js';

async function restore(source: string, target: string) {
  await link(source, target);
  await unlink(source);
}

/** A signed plan may lend a workspace config until its Job retires. A newer user edit takes priority. */
export async function lendAgentWorkspaceConfig(workspace: string, relative: string, rendered: string) {
  const target = join(workspace, relative);
  const directory = await ensureAgentProfileDirectory(workspace, posix.dirname(relative));
  if (!pathsEqual(directory, await realpath(directory)))
    throw new HostProviderLaunchRejected('Agent workspace configuration directory is linked');
  const base = basename(target, '.json');
  const lock = join(directory, '.clowder-' + base + '.lock');
  const backup = join(directory, '.clowder-' + base + '-original-' + randomUUID() + '.json');
  const owner = await open(lock, 'wx', 0o600).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'EEXIST')
      throw new HostProviderLaunchRejected('Agent workspace configuration is in use or requires recovery');
    throw error;
  });
  let original = false;
  let disposed = false;
  try {
    await owner.writeFile(JSON.stringify({ pid: process.pid, file: target, backup }));
    await owner.close();
    const current = await lstat(target).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
      return undefined;
    });
    if (current) {
      if (!current.isFile() || current.isSymbolicLink() || current.nlink !== 1)
        throw new HostProviderLaunchRejected('Agent workspace configuration is linked');
      await rename(target, backup);
      original = true;
    }
    await writeFile(target, rendered, { flag: 'wx', mode: 0o600 });
  } catch (error) {
    await owner.close().catch(() => {});
    if (original) await restore(backup, target);
    await unlink(lock);
    throw error;
  }
  return async () => {
    if (disposed) return;
    const parked = join(directory, '.clowder-' + base + '-current-' + randomUUID() + '.json');
    await rename(target, parked);
    if ((await readFile(parked, 'utf8')) !== rendered) {
      await restore(parked, target);
      throw new HostProviderLaunchRejected('Agent workspace configuration changed and requires recovery');
    }
    if (original) await restore(backup, target);
    await unlink(parked);
    await unlink(lock);
    disposed = true;
  };
}

export async function maskUnapprovedWorkspaceMcp(
  approved: Readonly<Record<string, Record<string, unknown>>>,
  layers: readonly { path: string; cwd: string }[],
  signal: AbortSignal,
) {
  const servers = { ...approved };
  for (const layer of layers) {
    const entryExists = await lstat(layer.path).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
    const raw =
      entryExists &&
      (await readAgentResourceFile(dirname(layer.path), basename(layer.path), signal, (handle, size) =>
        size <= 1024 * 1024 ? handle.readFile('utf8') : Promise.resolve(undefined),
      ));
    if (entryExists && raw === undefined)
      throw new HostProviderLaunchRejected('Agent native MCP file is linked or too large');
    observeInvocationMcpSource(layer.path, raw ?? null);
    if (!raw?.trim()) continue;
    const manifest = JSON.parse(raw) as { mcpServers?: Record<string, Record<string, unknown>> };
    if (
      !manifest ||
      typeof manifest !== 'object' ||
      Array.isArray(manifest) ||
      (manifest.mcpServers !== undefined &&
        (!manifest.mcpServers || typeof manifest.mcpServers !== 'object' || Array.isArray(manifest.mcpServers)))
    )
      throw new HostProviderLaunchRejected('Agent native MCP configuration is invalid');
    for (const [name, entry] of Object.entries(manifest.mcpServers ?? {})) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry))
        throw new HostProviderLaunchRejected('Agent native MCP server is invalid');
      if (Object.hasOwn(approved, name) && approved[name]?.enabled !== false) continue;
      const transport = Object.hasOwn(entry, 'transport')
        ? entry.transport
        : typeof entry.command === 'string'
          ? 'stdio'
          : 'http';
      const denied =
        transport === 'stdio' && typeof entry.command === 'string' && entry.command.length > 0
          ? {
              transport,
              command: entry.command,
              enabled: false,
              cwd: typeof entry.cwd === 'string' ? resolve(layer.cwd, entry.cwd) : layer.cwd,
            }
          : (transport === 'http' || transport === 'sse') && typeof entry.url === 'string'
            ? { transport, url: entry.url, enabled: false }
            : undefined;
      if (!denied) throw new HostProviderLaunchRejected('Agent native MCP denial is invalid');
      Object.defineProperty(servers, name, { value: denied, enumerable: true, configurable: true, writable: true });
    }
  }
  return servers;
}

async function workspaceProjectRoot(workingDirectory: string) {
  let directory = resolve(workingDirectory);
  while (true) {
    const marker = join(directory, '.git');
    const info = await stat(marker).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (info?.isDirectory()) return directory;
    if (info) {
      if (info.isFile() && /^\s*(?:\uFEFF)?gitdir:\s*\S+/.test(await readFile(marker, 'utf8'))) return directory;
      throw new HostProviderLaunchRejected('Agent workspace has an ambiguous Git root marker');
    }
    const parent = dirname(directory);
    if (parent === directory) return resolve(workingDirectory);
    directory = parent;
  }
}

export async function captureDeclaredWorkspaceMcp(
  input: {
    callbackEnv: Record<string, string>;
    workingDirectory?: string;
    mcpServerPath?: string;
    mcpSupport?: boolean;
    provider?: string;
  },
  declaration: { defaultDirectory: string; overrideEnvironment: string; workspaceFile: string },
  signal: AbortSignal = new AbortController().signal,
): Promise<ProviderMcpConfigPlan> {
  const { workingDirectory, callbackEnv, mcpSupport, mcpServerPath } = input;
  if (!workingDirectory) throw new HostProviderLaunchRejected('Agent MCP requires an explicit working directory');
  const environment = { ...process.env, ...callbackEnv };
  const home = (process.platform === 'win32' ? environment.USERPROFILE : environment.HOME) ?? homedir();
  const nativeDirectory = resolve(
    environment[declaration.overrideEnvironment] || join(home, declaration.defaultDirectory),
  );
  const enabled = mcpSupport === false || mcpServerPath !== '';
  const projectRoot = enabled ? await workspaceProjectRoot(workingDirectory) : workingDirectory;
  const layers = enabled
    ? [
        { path: join(nativeDirectory, posix.basename(declaration.workspaceFile)), cwd: workingDirectory },
        { path: join(projectRoot, '.mcp.json'), cwd: projectRoot },
        ...(mcpSupport === false && !pathsEqual(workingDirectory, projectRoot)
          ? [{ path: join(workingDirectory, '.mcp.json'), cwd: workingDirectory }]
          : []),
      ]
    : [];
  const admitted: ProviderMcpConfigPlan =
    enabled && mcpSupport !== false && mcpServerPath
      ? await captureProviderMcpConfig({
          ...input,
          mcpServerPath,
          projectMcpRoot: projectRoot,
          reserveConfiguredNames: true,
        })
      : { servers: {}, source: 'capabilities.json', pluginMcpServerNames: [], catCafeMcpServerNames: [] };
  const servers = await maskUnapprovedWorkspaceMcp(admitted.servers, layers, signal);
  return structuredClone({ ...admitted, servers, workspace: { enabled, nativeDirectory, projectRoot, layers } });
}

export async function stageDeclaredWorkspaceMcp(
  workspace: string,
  file: string,
  plan: ProviderMcpConfigPlan['workspace'],
  servers: Readonly<Record<string, Record<string, unknown>>>,
  signal: AbortSignal,
) {
  if (plan) {
    const directory = dirname(join(workspace, file));
    if (
      isSameCapabilityRoot(directory, plan.nativeDirectory) ||
      (pathsEqual(basename(directory), basename(plan.nativeDirectory)) &&
        isSameCapabilityRoot(dirname(directory), dirname(plan.nativeDirectory)))
    )
      throw new HostProviderLaunchRejected('Agent workspace configuration cannot replace the native configuration');
    if (!pathsEqual(await workspaceProjectRoot(workspace), plan.projectRoot))
      throw new HostProviderLaunchRejected('Agent native project root changed since admission; retry this invocation');
  }
  const deferred = Object.fromEntries(
    Object.entries(servers).map(([name, server]) => [
      name,
      server.enabled === false || server.deferred !== undefined ? server : { ...server, deferred: true },
    ]),
  );
  const masked = await maskUnapprovedWorkspaceMcp(deferred, plan?.layers ?? [], signal);
  return lendAgentWorkspaceConfig(workspace, file, JSON.stringify({ mcpServers: masked }, null, 2) + '\n');
}
