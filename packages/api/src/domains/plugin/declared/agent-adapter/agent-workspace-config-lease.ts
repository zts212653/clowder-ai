import { randomUUID } from 'node:crypto';
import { lstat, link, open, readFile, realpath, rename, unlink, writeFile } from 'node:fs/promises';
import { basename, dirname, join, posix, resolve } from 'node:path';
import { pathsEqual } from '../../../../utils/project-path.js';
import { HostProviderLaunchRejected } from '../../../cats/services/agents/session-contract/types.js';
import { ensureAgentProfileDirectory, readAgentResourceFile } from './agent-file-resources.js';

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
  const owner = await open(lock, 'wx', 0o600);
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
  approved: Readonly<Record<string, unknown>>,
  layers: readonly { path: string; cwd: string }[],
  signal: AbortSignal,
) {
  const servers = { ...approved };
  for (const layer of layers) {
    const raw = await readAgentResourceFile(dirname(layer.path), basename(layer.path), signal,
      (handle, size) => size <= 1024 * 1024 ? handle.readFile('utf8') : Promise.resolve(undefined));
    if (!raw?.trim()) continue;
    const manifest = JSON.parse(raw) as { mcpServers?: Record<string, Record<string, unknown>> };
    for (const [name, entry] of Object.entries(manifest.mcpServers ?? {})) {
      if (Object.hasOwn(approved, name) && (approved[name] as { enabled?: boolean }).enabled !== false) continue;
      const transport = entry.transport ?? (typeof entry.command === 'string' ? 'stdio' : 'http');
      const denied =
        transport === 'stdio' && typeof entry.command === 'string'
          ? { transport, command: entry.command, enabled: false, cwd: typeof entry.cwd === 'string' ? resolve(layer.cwd, entry.cwd) : layer.cwd }
          : (transport === 'http' || transport === 'sse') && typeof entry.url === 'string'
            ? { transport, url: entry.url, enabled: false }
            : undefined;
      if (!denied) throw new HostProviderLaunchRejected('Agent native MCP denial is invalid');
      Object.defineProperty(servers, name, { value: denied, enumerable: true, configurable: true, writable: true });
    }
  }
  return servers;
}
