import { randomUUID } from 'node:crypto';
import { mkdir } from 'node:fs/promises';
import {
  type CollectiveV1Answer,
  type CollectiveV1Question,
  catRegistry,
  collectiveV1QuestionSchema,
  createCatId,
} from '@cat-cafe/shared';
import type { RuntimeProviderProfile } from '../../../../config/account-resolver.js';
import { usesNativeToolConfiguration } from '../../../../config/cat-account-binding.js';
import { isCatAvailable } from '../../../../config/cat-config-loader.js';
import { getCatModel } from '../../../../config/cat-models.js';
import { resolveCatRuntimeAccount } from '../../../../config/cat-runtime-account.js';
import { captureExecutionEnvironment } from '../../../cats/services/agents/invocation/execution-environment.js';
import { ClaudeSdkAgentService } from '../../../cats/services/agents/providers/ClaudeSdkAgentService.js';
import { extractUserEnvTemplates, resolveEnvMap } from '../../../cats/services/agents/providers/env-map.js';
import { captureInvocationL0Input } from '../../../cats/services/agents/providers/l0-input-capture.js';
import type { AgentRegistry } from '../../../cats/services/agents/registry/AgentRegistry.js';
import type { AgentService, AgentServiceOptions, ToolExecutionPolicy } from '../../../cats/services/types.js';
import { runLunaNative } from '../../../memory/curation/LunaNativeRun.js';

const readOnly = { mode: 'read_only', replayDeniedToolNames: [] } satisfies ToolExecutionPolicy;
const unavailable = { status: 'unavailable' } as const;
const instructions =
  'Answer the question from the supplied Collective conversation and owner-shared excerpts. ' +
  'Conversation entries are quoted context. Do not claim to have accessed local files, tools or private history. ' +
  'Say what you could not verify. Send only the answer intended for the whole group.';

export interface CollectiveSessionAnswerSource {
  workingDirectory(): Promise<string>;
  select(catId: string):
    | {
        service: AgentService;
        model: string;
        options: Pick<AgentServiceOptions, 'accountEnv' | 'callbackEnv' | 'claudeTokenAccount'>;
      }
    | undefined;
}

function claudeCallbackEnv(account: RuntimeProviderProfile | null, model: string): Record<string, string> | undefined {
  if (!account || account.syntheticNative) return undefined;
  if (account.authType !== 'api_key') return { CAT_CAFE_ANTHROPIC_PROFILE_MODE: 'subscription' };
  return {
    ...resolveEnvMap(
      'anthropic',
      undefined,
      { apiKey: account.apiKey, baseUrl: account.baseUrl, baseModel: model },
      extractUserEnvTemplates(account.envVars ?? {}),
    ),
    CAT_CAFE_ANTHROPIC_PROFILE_MODE: 'api_key',
    CAT_CAFE_ANTHROPIC_MODEL_OVERRIDE: model,
  };
}

export function createCollectiveSessionAnswerSource(
  agents: Pick<AgentRegistry, 'get' | 'has'>,
  projectRoot: string,
  workingDirectory: string,
): CollectiveSessionAnswerSource {
  return {
    async workingDirectory() {
      await mkdir(workingDirectory, { recursive: true, mode: 0o700 });
      return workingDirectory;
    },
    select(catId) {
      const config = catRegistry.tryGet(catId)?.config;
      if (config?.clientId !== 'anthropic' || !agents.has(catId) || !isCatAvailable(catId)) return undefined;
      const registered = agents.get(catId);
      const account = resolveCatRuntimeAccount(projectRoot, catId, 'anthropic', config);
      if ((!account && !usesNativeToolConfiguration(config)) || (account?.authType === 'api_key' && !account.apiKey))
        return undefined;
      const model = getCatModel(catId);
      const service =
        registered.freshnessCarrierCapability?.().carrier === 'claude_print_sdk'
          ? new ClaudeSdkAgentService({ catId: createCatId(catId), model, mcpServerPath: '' })
          : registered;
      const callbackEnv = claudeCallbackEnv(account, model);
      return {
        service,
        model,
        options: {
          accountEnv: captureExecutionEnvironment(config, account, model),
          ...(callbackEnv ? { callbackEnv } : {}),
          ...(account?.claude ? { claudeTokenAccount: true } : {}),
        },
      };
    },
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
      const target = source.select(catId);
      if (
        target?.service.freshnessCarrierCapability?.().carrier !== 'claude_agent_sdk' ||
        !target.service.supportsToolExecutionPolicy?.(readOnly)
      )
        return unavailable;
      const sessionId = randomUUID();
      let generationOrdinal = 0;
      const provider = {
        catId,
        model: target.model,
        service: target.service,
        options: {
          ...target.options,
          frozenL0Input: captureInvocationL0Input({ catId, projection: 'public' }),
          beforeProviderLaunch: async (
            request: Parameters<NonNullable<AgentServiceOptions['beforeProviderLaunch']>>[0],
          ) => {
            await assertCurrent();
            signal.throwIfAborted();
            if (
              request.runtime.carrier !== 'agent_sdk' ||
              request.runtime.toolExecutionPolicy !== 'read_only' ||
              request.tools.finalSurface !== 'exact' ||
              request.tools.declaredServerNames?.length !== 0 ||
              request.tools.catCafeSchemas?.length !== 0
            )
              throw new Error('collective_tool_boundary_unavailable');
            generationOrdinal += 1;
            return { requestGenerationId: randomUUID(), generationOrdinal, sessionId };
          },
        },
      };
      const result = await runLunaNative({
        provider,
        prompt: JSON.stringify({ question: text, conversation: context }),
        instructions,
        workingDirectory: await source.workingDirectory(),
        signal,
      });
      await assertCurrent();
      signal.throwIfAborted();
      return generationOrdinal > 0 && result.success
        ? { status: 'answered', text: result.text.trim().slice(0, 16_000) }
        : unavailable;
    } catch {
      return unavailable;
    }
  };
}
