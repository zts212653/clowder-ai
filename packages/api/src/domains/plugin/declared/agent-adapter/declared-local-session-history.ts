import { constants } from 'node:fs';
import { type FileHandle, lstat, open, realpath } from 'node:fs/promises';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, resolve } from 'node:path';
import { LOCAL_SESSION_CANDIDATE_LIMIT } from '@cat-cafe/shared';
import {
  type AgentAdapterLocalSession,
  type AgentAdapterNativeRuntime,
  type AgentAdapterSessionIdPattern,
  type DeclaredLocalSessionHistory,
  matchesAgentAdapterSessionId,
} from '@clowder-ai/agent-contract';
import { isPathUnderRoots, pathsEqual } from '../../../../utils/project-path.js';
import { sanitizeCliStderr } from '../../../../utils/sanitize-cli-stderr.js';
import type { LocalSessionReadInput } from '../../../cats/services/types.js';

const SESSION_FILE_BUDGET = 256 * 1024;
const READ_TIMEOUT_MS = 8_000;

function asRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;
}

function parseRecord(line: string) {
  try {
    return asRecord(JSON.parse(line));
  } catch {
    // An append-only index or event log can end with a partial record.
    return undefined;
  }
}

async function readHistoryFile<T>(
  root: string,
  file: string,
  signal: AbortSignal,
  read: (handle: FileHandle, size: number) => Promise<T>,
): Promise<T | undefined> {
  signal.throwIfAborted();
  const path = resolve(root, file);
  if (path === root || !isPathUnderRoots(path, [root])) return;
  try {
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
    if (!(error instanceof Error) || !('code' in error) || !['ENOENT', 'ENOTDIR', 'ELOOP'].includes(String(error.code)))
      throw error;
  }
}

/** Read the checked file snapshot one bounded record at a time, skipping oversized lines. */
async function readHistoryRecords(
  handle: FileHandle,
  size: number,
  signal: AbortSignal,
  visit: (record: Record<string, unknown>) => boolean | void,
) {
  const chunk = Buffer.alloc(64 * 1024);
  const line = Buffer.alloc(SESSION_FILE_BUDGET);
  let lineLength = 0;
  let position = 0;
  const visitLine = () => {
    const record = lineLength > 0 ? parseRecord(line.toString('utf8', 0, lineLength)) : undefined;
    lineLength = 0;
    return record && visit(record);
  };
  while (position < size) {
    signal.throwIfAborted();
    const { bytesRead } = await handle.read(chunk, 0, Math.min(chunk.length, size - position), position);
    if (!bytesRead) break;
    position += bytesRead;
    const data = chunk.subarray(0, bytesRead);
    for (let start = 0; start < bytesRead; ) {
      const newline = data.indexOf(10, start);
      const end = newline === -1 ? bytesRead : newline;
      if (lineLength >= 0 && lineLength + end - start <= line.length) {
        data.copy(line, lineLength, start, end);
        lineLength += end - start;
      } else {
        lineLength = -1;
      }
      if (newline === -1) break;
      if (visitLine()) return;
      start = newline + 1;
    }
  }
  visitLine();
}

