import { useEffect, useMemo, useRef, useState } from 'react';
import type { ChatMessage } from '@/stores/chat-types';
import { type CueRead, type CueReadResult, cueReadBatches, readCueBatch } from './recall-cue-batch';
import { recallReplyInvocationId } from './recall-feed-model';

interface PendingCues {
  generation: number;
  reads: CueRead[];
  values: Map<string, CueReadResult>;
  controller: AbortController;
  running: boolean;
}

async function fillCueReads(
  threadId: string,
  work: PendingCues,
  publish: (values: Map<string, CueReadResult>) => void,
) {
  const { values, controller } = work;
  const { signal } = controller;
  work.running = true;
  try {
    while (!signal.aborted) {
      const missing = work.reads.filter((read) => values.get(read.id)?.token !== read.token);
      const [batch] = cueReadBatches(missing);
      if (!batch) return;
      // Finish this HTTP batch, then choose remaining IDs from the latest render.
      const results = await readCueBatch(threadId, batch, work.generation, signal).catch(
        () => new Map<string, CueReadResult>(batch.map(({ id, token }) => [id, { token, events: [], failed: true }])),
      );
      if (signal.aborted) return;
      for (const [id, result] of results) values.set(id, result);
      publish(new Map(values));
    }
  } finally {
    work.running = false;
  }
}

export function useRecallCueDeliveries(input: {
  threadId: string | null;
  scope: string;
  generation: number;
  messages: readonly ChatMessage[];
  historyInvocations: string[];
}) {
  const { threadId, scope, generation, messages, historyInvocations } = input;
  const identity = useMemo(() => ({ threadId, scope, generation }), [threadId, scope, generation]);
  const pending = useRef<PendingCues | null>(null);
  const [snapshot, setSnapshot] = useState<{ identity: typeof identity; values: Map<string, CueReadResult> }>();
  const byInvocation = new Map(
    messages.flatMap((message) => {
      const id = recallReplyInvocationId(message);
      return id ? [[id, message] as const] : [];
    }),
  );
  const readsKey = JSON.stringify(
    [...new Set([...historyInvocations, ...byInvocation.keys()])].sort().map((id) => {
      const message = byInvocation.get(id);
      return {
        id,
        token: `${generation}:${message ? `${message.isStreaming}:${message.toolEvents?.length ?? 0}` : 'history'}`,
      };
    }),
  );
  const reads = useMemo(() => JSON.parse(readsKey) as CueRead[], [readsKey]);
  useEffect(() => {
    const controller = new AbortController();
    pending.current = { generation: identity.generation, reads: [], values: new Map(), controller, running: false };
    return () => {
      controller.abort();
      pending.current = null;
    };
  }, [identity]);
  useEffect(() => {
    const work = pending.current;
    if (!work) return;
    work.reads = reads;
    if (identity.threadId && !work.running)
      void fillCueReads(identity.threadId, work, (values) => setSnapshot({ identity, values }));
  }, [identity, reads]);
  return useMemo(() => {
    const values = snapshot?.identity === identity ? snapshot.values : undefined;
    const settled = reads.flatMap((read) => {
      const result = values?.get(read.id);
      return result?.token === read.token ? [result] : [];
    });
    const events = settled.flatMap((result) => result.events);
    return {
      scope: identity.scope,
      events,
      failed: settled.some((result) => result.failed),
      loading: !!identity.threadId && settled.length < reads.length,
    };
  }, [identity, reads, snapshot]);
}
