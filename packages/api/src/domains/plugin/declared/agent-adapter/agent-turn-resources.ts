import { mkdtemp } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { type WindowsProviderHostScope, windowsProviderHostScopeFor } from '../../../../utils/windows-provider-host.js';
import {
  launchWithVerifiedMessageImages,
  VerifiedMessageImageError,
} from '../../../cats/services/agents/verified-message-image-input.js';
import type { AgentAdapterV2HostContext } from '../agent-adapter-session-provider.js';
import type { ResolveAgentAdapterV2Transport } from './agent-adapter-access.js';
import { createAgentContinuationRecorder } from './agent-continuation-recorder.js';
import { createAgentGeneratedImagePort } from './agent-generated-image-port.js';
import type { createAgentInteractionPort } from './agent-interaction-port.js';
import { refuseAgentLaunch as rejected } from './launch/agent-launch-gatekeeper.js';

type Continuation = Parameters<typeof createAgentContinuationRecorder>[0];

/** Bind turn resources to the retained owner and dispose them when the stream ends. */
export async function invokeRetainedAgentTurn({
  invokeModule,
  invocation,
  nativeId,
  imageHome,
  exactResume,
  interaction,
  job,
  prepared,
  record,
  context,
  params,
  signal,
  isCurrent,
}: {
  invokeModule: Parameters<ResolveAgentAdapterV2Transport>[2];
  invocation: string;
  nativeId: string;
  imageHome?: Parameters<typeof createAgentGeneratedImagePort>[0];
  exactResume: boolean;
  interaction?: () => ReturnType<typeof createAgentInteractionPort>;
  job?: WindowsProviderHostScope;
  prepared: Continuation['prepared'];
  record?: Continuation['record'];
  context?: AgentAdapterV2HostContext;
  params: Record<string, unknown>;
  signal: AbortSignal;
  isCurrent: () => boolean;
}) {
  const imageInput = context?.nativeLaunch?.messageImageInput;
  const invoke = async (paths?: readonly string[]) => {
    const question = interaction?.();
    const anchor = context?.nativeLaunch?.recoveryAnchor;
    const assertBinding = context?.nativeLaunch?.assertSessionBindingCurrent;
    const recordContinuation =
      exactResume &&
      !imageInput &&
      job &&
      record &&
      assertBinding &&
      anchor &&
      anchor.threadId === job.execution.threadId &&
      anchor.invocationId === invocation &&
      anchor.invocationId === job.execution.invocationId &&
      anchor.promptMessageIds.length > 0 &&
      anchor.promptMessageIds.every((id) => id.trim())
        ? createAgentContinuationRecorder({
            signal,
            invocationId: invocation,
            prepared,
            record,
            async assertCurrent() {
              await assertBinding();
              if (!isCurrent() || windowsProviderHostScopeFor(invocation) !== job)
                rejected('capacity continuation lost its admitted session');
            },
          })
        : undefined;
    const publishGeneratedImage = createAgentGeneratedImagePort(
      imageHome,
      nativeId,
      context?.action === 'startTurn' ? context : undefined,
      async () => {
        await assertBinding?.();
        if (!isCurrent()) rejected('native image session changed');
      },
    );
    const input = paths?.length ? { ...params, nativeImagePaths: paths } : params;
    if (!question && !recordContinuation && !publishGeneratedImage) return invokeModule('startTurn', input, signal);
    const stream = (await invokeModule('startTurn', input, signal, {
      requestInteraction: question?.requestInteraction,
      recordContinuation,
      publishGeneratedImage,
    }).catch(async (error) => {
      await question?.close();
      throw error;
    })) as AsyncIterable<unknown> | undefined;
    if (typeof stream?.[Symbol.asyncIterator] !== 'function') {
      await question?.close();
      return stream;
    }
    return (async function* () {
      try {
        yield* stream;
      } finally {
        await question?.close();
      }
    })();
  };
  if (!imageInput) return invoke();
  return launchWithVerifiedMessageImages(
    {
      ...imageInput,
      signal,
      createDirectory: () => mkdtemp(join(tmpdir(), 'agent-turn-image-')),
      validate(images) {
        if (images.some(({ mimeType }) => mimeType === 'image/svg+xml'))
          throw new VerifiedMessageImageError('image_input_invalid', '原生图片输入需为 PNG/JPEG/GIF/WebP 格式。');
      },
    },
    async (stage) => {
      const stream = (await invoke(stage ? (await stage()).paths : undefined)) as AsyncIterable<unknown> | undefined;
      if (typeof stream?.[Symbol.asyncIterator] !== 'function') rejected('Native image turn did not return a stream');
      return stream;
    },
  );
}
