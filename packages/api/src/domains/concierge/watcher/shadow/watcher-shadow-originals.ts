import type { TurnExecutionRecord } from '@cat-cafe/shared';
import type { IMessageStore, StoredMessage } from '../../../cats/services/stores/ports/MessageStore.js';
import type { ITurnExecutionStore } from '../../../cats/services/stores/ports/TurnExecutionStore.js';
import { watcherMessageTime, watcherPanelMessageVisible } from '../panel/watcher-panel-context.js';

type Executions = Pick<ITurnExecutionStore, 'get' | 'listSettled' | 'settledHead'>;
export type ShadowOriginal = StoredMessage & {
  shadowSettlement?: { reason?: string; settledAt?: number; invocationId?: string };
};

/** Snapshot before the member starts; late parallel replies are metadata-only missing evidence. */
export async function freezeShadowOriginals(
  messages: IMessageStore,
  source: TurnExecutionRecord,
  cutoff: StoredMessage,
  executions?: Executions,
): Promise<ShadowOriginal[]> {
  const at = source.responseSettlement!.settledAt;
  const rows = await messages.getByThreadBefore(source.threadId, at + 1, 20, undefined, source.userId);
  const visible = [
    ...new Map(
      [...rows, cutoff]
        .filter((m) => watcherPanelMessageVisible(m, source.userId, source.threadId) && watcherMessageTime(m) <= at)
        .map((m) => [m.id, structuredClone(m)]),
    ).values(),
  ];
  const byReply = new Map<string, TurnExecutionRecord>();
  if (executions && visible.some((m) => m.catId && !m.lifecycle)) {
    const head = await executions.settledHead(source.userId, source.threadId);
    let cursor = 0;
    for (;;) {
      const page = await executions.listSettled({
        userId: source.userId,
        threadId: source.threadId,
        afterSequence: cursor,
        limit: 200,
      });
      for (const row of page.records)
        if (row.responseSettlement?.kind === 'message') byReply.set(row.responseSettlement.messageId, row);
      if (!page.hasMore || page.nextCursor >= head) break;
      if (page.nextCursor <= cursor) throw new Error('Shadow settlement cursor did not advance');
      cursor = page.nextCursor;
    }
  }
  return Promise.all(
    visible.map(async (m) => {
      const id = m.lifecycle?.kind === 'response' ? m.lifecycle.invocationId : undefined;
      const execution =
        m.id === cutoff.id &&
        source.responseSettlement?.kind === 'message' &&
        source.responseSettlement.messageId === m.id
          ? source
          : id && executions
            ? await executions.get(id)
            : byReply.get(m.id);
      const settled = execution?.responseSettlement;
      const response = Boolean(id || execution || m.catId);
      const valid =
        settled?.kind === 'message' &&
        settled.messageId === m.id &&
        execution?.userId === source.userId &&
        execution.threadId === source.threadId;
      const reason = response
        ? !valid
          ? 'response_settlement_unverified'
          : settled.settledAt > at
            ? 'response_settled_after_cutoff'
            : undefined
        : undefined;
      if (reason)
        return {
          id: m.id,
          threadId: m.threadId,
          userId: m.userId,
          catId: m.catId,
          from: m.from,
          timestamp: m.timestamp,
          mentions: [],
          content: '',
          shadowSettlement: {
            reason,
            ...(valid ? { settledAt: settled.settledAt } : {}),
            ...(execution ? { invocationId: execution.invocationId } : {}),
          },
        };
      const copy =
        m.recall || m._tombstone
          ? {
              id: m.id,
              threadId: m.threadId,
              userId: m.userId,
              catId: m.catId,
              from: m.from,
              timestamp: m.timestamp,
              mentions: [],
              content: '[原消息已撤回]',
            }
          : m;
      return {
        ...copy,
        ...(valid ? { shadowSettlement: { settledAt: settled.settledAt, invocationId: execution!.invocationId } } : {}),
      };
    }),
  );
}

function references(value: unknown, ids: Set<string>): void {
  if (!value || typeof value !== 'object') return;
  if (Array.isArray(value)) {
    for (const item of value) references(item, ids);
    return;
  }
  for (const [key, item] of Object.entries(value)) {
    if ((key === 'sourceMessageId' || key === 'messageId') && typeof item === 'string') ids.add(item);
    else references(item, ids);
  }
}

export async function shadowIntentMaterial(
  messages: IMessageStore,
  source: TurnExecutionRecord,
  cutoff: StoredMessage,
  payload?: unknown,
  frozen?: readonly ShadowOriginal[],
  executions?: Executions,
) {
  const originals = structuredClone(frozen ?? (await freezeShadowOriginals(messages, source, cutoff, executions)));
  const selected = originals.filter(
    (m) =>
      watcherPanelMessageVisible(m, source.userId, source.threadId) &&
      watcherMessageTime(m) <= source.responseSettlement!.settledAt &&
      !m.shadowSettlement?.reason,
  );
  const project = (m: StoredMessage) => ({ ...structuredClone(m), messageId: m.id, truncated: false });
  const ids = new Set<string>();
  references(payload, ids);
  const missingSources = originals
    .filter((m) => m.shadowSettlement?.reason)
    .map((m) => ({ messageId: m.id, ...m.shadowSettlement }));
  const citedOriginals = [];
  for (const id of ids) {
    const original = selected.find((m) => m.id === id);
    if (original) citedOriginals.push(project(original));
    else if (!missingSources.some((m) => m.messageId === id))
      missingSources.push({ messageId: id, reason: 'not_in_frozen_cutoff_window' });
  }
  return {
    source: structuredClone(source),
    cutoff: selected.some((m) => m.id === cutoff.id) ? project(selected.find((m) => m.id === cutoff.id)!) : null,
    cutoffAt: source.responseSettlement!.settledAt,
    previous: selected.map(project),
    citedOriginals,
    citedOriginal: citedOriginals[0] ?? null,
    missingSources,
    coverage:
      'full frozen bodies/metadata from at most20 watcher-visible recent messages plus the exact settled cutoff; late/unreconstructable versions are missing evidence, not cutoff text; not full native history',
  };
}
