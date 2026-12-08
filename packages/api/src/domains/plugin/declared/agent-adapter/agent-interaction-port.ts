import { randomUUID } from 'node:crypto';
import { type EntrustedWorkTaskRefV1, runtimeProviderInteractionRequestSchema } from '@cat-cafe/shared';
import type { WindowsProviderHostScope } from '../../../../utils/windows-provider-host.js';
import type { AgentServiceOptions } from '../../../cats/services/types.js';
import type { RuntimeInteractionPort } from '../../../runtime-interaction/ports/RuntimeInteractionPort.js';

const asRecord = (value: unknown): Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};

export function createAgentInteractionPort({
  audit,
  interactionPort,
  owner,
  nativeId,
  providerId,
  questionMethod,
  questionTitle,
  elicitationMethod,
  signal,
  isCurrent,
  resolveEntrustedWorkTaskRef,
}: {
  audit: AgentServiceOptions['auditContext'];
  interactionPort?: RuntimeInteractionPort;
  owner: WindowsProviderHostScope['execution'];
  nativeId: string;
  providerId: string;
  questionMethod: string;
  questionTitle: string;
  elicitationMethod: string;
  signal: AbortSignal;
  isCurrent: () => boolean;
  resolveEntrustedWorkTaskRef?: () => Promise<EntrustedWorkTaskRefV1 | undefined>;
}) {
  if (
    !interactionPort ||
    !audit ||
    !owner.userId ||
    !owner.threadId ||
    audit.userId !== owner.userId ||
    audit.threadId !== owner.threadId ||
    audit.catId !== owner.catId ||
    audit.invocationId !== owner.invocationId
  )
    return;
  const controller = new AbortController();
  const seen = new Set<number>();
  const assertCurrent = () => {
    if (!isCurrent()) throw new Error('Native interaction lost its admitted session');
  };
  return {
    async requestInteraction(input: unknown, requested: AbortSignal) {
      const requestSignal = AbortSignal.any([signal, requested, controller.signal]);
      requestSignal.throwIfAborted();
      assertCurrent();
      const { provider, questions, elicitation } = asRecord(input);
      const coordinate = asRecord(provider);
      const { requestId, turnId, itemId, method } = coordinate;
      const question = method === questionMethod;
      if (
        coordinate.providerId !== providerId ||
        coordinate.threadId !== nativeId ||
        (method !== questionMethod && method !== elicitationMethod) ||
        typeof requestId !== 'number' ||
        !Number.isSafeInteger(requestId) ||
        seen.has(requestId) ||
        typeof turnId !== 'string' ||
        !turnId ||
        (question && (typeof itemId !== 'string' || !itemId))
      )
        throw new Error('Native interaction exceeds its admitted scope');
      const { message, serverName, mode, requestedSchema, elicitationId, url } = asRecord(elicitation);
      if (!question && (typeof serverName !== 'string' || !serverName.trim()))
        throw new Error('Native elicitation is missing its provider server');
      const parsed = runtimeProviderInteractionRequestSchema.parse({
        version: 1,
        interactionId: randomUUID(),
        owner: { userId: audit.userId, threadId: audit.threadId, catId: audit.catId, invocationId: audit.invocationId },
        provider: { providerId, method, requestId, threadId: nativeId, turnId, ...(question ? { itemId } : {}) },
        createdAt: Date.now(),
        ...(question
          ? { title: questionTitle, kind: 'question', questions }
          : {
              kind: 'elicitation',
              title: mode === 'form' ? `${serverName} 需要补充信息` : `${serverName} 需要你完成操作`,
              mode,
              message,
              ...(mode === 'form' ? { requestedSchema } : { elicitationId, url }),
              decisions: [
                { id: 'accept', label: '提交', outcome: 'accept' },
                { id: 'decline', label: '拒绝', outcome: 'decline' },
                { id: 'cancel', label: '取消', outcome: 'cancel' },
              ],
            }),
      });
      seen.add(requestId);
      const entrustedWorkTaskRef = question ? await resolveEntrustedWorkTaskRef?.().catch(() => undefined) : undefined;
      requestSignal.throwIfAborted();
      assertCurrent();
      return interactionPort.request(entrustedWorkTaskRef ? { ...parsed, entrustedWorkTaskRef } : parsed, {
        signal: requestSignal,
      });
    },
    async close() {
      const reason = signal.aborted ? 'provider_cancelled' : 'transport_lost';
      controller.abort(reason);
      if (seen.size) await interactionPort.invalidateInvocation(audit.invocationId, reason).catch(() => undefined);
    },
  };
}
