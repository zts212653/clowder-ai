import type { SessionRecord } from '@cat-cafe/shared';
import type { AgentRegistry } from '../domains/cats/services/agents/registry/AgentRegistry.js';
import { isHomeSession } from '../domains/cats/services/session/session-scope.js';
import type { ISessionChainStore } from '../domains/cats/services/stores/ports/SessionChainStore.js';
import type { AgentService, ProviderNativeControlScope } from '../domains/cats/services/types.js';

type TargetCapability = 'requestNativeGoal' | 'requestNativeReview';

export interface NativeSessionTarget {
  readonly catId: string;
  readonly sessionId: string;
  readonly service: Pick<AgentService, TargetCapability>;
  readonly scope: ProviderNativeControlScope;
}

export function nativeControlScope(session: SessionRecord, projectPath?: string): ProviderNativeControlScope {
  return {
    userId: session.userId,
    source: {
      threadId: session.threadId,
      durableSessionId: session.id,
      workingDirectory: session.workingDirectory ?? projectPath,
      nativeSessionBinding: session.nativeSessionBinding,
      hostExecutionBoundary: session.hostExecutionBoundary,
    },
  };
}

export async function resolveNativeSessionTarget(input: {
  readonly agentRegistry: AgentRegistry;
  readonly sessionChainStore: ISessionChainStore;
  readonly threadId: string;
  readonly userId: string;
  readonly requestedCatId?: string;
  readonly capability: TargetCapability;
}): Promise<NativeSessionTarget | null> {
  const candidates = await listNativeSessionTargets(input);
  return candidates.length === 1 ? candidates[0] : null;
}

export async function listNativeSessionTargets(input: {
  readonly agentRegistry: AgentRegistry;
  readonly sessionChainStore: ISessionChainStore;
  readonly threadId: string;
  readonly userId: string;
  readonly requestedCatId?: string;
  readonly capability: TargetCapability;
}): Promise<NativeSessionTarget[]> {
  const sessions = await input.sessionChainStore.getChainByThread(input.threadId);
  const candidates = sessions.filter(
    (session) =>
      isHomeSession(session) &&
      session.status === 'active' &&
      session.userId === input.userId &&
      !!session.cliSessionId &&
      (!input.requestedCatId || session.catId === input.requestedCatId) &&
      input.agentRegistry.has(session.catId),
  );
  return candidates
    .flatMap((session) => {
      const { catId, cliSessionId } = session;
      const service = input.agentRegistry.get(catId);
      const operation = service[input.capability]?.bind(service);
      return cliSessionId && operation
        ? [
            {
              catId,
              sessionId: cliSessionId,
              service: { [input.capability]: operation },
              scope: nativeControlScope(session),
            },
          ]
        : [];
    })
    .sort((left, right) => left.catId.localeCompare(right.catId));
}
