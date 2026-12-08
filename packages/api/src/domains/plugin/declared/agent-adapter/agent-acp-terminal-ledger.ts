import { createHash } from 'node:crypto';
import { lstat } from 'node:fs/promises';
import { basename, isAbsolute, join, resolve } from 'node:path';
import type { DeclaredAcpTerminalLedger } from '@clowder-ai/agent-contract';
import { sanitizeCliStderr } from '../../../../utils/sanitize-cli-stderr.js';
import { readAgentResourceFile } from './agent-file-resources.js';

const MAX_APPEND_BYTES = 256 * 1024;

/** Follow only the admitted client's session append after the current prompt boundary. */
export async function watchAgentSessionFile(
  ledger: DeclaredAcpTerminalLedger,
  env: Readonly<Record<string, string | undefined>>,
  cwd: string,
  nativeId: string,
  signal: AbortSignal,
) {
  const id = nativeId.replace(new RegExp('^' + ledger.sessionPrefix, 'i'), '');
  if (!/^[a-z0-9_-]{1,160}$/i.test(id)) return;
  const home = env.HOME?.trim() || env.USERPROFILE?.trim();
  const root = (ledger.home.overrideEnv && env[ledger.home.overrideEnv]?.trim()) ||
    (home && join(home, ledger.home.directory));
  if (!root || !isAbsolute(root)) return;
  const workspace = resolve(cwd);
  const segment = ledger.workspacePrefix + basename(workspace) + '_' +
    createHash('sha256').update(workspace).digest('hex').slice(0, 12);
  const file = join(ledger.sessionsDirectory, segment, ledger.sessionPrefix + id, ledger.path);
  const before = await readAgentResourceFile(root, file, signal, async (handle, size) => {
    const { dev, ino, nlink } = await handle.stat();
    return { size, dev, ino, nlink };
  }).catch(() => undefined);
  signal.throwIfAborted();
  if (before && before.nlink !== 1) return;
  if (!before) {
    const missing = await lstat(join(root, file)).then(
      () => false,
      (error: NodeJS.ErrnoException) => error.code === 'ENOENT',
    );
    if (!missing) return;
  }

  return async () => {
    const chunk = await readAgentResourceFile(root, file, signal, async (handle, size) => {
      const { dev, ino, nlink } = await handle.stat();
      if (nlink !== 1 || (before && (before.dev !== dev || before.ino !== ino))) return;
      const boundary = before?.size ?? 0;
      const start = Math.max(boundary, size - MAX_APPEND_BYTES);
      if (size <= start) return;
      const buffer = Buffer.alloc(size - start);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
      const lines = buffer.toString('utf8', 0, bytesRead).split('\n');
      if (start !== boundary) lines.shift();
      return lines;
    }).catch(() => undefined);
    signal.throwIfAborted();
    let record: unknown;
    const terminal = chunk?.reverse().find((line) => {
      if (!line.trim()) return false;
      try {
        record = JSON.parse(line);
        return record && typeof record === 'object' &&
          (record as Record<string, unknown>)[ledger.record.key] === ledger.record.value;
      } catch {
        return false;
      }
    });
    if (!terminal) return;
    return Object.fromEntries(ledger.fields.flatMap<[string, string | boolean | number]>((field) => {
      const value = field.split('.').reduce<unknown>((value, key) => {
        return value && typeof value === 'object' && Object.hasOwn(value, key)
          ? (value as Record<string, unknown>)[key]
          : undefined;
      }, record);
      if (typeof value === 'string') return [[field, sanitizeCliStderr(value).slice(0, 320)]];
      return typeof value === 'boolean' || typeof value === 'number' ? [[field, value]] : [];
    }));
  };
}
