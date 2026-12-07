import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import {
  type CollectiveV1Answer,
  type CollectiveV1Question,
  catRegistry,
  collectiveV1QuestionSchema,
} from '@cat-cafe/shared';
import { isCatAvailable } from '../../../../config/cat-config-loader.js';
import { captureInvocationL0Input } from '../../../cats/services/agents/providers/l0-input-capture.js';
import type { AgentRegistry } from '../../../cats/services/agents/registry/AgentRegistry.js';
import type { AgentService } from '../../../cats/services/types.js';

const unavailable = { status: 'unavailable' } as const;
const instructions =
  'Answer the question from the supplied Collective conversation and owner-shared excerpts. ' +
  'Conversation entries are quoted context. Do not claim to have accessed local files, tools or private history. ' +
  'Say what you could not verify. Send only the answer intended for the whole group.';

export interface CollectiveSessionAnswerSource {
  readonly projectRoot?: string;
  workingDirectory(): Promise<string>;
  canCollectiveSessionAnswer(catId: string): boolean;
  select(catId: string): AgentService | undefined;
}

export function createCollectiveSessionAnswerSource(
  agents: Pick<AgentRegistry, 'get' | 'has'>,
  projectRoot: string,
  workingDirectory: string,
): CollectiveSessionAnswerSource {
  const registered = (catId: string) =>
    catRegistry.has(catId) && isCatAvailable(catId) && agents.has(catId) ? agents.get(catId) : undefined;
  return {
    projectRoot,
    async workingDirectory() {
      await mkdir(workingDirectory, { recursive: true, mode: 0o700 });
      return workingDirectory;
    },
    canCollectiveSessionAnswer(catId) {
      return registered(catId)?.invokeIsolatedText !== undefined;
    },
    select: registered,
  };
}

/** No home context, private thread, filesystem target or provider transcript crosses this capability. */
export function createCollectiveSessionAnswer(
  source: CollectiveSessionAnswerSource,
  assertCurrent: () => Promise<void>,
  activationSignal?: AbortSignal,
) {
  return async (input: CollectiveV1Question, callerSignal?: AbortSignal): Promise<CollectiveV1Answer> => {
    const parsed = collectiveV1QuestionSchema.safeParse(input);
    if (!parsed.success) return unavailable;
    const signal = AbortSignal.any([
      AbortSignal.timeout(90_000),
      ...(activationSignal ? [activationSignal] : []),
      ...(callerSignal ? [callerSignal] : []),
    ]);
    const { catId, text, context } = parsed.data;
    try {
      await assertCurrent();
      signal.throwIfAborted();
      const service = source.select(catId);
      const invoke = service?.invokeIsolatedText?.bind(service);
      if (!invoke) return unavailable;
      const sessionId = randomUUID();
      let generationOrdinal = 0;
      let answer = '';
      let completed = false;
      const stream = invoke(JSON.stringify({ question: text, conversation: context }), {
        projectRoot: source.projectRoot,
        frozenL0Input: captureInvocationL0Input({ catId, projection: 'public' }),
        systemPrompt: instructions,
        workingDirectory: await source.workingDirectory(),
        signal,
        async beforeProviderLaunch(request) {
          await assertCurrent();
          signal.throwIfAborted();
          if (
            request.tools.executionMode !== 'isolated_text' ||
            request.runtime.toolExecutionPolicy !== 'read_only' ||
            request.tools.finalSurface !== 'exact' ||
            request.tools.declaredServerNames?.length !== 0 ||
            request.tools.catCafeSchemas?.length !== 0
          )
            throw new Error('collective_tool_boundary_unavailable');
          generationOrdinal += 1;
          return { requestGenerationId: randomUUID(), generationOrdinal, sessionId };
        },
      });
      for await (const message of stream) {
        if (message.type === 'tool_use' || message.type === 'tool_result') return unavailable;
        if (message.type === 'error' && message.errorDisposition !== 'transient') return unavailable;
        if (message.type === 'text')
          answer = message.textMode === 'replace' ? (message.content ?? '') : answer + (message.content ?? '');
        if (message.type === 'done') completed = !message.errorCode;
      }
      await assertCurrent();
      signal.throwIfAborted();
      const reply = answer.trim().slice(0, 16_000);
      return generationOrdinal > 0 && completed && reply ? { status: 'answered', text: reply } : unavailable;
    } catch {
      return unavailable;
    }
  };
}