/** The Worker receives at most bounded history previews, scoped to one native member workspace. */
export function createDeclaredLocalSessionHistory(
  declaration: DeclaredLocalSessionHistory,
  pattern: AgentAdapterSessionIdPattern,
  clientId: AgentAdapterLocalSession['clientId'],
  scope: LocalSessionReadInput & ({ limit: number } | { sessionId: string }),
  activation: AbortSignal,
): AgentAdapterNativeRuntime['localSessions'] {
  if (scope.account && !scope.account.syntheticNative) return;
  const personalHome = (process.platform === 'win32' ? process.env.USERPROFILE : process.env.HOME) ?? homedir();
  const override = declaration.home.overrideEnv && process.env[declaration.home.overrideEnv];
  const configuredRoot = override || join(personalHome, declaration.home.directory);
  if (!isAbsolute(configuredRoot)) return;
  const root = resolve(configuredRoot);
  const allowedSessions = join(root, declaration.sessionsDirectory);
  const { index, state, firstPrompt } = declaration;
  const active = (requested: AbortSignal) =>
    AbortSignal.any([activation, requested, AbortSignal.timeout(Math.min(READ_TIMEOUT_MS, scope.timeoutMs))]);

  async function candidates(signal: AbortSignal, selected?: string) {
    signal.throwIfAborted();
    const [cwd, physicalRoot] = await Promise.all([realpath(scope.cwd), realpath(root).catch(() => undefined)]);
    if (!physicalRoot || !pathsEqual(physicalRoot, root)) return [];
    const entries = await readHistoryFile(root, index.path, signal, async (handle, size) => {
      const result = new Map<string, string>();
      await readHistoryRecords(handle, size, signal, (record) => {
        const id = record[index.id];
        const directory = record[index.directory];
        const workspace = record[index.workspace];
        if (
          typeof id === 'string' &&
          (selected === undefined || selected === id) &&
          matchesAgentAdapterSessionId(pattern, id) &&
          typeof directory === 'string' &&
          isAbsolute(directory) &&
          typeof workspace === 'string' &&
          pathsEqual(workspace, cwd)
        ) {
          result.set(id, resolve(directory));
        }
      });
      return result;
    });
    if (!entries) return [];
    const readState = async ([id, directory]: [string, string]) => {
      if (!isPathUnderRoots(directory, [allowedSessions]) || basename(directory) !== id) return [];
      const physical = await realpath(directory).catch(() => undefined);
      if (!physical || !pathsEqual(physical, directory)) return [];
      const record = await readHistoryFile(directory, state.path, signal, async (handle, size) => {
        if (size > SESSION_FILE_BUDGET) return;
        const buffer = Buffer.alloc(size);
        let offset = 0;
        while (offset < size) {
          signal.throwIfAborted();
          const { bytesRead } = await handle.read(buffer, offset, size - offset, offset);
          if (!bytesRead) break;
          offset += bytesRead;
        }
        return parseRecord(buffer.toString('utf8', 0, offset));
      });
      const workspace = record?.[state.workspace];
      const lastActivityAt = record?.[state.updatedAt];
      const recent = state.recentPrompt ? record?.[state.recentPrompt] : undefined;
      if (
        record?.[state.id] !== id ||
        record?.[state.archived] !== false ||
        typeof workspace !== 'string' ||
        !pathsEqual(workspace, cwd) ||
        typeof lastActivityAt !== 'number' ||
        !Number.isInteger(lastActivityAt) ||
        lastActivityAt < 0 ||
        (recent !== undefined && typeof recent !== 'string')
      )
        return [];
      return [{ directory, sessionId: id, projectPath: workspace, lastActivityAt, recent }];
    };
    const pending = [...entries];
    const sessions: Awaited<ReturnType<typeof readState>> = [];
    for (let offset = 0; offset < pending.length; offset += 16) {
      signal.throwIfAborted();
      sessions.push(...(await Promise.all(pending.slice(offset, offset + 16).map(readState))).flat());
    }
    return sessions.sort((left, right) => right.lastActivityAt - left.lastActivityAt);
  }

  async function preview(
    { directory, sessionId, projectPath, lastActivityAt, recent }: Awaited<ReturnType<typeof candidates>>[number],
    signal: AbortSignal,
  ): Promise<AgentAdapterLocalSession> {
    const prompt = await readHistoryFile(directory, firstPrompt.path, signal, async (handle, size) => {
      let text = '';
      await readHistoryRecords(handle, size, signal, (record) => {
        const items = record[firstPrompt.blocks];
        if (record[firstPrompt.kind] !== firstPrompt.value || !Array.isArray(items)) return;
        const blocks = items.map((item: unknown) => {
          const block = asRecord(item);
          const kind = block?.[firstPrompt.blockKind];
          const text = block?.[firstPrompt.text];
          return typeof kind === 'string' && (text === undefined || typeof text === 'string')
            ? { kind, text }
            : undefined;
        });
        if (blocks.some((block) => block === undefined)) return;
        text = blocks
          .flatMap((block) => (block?.kind === firstPrompt.blockValue && block.text ? [block.text] : []))
          .join('\n');
        return true;
      });
      return text;
    });
    return {
      clientId,
      sessionId,
      projectPath,
      lastActivityAt,
      turnCount: null,
      firstPrompt: sanitizeCliStderr(prompt ?? '').slice(0, 500),
      ...(typeof recent === 'string' && recent ? { recentPrompt: sanitizeCliStderr(recent).slice(0, 500) } : {}),
    };
  }

  if ('limit' in scope) {
    return {
      async list(limit, requested) {
        if (limit !== scope.limit || !Number.isInteger(limit) || limit < 1 || limit > LOCAL_SESSION_CANDIDATE_LIMIT)
          throw new Error('Local session listing is outside the Host grant');
        const signal = active(requested);
        const sessions = await candidates(signal);
        return {
          sessions: await Promise.all(sessions.slice(0, limit).map((session) => preview(session, signal))),
          limited: sessions.length > limit,
        };
      },
    };
  }
  return {
    async inspect(sessionId, requested) {
      if (sessionId !== scope.sessionId || !matchesAgentAdapterSessionId(pattern, sessionId))
        throw new Error('Local session inspection is outside the Host grant');
      const signal = active(requested);
      const [session] = await candidates(signal, sessionId);
      if (!session) throw new Error('Local session is unavailable in the selected workspace');
      return preview(session, signal);
    },
  };
}
