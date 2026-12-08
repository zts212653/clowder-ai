import { isAbsolute, normalize, resolve } from 'node:path';
import type { AgentAdapterLocalSession, AgentAdapterLocalSessionList } from '@clowder-ai/agent-contract';
import { pathsEqual } from '../../../../../utils/project-path.js';
import type { AcpClient } from '../../agents/providers/acp/AcpClient.js';

export function matchesAcpSessionWorkspace(reported: string, cwd: string): boolean {
  // Some Windows ACP clients report an extra slash before the drive letter.
  if (process.platform === 'win32' && /^\/[a-z]:\//i.test(reported)) {
    const drivePath = reported.slice(1);
    if (drivePath.split(/[\\/]/).includes('..')) return false;
    return pathsEqual(resolve(drivePath), cwd);
  }
  return isAbsolute(reported) && pathsEqual(normalize(reported), cwd);
}

/** Enumerate reported candidates without loading a native session or inferring activity. */
export async function readAcpLocalSessions(
  client: Pick<AcpClient, 'listNativeSessions'>,
  cwd: string,
  limit: number,
  signal: AbortSignal,
): Promise<AgentAdapterLocalSessionList> {
  const sessions: AgentAdapterLocalSessionList['sessions'] = [];
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    signal.throwIfAborted();
    if (cursor) seen.add(cursor);
    const page = await client.listNativeSessions({ cwd, ...(cursor ? { cursor } : {}) }, signal);
    for (const row of page.sessions) {
      if (!matchesAcpSessionWorkspace(row.cwd, cwd)) continue;
      const observedAt = row.updatedAt === undefined ? undefined : Date.parse(row.updatedAt);
      sessions.push({
        clientId: 'acp',
        sessionId: row.sessionId,
        projectPath: cwd,
        firstPrompt: '',
        turnCount: null,
        ...(observedAt !== undefined && Number.isFinite(observedAt) && observedAt >= 0
          ? { lastActivityAt: observedAt }
          : {}),
      });
    }
    cursor = page.nextCursor;
  } while (cursor && !seen.has(cursor) && sessions.length < limit);
  return { sessions: sessions.slice(0, limit), limited: Boolean(cursor) || sessions.length > limit };
}

/** Select only metadata reported for the already-authorized physical workspace. */
export async function inspectAcpLocalSession(
  client: Pick<AcpClient, 'listNativeSessions'>,
  cwd: string,
  clientId: 'acp' | 'google',
  sessionId: string,
  signal: AbortSignal,
): Promise<AgentAdapterLocalSession> {
  const seen = new Set<string>();
  let cursor: string | undefined;
  do {
    signal.throwIfAborted();
    if (cursor) seen.add(cursor);
    const page = await client.listNativeSessions({ cwd, ...(cursor ? { cursor } : {}) }, signal);
    const found = page.sessions.find((row) => row.sessionId === sessionId && matchesAcpSessionWorkspace(row.cwd, cwd));
    if (found) {
      const observedAt = Date.parse(found.updatedAt ?? '');
      return {
        clientId,
        sessionId,
        projectPath: cwd,
        firstPrompt: '',
        turnCount: null,
        // Zero represents unreported activity in the existing inspection contract.
        lastActivityAt: Number.isFinite(observedAt) && observedAt >= 0 ? observedAt : 0,
      };
    }
    cursor = page.nextCursor;
  } while (cursor && !seen.has(cursor));
  throw new Error('Native ACP session is unavailable in this workspace');
}
