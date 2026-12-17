import { randomUUID } from 'node:crypto';
import { constants } from 'node:fs';
import { type FileHandle, link, lstat, mkdir, open, opendir, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { isAbsolute, posix, resolve } from 'node:path';
import type { AgentAdapterFileResource, AgentAdapterNativeRuntime } from '@clowder-ai/agent-contract';
import { isPathUnderRoots, pathsEqual } from '../../../../utils/project-path.js';
import { sanitizeCliStderr } from '../../../../utils/sanitize-cli-stderr.js';

export type AgentFileRoots = Partial<Record<AgentAdapterFileResource['root'], string>>;

const fileBudget = 1024 * 1024;
const listBudget = 256;
const scanBudget = 4096;
const absent = (error: unknown) =>
  error instanceof Error && 'code' in error && ['ENOENT', 'ENOTDIR', 'ELOOP'].includes(String(error.code));

export async function ensureAgentProfileDirectory(root: string, relative: string): Promise<string> {
  let directory = root;
  for (const part of relative === '.' ? [] : relative.split('/')) {
    const next = resolve(directory, part);
    if (pathsEqual(next, directory) || !isPathUnderRoots(next, [directory]))
      throw new Error('Agent profile directory is outside its declared scope');
    const existing = await lstat(next).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
    if (!existing) {
      await mkdir(next, { mode: 0o700 }).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'EEXIST') throw error;
      });
    }
    if (!(existing ?? (await lstat(next))).isDirectory() || !pathsEqual(await realpath(next), next))
      throw new Error('Agent profile directory is linked');
    directory = next;
  }
  return directory;
}

export async function readAgentDirectoryEnvironment(
  names: readonly string[],
  read: (name: string) => string | null | undefined,
  allowUnresolved = false,
) {
  const entries = await Promise.all(
    names.map(async (name) => {
      const path = read(name);
      if (!path || !isAbsolute(path)) return [];
      const physical = await realpath(path).catch((error: NodeJS.ErrnoException) => {
        if (!allowUnresolved && error.code !== 'ENOENT') throw error;
      });
      return physical && pathsEqual(path, physical) && (await lstat(physical)).isDirectory() ? [[name, physical]] : [];
    }),
  );
  return Object.fromEntries(entries.flat());
}

/** Keep static reads inside the physical root and pin the opened file before interpreting its bytes. */
export async function readAgentResourceFile<T>(
  root: string,
  file: string,
  signal: AbortSignal,
  read: (handle: FileHandle, size: number) => Promise<T>,
): Promise<T | undefined> {
  signal.throwIfAborted();
  // The trusted root is normalized first: legitimate system links in its ancestors
  // (macOS `/var` -> `/private/var`) are not escapes. Links inside the root stay refused below.
  try {
    const physicalRoot = await realpath(root);
    if (!(await lstat(physicalRoot)).isDirectory()) return;
    const path = resolve(physicalRoot, file);
    if (pathsEqual(path, physicalRoot) || !isPathUnderRoots(path, [physicalRoot])) return;
    if (!pathsEqual(await realpath(path), path)) return;
    const before = await lstat(path);
    if (!before.isFile() || before.isSymbolicLink()) return;
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    try {
      const opened = await handle.stat();
      if (!opened.isFile() || opened.dev !== before.dev || opened.ino !== before.ino) return;
      const result = await read(handle, opened.size);
      const linked = await lstat(path);
      if (linked.isSymbolicLink() || linked.ino !== opened.ino || linked.dev !== opened.dev) return;
      if (!pathsEqual(await realpath(path), path)) return;
      signal.throwIfAborted();
      return result;
    } finally {
      await handle.close();
    }
  } catch (error) {
    signal.throwIfAborted();
    if (!absent(error)) throw error;
  }
}

