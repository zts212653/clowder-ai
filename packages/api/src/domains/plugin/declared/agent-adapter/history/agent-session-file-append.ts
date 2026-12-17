import { opendir, realpath } from 'node:fs/promises';
import { isAbsolute, join } from 'node:path';
import { pathsEqual } from '../../../../../utils/project-path.js';
import { readAgentResourceFile } from '../agent-file-resources.js';

const maxBytes = 256 * 1024;

/** Discover one file for the Host-admitted session and disclose only its header and this turn's append. */
export async function captureAgentSessionFileAppend({
  root,
  resumedId,
  suffix,
  signal,
}: {
  root: string;
  resumedId?: string;
  suffix: string;
  signal: AbortSignal;
}) {
  if (!isAbsolute(root)) return;
  const physicalRoot = await realpath(root).catch(() => undefined);
  if (physicalRoot && !pathsEqual(physicalRoot, root)) return;
  const find = async (id: string) => {
    // The ID is a Host-owned native coordinate, never part of a Worker-supplied path.
    const ending = `-${id}${suffix}`.toLowerCase();
    const pending = [root];
    let matches: string | undefined;
    while (pending.length) {
      signal.throwIfAborted();
      const path = pending.pop()!;
      if (!pathsEqual(await realpath(path).catch(() => ''), path)) continue;
      const directory = await opendir(path).catch(() => undefined);
      if (!directory) continue;
      for await (const entry of directory) {
        signal.throwIfAborted();
        if (entry.isSymbolicLink()) continue;
        if (entry.isDirectory()) pending.push(join(path, entry.name));
        else if (entry.isFile() && entry.name.toLowerCase().endsWith(ending)) {
          if (matches) return;
          matches = join(path, entry.name);
        }
      }
    }
    return matches;
  };
  const initialFile = resumedId ? await find(resumedId) : undefined;
  const initial = initialFile
    ? await readAgentResourceFile(root, initialFile, signal, (handle) => handle.stat())
    : undefined;
  if (resumedId && !initial) return;
  const startedAt = Date.now();

  return async (sessionId: string, completedAt: number) => {
    if (resumedId && sessionId !== resumedId) return;
    const file = await find(sessionId);
    if (!file || (initialFile && !pathsEqual(initialFile, file))) return;
    return readAgentResourceFile(root, file, signal, async (handle, size) => {
      const stats = await handle.stat();
      if (
        stats.size !== size ||
        (initial ? stats.dev !== initial.dev || stats.ino !== initial.ino : stats.birthtimeMs < startedAt)
      )
        return;
      const start = initial?.size ?? 0;
      const length = size - start;
      if (length <= 0 || length > maxBytes) return;
      const prefix = Buffer.alloc(Math.min(size, maxBytes));
      const head = await handle.read(prefix, 0, prefix.length, 0);
      const newline = prefix.subarray(0, head.bytesRead).indexOf(10);
      if (newline < 0) return;
      const bytes = Buffer.alloc(length);
      const append = await handle.read(bytes, 0, length, start);
      if (append.bytesRead !== length || bytes[length - 1] !== 10) return;
      const end = await handle.stat();
      if (end.size !== size || end.mtimeMs !== stats.mtimeMs) return;
      return { header: prefix.toString('utf8', 0, newline), appended: bytes.toString('utf8'), startedAt, completedAt };
    });
  };
}
