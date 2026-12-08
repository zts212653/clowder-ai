import { isLocalSessionId } from '@cat-cafe/shared';
import type { AgentAdapterNativeRuntime } from '@clowder-ai/agent-contract';
import { runModuleWorker } from '../../../../../utils/run-module-worker.js';
import type { OpenCodeLocalSessionList } from './OpenCodeLocalSessionIndex.js';

export type OpenCodeLocalSelection = ({ sessionId: string; expectedProjectPath?: string } | { limit: number }) & {
  path?: string;
};
export type OpenCodeLocalReadResult =
  | { ok: true; listing: OpenCodeLocalSessionList }
  | { ok: false; code: 'SESSION_ACTIVE_WRITER' | 'SESSION_NOT_TOP_LEVEL' | 'SESSION_RESUME_FAILED' };

/** SQLite has no updated-time index on supported OpenCode versions. Keep its scan off the API loop. */
export async function readOpenCodeImport(input: OpenCodeLocalSelection): Promise<OpenCodeLocalSessionList> {
  const extension = import.meta.url.endsWith('.ts') ? 'ts' : 'js';
  const result = await runModuleWorker<OpenCodeLocalReadResult>({
    moduleUrl: new URL(`./OpenCodeLocalSessionWorker.${extension}`, import.meta.url),
    exportName: 'readOpenCodeLocalSessionOperation',
    input,
    isolation: 'process',
    timeoutMs: 8000,
  });
  if (!result.ok) throw Object.assign(new Error('OpenCode native session inspection failed'), { code: result.code });
  return result.listing;
}

/** Bind the read-only reader to one admitted query. */
export function scopeOpenCodeHistory(
  scope: { limit: number } | { sessionId: string },
): AgentAdapterNativeRuntime['localSessions'] {
  if ('limit' in scope)
    return {
      async list(limit, signal) {
        if (limit !== scope.limit) throw new Error('OpenCode history read is outside its admitted limit');
        signal.throwIfAborted();
        const result = await readOpenCodeImport({ limit });
        signal.throwIfAborted();
        return result;
      },
    };
  return {
    async inspect(sessionId, signal) {
      if (sessionId !== scope.sessionId || !isLocalSessionId('opencode', sessionId))
        throw new Error('OpenCode session inspection is outside its admitted session');
      signal.throwIfAborted();
      const { sessions } = await readOpenCodeImport({ sessionId });
      signal.throwIfAborted();
      const session = sessions[0];
      if (!session || session.sessionId !== sessionId) throw new Error('OpenCode session unavailable');
      return session;
    },
  };
}
