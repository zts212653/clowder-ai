import type { AgentAdapterLocalSessionList } from '@clowder-ai/agent-contract';
import type { AcpClient } from '../../agents/providers/acp/AcpClient.js';

/** Enumerate reported candidates without loading a native session or inferring activity. */
export async function readAcpLocalSessions(
  client: Pick<AcpClient, 'listNativeSessions'>,
  cwd: string,
  limit: number,
  signal: AbortSignal,
): Promise<AgentAdapterLocalSessionList> {
  const sessions: AgentAdapterLocalSessionList['sessions'] = [];
  let cursor: string | undefined;
  do {
    const page = await client.listNativeSessions({ cwd, ...(cursor ? { cursor } : {}) }, signal);
    for (const row of page.sessions) {
      const observedAt = row.updatedAt === undefined ? undefined : Date.parse(row.updatedAt);
      sessions.push({
        clientId: 'acp',
        sessionId: row.sessionId,
        projectPath: row.cwd,
        firstPrompt: '',
        turnCount: null,
        ...(observedAt !== undefined && Number.isFinite(observedAt) && observedAt >= 0
          ? { lastActivityAt: observedAt }
          : {}),
      });
    }
    cursor = page.nextCursor;
  } while (cursor && sessions.length < limit);
  return { sessions: sessions.slice(0, limit), limited: Boolean(cursor) || sessions.length > limit };
}