export function createAgentFilePorts(
  resources: readonly AgentAdapterFileResource[],
  roots: AgentFileRoots,
  assertCurrent: () => Promise<void>,
  role?: string,
): Pick<AgentAdapterNativeRuntime, 'readNativeFile' | 'listNativeFiles' | 'stageProfileFile'> {
  const selected = new Map(resources.map((resource) => [resource.id, resource]));
  const select = async (resourceId: string, signal: AbortSignal) => {
    signal.throwIfAborted();
    await assertCurrent();
    const resource = selected.get(resourceId);
    const root = resource && roots[resource.root];
    if (!resource || !root || !isAbsolute(root)) return;
    try {
      // Normalize the trusted root once: legitimate system links in its ancestors are not
      // escapes; links inside the root are still refused by the readers and stagers below.
      const physicalRoot = await realpath(root);
      if (!(await lstat(physicalRoot)).isDirectory()) return;
      signal.throwIfAborted();
      return { root: physicalRoot, resource };
    } catch (error) {
      signal.throwIfAborted();
      if (!absent(error)) throw error;
    }
  };
  return {
    async readNativeFile({ resourceId, path }, signal) {
      const allowed = await select(resourceId, signal);
      if (!allowed || allowed.resource.access === 'stage') return;
      const { root, resource } = allowed;
      if (resource.access === 'file' ? path !== undefined : !path?.endsWith(resource.suffix)) return;
      const file = path ? resolve(root, resource.path, path) : resource.path;
      const text = await readAgentResourceFile(root, file, signal, async (handle, size) => {
        if (size > fileBudget) return;
        const content = Buffer.alloc(size);
        let position = 0;
        while (position < size) {
          signal.throwIfAborted();
          const { bytesRead } = await handle.read(content, position, size - position, position);
          if (!bytesRead) break;
          position += bytesRead;
        }
        const source = content.toString('utf8', 0, position);
        if (!resource.json) return sanitizeCliStderr(source);
        const document: unknown = JSON.parse(source);
        const field = (path: string) =>
          path.split('.').reduce<unknown>((value, segment) => {
            if (value && typeof value === 'object' && Object.hasOwn(value, segment))
              return (value as Record<string, unknown>)[segment];
            return undefined;
          }, document);
        return JSON.stringify({
          values: Object.fromEntries(
            (resource.json.values ?? []).flatMap<[string, string | number | boolean]>((path) => {
              const value = field(path);
              if (typeof value === 'string') return [[path, sanitizeCliStderr(value)]];
              return typeof value === 'boolean' || typeof value === 'number' ? [[path, value]] : [];
            }),
          ),
          presence: Object.fromEntries((resource.json.presence ?? []).map((path) => [path, field(path) !== undefined])),
        });
      });
      await assertCurrent();
      signal.throwIfAborted();
      return text;
    },
    async listNativeFiles({ resourceId }, signal) {
      const allowed = await select(resourceId, signal);
      if (!allowed || allowed.resource.access !== 'directory') return [];
      const { root, resource } = allowed;
      const path = resolve(root, resource.path);
      if (!isPathUnderRoots(path, [root])) return [];
      const result: string[] = [];
      let scanned = 0;
      try {
        if (!pathsEqual(await realpath(path), path)) return [];
        const entries = await opendir(path);
        for await (const entry of entries) {
          signal.throwIfAborted();
          if (++scanned > scanBudget) break;
          if (entry.isFile() && !entry.isSymbolicLink() && entry.name.endsWith(resource.suffix)) {
            result.push(entry.name);
            if (result.length === listBudget) break;
          }
        }
      } catch (error) {
        signal.throwIfAborted();
        if (!absent(error)) throw error;
      }
      await assertCurrent();
      signal.throwIfAborted();
      return result.sort();
    },
    async stageProfileFile({ resourceId, text }, signal) {
      const allowed = await select(resourceId, signal);
      if (!allowed || allowed.resource.access !== 'stage' || Buffer.byteLength(text) > fileBudget)
        throw new Error('Agent profile file is outside its declared scope');
      const { root, resource } = allowed;
      const stagesRoleContent = resource.path.includes('{{role}}');
      if (stagesRoleContent && (!role || !/^[a-z0-9][a-z0-9._-]{0,127}$/i.test(role)))
        throw new Error('Agent profile file role is unavailable');
      const path = role ? resource.path.replaceAll('{{role}}', role) : resource.path;
      const target = resolve(root, path);
      if (!isPathUnderRoots(target, [root])) throw new Error('Agent profile file is outside its declared scope');
      const parent = await ensureAgentProfileDirectory(root, posix.dirname(path));
      const previous = await lstat(target).catch((error: unknown) => {
        if (!absent(error)) throw error;
      });
      if (previous && (!previous.isFile() || previous.isSymbolicLink() || previous.nlink !== 1))
        throw new Error('Agent profile file is linked');
      const temporary = resolve(parent, `.stage-${randomUUID()}`);
      try {
        await writeFile(temporary, text, { flag: 'wx', mode: 0o600 });
        await assertCurrent();
        signal.throwIfAborted();
        if (resource.immutable) {
          await link(temporary, target).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== 'EEXIST') throw error;
          });
          const current = await readAgentResourceFile(root, target, signal, (file, size) =>
            size <= fileBudget ? file.readFile('utf8') : Promise.resolve(undefined),
          );
          if (current !== text) throw new Error('The immutable profile configuration changed');
        } else await rename(temporary, target);
      } finally {
        await rm(temporary, { force: true });
      }
    },
  };
}
