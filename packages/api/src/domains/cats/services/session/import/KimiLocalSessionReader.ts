import { createReadStream } from 'node:fs';
import { readFile, realpath } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { createInterface } from 'node:readline';
import { z } from 'zod';
import { resolveKimiRuntimePaths } from '../../../../../utils/kimi-cli-runtime.js';
import { isPathUnderRoots, pathsEqual } from '../../../../../utils/project-path.js';
import type { LocalSessionReadInput } from '../../types.js';

const nativeSessionId = z.string().regex(/^session_[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i);
const indexEntry = z.object({ sessionId: nativeSessionId, sessionDir: z.string(), workDir: z.string() });
const sessionState = z.object({
  id: nativeSessionId,
  cwd: z.string(),
  updatedAt: z.number().int().nonnegative(),
  archived: z.boolean(),
  lastPrompt: z.string().optional(),
});
const userPrompt = z.object({
  type: z.literal('turn.prompt'),
  input: z.array(z.object({ type: z.string(), text: z.string().optional() })),
});

function parseLine(line: string): unknown {
  try {
    return JSON.parse(line);
  } catch {
    // Native append logs can contain an incomplete final record during a turn.
    return undefined;
  }
}

async function firstPrompt(root: string, signal: AbortSignal): Promise<string> {
  const wire = await realpath(join(root, 'agents', 'main', 'wire.jsonl')).catch(() => undefined);
  if (!wire || !isPathUnderRoots(wire, [root])) return '';
  const stream = createReadStream(wire, { encoding: 'utf8', signal });
  const lines = createInterface({ input: stream, crlfDelay: Infinity });
  try {
    for await (const line of lines) {
      const prompt = userPrompt.safeParse(parseLine(line));
      if (prompt.success) {
        return prompt.data.input
          .flatMap(({ type, text }) => (type === 'text' && text ? [text] : []))
          .join('\n')
          .slice(0, 500);
      }
    }
    return '';
  } finally {
    lines.close();
    stream.destroy();
  }
}

/** Native Kimi 2.8 session index and one admitted workspace. Private managed homes are not exposed by this port. */
export function createKimiLocalSessionReader(scope: LocalSessionReadInput) {
  if (scope.account && !scope.account.syntheticNative) return undefined;
  const home = resolveKimiRuntimePaths({}).shareDir;

  async function candidates(signal: AbortSignal, sessionId?: string) {
    signal.throwIfAborted();
    const cwd = await realpath(scope.cwd);
    const root = await realpath(home).catch(() => undefined);
    if (!root) return [];
    const index = await realpath(join(root, 'session_index.jsonl')).catch(() => undefined);
    if (!index || !isPathUnderRoots(index, [root])) return [];
    const raw = await readFile(index, { encoding: 'utf8', signal });
    const entries = raw.split(/\r?\n/).flatMap((line) => {
      const entry = indexEntry.safeParse(parseLine(line));
      return entry.success &&
        (sessionId === undefined || entry.data.sessionId === sessionId) &&
        pathsEqual(entry.data.workDir, cwd)
        ? [[entry.data.sessionId, entry.data] as const]
        : [];
    });
    const allowed = join(root, 'sessions');
    const sessions = await Promise.all(
      [...new Map(entries).values()].map(async ({ sessionId, sessionDir }) => {
        const dir = await realpath(sessionDir).catch(() => undefined);
        if (!dir || !isPathUnderRoots(dir, [allowed]) || basename(dir) !== sessionId) return [];
        const stateFile = await realpath(join(dir, 'state.json')).catch(() => undefined);
        if (!stateFile || !isPathUnderRoots(stateFile, [dir])) return [];
        const state = sessionState.safeParse(parseLine(await readFile(stateFile, { encoding: 'utf8', signal })));
        if (!state.success || state.data.archived || state.data.id !== sessionId || !pathsEqual(state.data.cwd, cwd))
          return [];
        return [{ dir, state: state.data }];
      }),
    );
    return sessions.flat().sort((left, right) => right.state.updatedAt - left.state.updatedAt);
  }

  async function metadata(session: Awaited<ReturnType<typeof candidates>>[number], signal: AbortSignal) {
    const { dir, state } = session;
    return {
      sessionId: state.id,
      clientId: 'kimi' as const,
      projectPath: state.cwd,
      firstPrompt: await firstPrompt(dir, signal),
      lastActivityAt: state.updatedAt,
      turnCount: null,
      ...(state.lastPrompt ? { recentPrompt: state.lastPrompt.slice(0, 500) } : {}),
    };
  }

  return {
    async list(limit: number, signal: AbortSignal) {
      const sessions = await candidates(signal);
      return {
        sessions: await Promise.all(sessions.slice(0, limit).map((session) => metadata(session, signal))),
        limited: sessions.length > limit,
      };
    },
    async inspect(sessionId: string, signal: AbortSignal) {
      const [session] = await candidates(signal, sessionId);
      if (!session) throw new Error('Kimi local session is unavailable in the selected workspace');
      return metadata(session, signal);
    },
  };
}
