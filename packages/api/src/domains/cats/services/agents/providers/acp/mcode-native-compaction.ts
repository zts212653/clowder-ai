import type { ProviderCompactionObservation } from '../../../types.js';
import type { AcpClient } from './AcpClient.js';

export interface NativeCompactionNotNeeded {
  readonly outcome: 'not_needed';
}

/** Qualified against MiniMax Code 0.8.8's built-in ACP /compact response. */
export async function requestMcodeCompaction(input: {
  client: Pick<AcpClient, 'loadSession' | 'promptStream' | 'cancelSession'>;
  sessionId: string;
  workingDirectory: string;
  invocationId: string;
  timeoutMs: number;
  onObserved?: (event: ProviderCompactionObservation) => Promise<void>;
  /** Releases session custody only when the actual operation (including a late load) settles. */
  onSettled?: () => void;
}): Promise<ProviderCompactionObservation | NativeCompactionNotNeeded> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const operation = async () => {
    const loaded = await input.client.loadSession(input.sessionId, input.workingDirectory, []);
    if (expired) throw new Error('mcode_native_compaction_timeout');
    if (loaded.sessionId !== input.sessionId) throw new Error('mcode_native_session_mismatch');
    const { events, text, stopReason } = await collectCompaction(input.client, input.sessionId, input.timeoutMs);
    if (expired) throw new Error('mcode_native_compaction_timeout');
    if (stopReason !== 'end_turn') throw new Error('mcode_native_compaction_incomplete');
    if (text === 'No compaction is needed for this conversation yet.') return { outcome: 'not_needed' as const };
    if (!text.startsWith('Compaction completed.\n')) throw new Error('mcode_native_compaction_unverified');
    const counts = [...text.matchAll(/^(?:Messages|Tokens): ([\d,]+) → ([\d,]+)$/gm)].map((match) => [
      Number(match[1].replaceAll(',', '')),
      Number(match[2].replaceAll(',', '')),
    ]);
    if (
      !counts.length ||
      counts.some(([before, after]) => !Number.isSafeInteger(before) || !Number.isSafeInteger(after))
    )
      throw new Error('mcode_native_compaction_unverified');
    // Rebuilding native instructions can increase the token count. Only the
    // provider's explicit no-op result means nothing happened, not a heuristic.
    const usage = events
      .filter((event) => event.sessionId === input.sessionId && event.update.sessionUpdate === 'usage_update')
      .at(-1)?.update;
    const used = usage?.used;
    const size = usage?.size;
    const contextUsage =
      typeof used === 'number' &&
      Number.isFinite(used) &&
      used >= 0 &&
      typeof size === 'number' &&
      Number.isFinite(size) &&
      size > 0
        ? { usedTokens: used, windowTokens: size }
        : undefined;
    const event: ProviderCompactionObservation = {
      eventId: `context-compaction:mcode:${input.sessionId}:${input.invocationId}`,
      runtimeSessionId: input.sessionId,
      evidenceRef: `mcode_acp_compact:${input.sessionId}:${input.invocationId}`,
    };
    await input.onObserved?.(event);
    // Even read-only /context uses the prompt/cancel lifecycle. A timeout would
    // seal this completed session. Optional usage must never start another turn.
    return contextUsage ? { ...event, contextUsage } : { ...event, contextUsageStatus: 'unavailable' as const };
  };
  let expired = false;
  try {
    return await Promise.race([
      operation().finally(input.onSettled),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => {
          expired = true;
          input.client.cancelSession(input.sessionId);
          reject(new Error('mcode_native_compaction_timeout'));
        }, input.timeoutMs);
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

async function collectCompaction(client: Pick<AcpClient, 'promptStream'>, sessionId: string, timeoutMs: number) {
  const events = [];
  const stream = client.promptStream(sessionId, '/compact', { timeoutMs });
  let next = await stream.next();
  while (!next.done) {
    events.push(next.value);
    next = await stream.next();
  }
  const text = events
    .flatMap((event) => {
      if (event.sessionId !== sessionId || event.update.sessionUpdate !== 'agent_message_chunk') return [];
      const content = event.update.content;
      return content && !Array.isArray(content) && content.type === 'text' ? [content.text] : [];
    })
    .join('')
    .trim();
  return { events, text, stopReason: next.value };
}
