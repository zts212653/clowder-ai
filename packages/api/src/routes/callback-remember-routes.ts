import { createHash } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import {
  REMEMBER_QUIET_TARGETS,
  REMEMBER_WRITTEN_OUTCOMES,
  type RememberGroup,
  type RememberGroupRow,
  type RememberRowResult,
  rememberInputSchema,
} from '@cat-cafe/shared';
import type { FastifyInstance } from 'fastify';
import type { InvocationRegistry } from '../domains/cats/services/agents/invocation/InvocationRegistry.js';
import { emitStoredMessageUpdated } from '../domains/cats/services/agents/invocation/lifecycle-message-update.js';
import type { IMessageStore } from '../domains/cats/services/stores/ports/MessageStore.js';
import type { ITurnExecutionStore } from '../domains/cats/services/stores/ports/TurnExecutionStore.js';
import type { SocketManager } from '../infrastructure/websocket/index.js';
import { requireCallbackAuth } from './callback-auth-prehandler.js';
import { originalRememberSubmission, rememberGroupRow } from './remember-original-submission.js';
import { isWatcherMemoryInvocation, watcherRememberSource } from './watcher-memory-source.js';
import { withWatcherRememberForward } from './watcher-remember-forward.js';

interface RememberDeps {
  registry: Pick<InvocationRegistry, 'isLatest'>;
  messageStore: Pick<IMessageStore, 'append' | 'updateExtra' | 'getById'>;
  turnExecutionStore?: Pick<ITurnExecutionStore, 'get'>;
  socketManager: Pick<SocketManager, 'broadcastToRoom' | 'emitToUser'>;
}

/** A row the card already shows as written (or replayed) or as a proposal: a later replay never takes it back. */
function settled(row: RememberGroupRow): boolean {
  return (
    row.statusCode < 400 &&
    !row.error &&
    (!!row.proposalId || row.status === undefined || REMEMBER_WRITTEN_OUTCOMES.has(row.status))
  );
}

/** The one turn every row comes from; none when the rows come from different turns or from no recorded turn. */
function cardTurn(rows: readonly RememberGroupRow[]): string | undefined {
  const turns = new Set(rows.map((row) => row.turnInvocationId));
  const [only] = turns;
  return turns.size === 1 ? only : undefined;
}

// Compared by value: the message store re-encodes the card (Redis reorders object keys), so key order means nothing.
function sameOutcome(a: RememberGroupRow, b: RememberGroupRow): boolean {
  const { turnInvocationId: _a, ...left } = a;
  const { turnInvocationId: _b, ...right } = b;
  return isDeepStrictEqual(left, right);
}

/**
 * The card after another submit of the same request, row by row. A row the card already shows as written (or
 * proposed), or an attempt that answered exactly as before, keeps the row and the turn it came from; only a row whose
 * outcome changed takes this attempt's answer and turn. The card names a turn only when all its rows share one.
 */
function mergedGroup(saved: RememberGroup, attempt: RememberGroup): RememberGroup {
  const before = new Map(saved.rows.map((row) => [row.itemId, row]));
  const rows = attempt.rows.map((row) => {
    const old = before.get(row.itemId);
    return old && (settled(old) || sameOutcome(old, row)) ? old : row;
  });
  const { turnInvocationId: _attemptTurn, ...rest } = attempt;
  const turn = cardTurn(rows);
  return { ...rest, rows, ...(turn ? { turnInvocationId: turn } : {}) };
}

/** A bounded in-process HTTP dispatch. Each original route still runs its own auth, schema and writer. */
export function registerCallbackRememberRoutes(app: FastifyInstance, deps: RememberDeps): void {
  app.post('/api/callbacks/remember', async (request, reply) => {
    const auth = requireCallbackAuth(request, reply);
    if (!auth) return;
    const parsed = rememberInputSchema.safeParse(request.body);
    if (!parsed.success) return reply.code(400).send({ error: 'invalid_request', details: parsed.error.issues });
    if (!(await deps.registry.isLatest(auth.invocationId))) return { status: 'stale_ignored' };
    const groupId = `remember_${createHash('sha256')
      .update(JSON.stringify([auth.userId, auth.catId, auth.threadId, parsed.data.clientRequestId]))
      .digest('hex')
      .slice(0, 32)}`;
    const results: RememberRowResult[] = [];
    for (const item of parsed.data.items) {
      const source = await watcherRememberSource(auth, item, deps.messageStore, deps.turnExecutionStore);
      if (source.error) {
        results.push({ itemId: item.itemId, target: item.target, statusCode: 400, result: { error: source.error } });
        continue;
      }
      const original = originalRememberSubmission(item, groupId);
      if (!original) {
        results.push({
          itemId: item.itemId,
          target: item.target,
          statusCode: 400,
          result: { error: 'invalid_person_revision_action' },
        });
        continue;
      }
      const response = await withWatcherRememberForward(
        request,
        original.path,
        original.payload,
        () =>
          app.inject({
            method: 'POST',
            url: original.path,
            headers: { 'x-invocation-id': auth.invocationId, 'x-callback-token': auth.callbackToken },
            payload: original.payload,
          }),
        source.sourceMessageId,
      );
      const result = response.json<unknown>();
      results.push({
        itemId: item.itemId,
        target: item.target,
        statusCode: response.statusCode,
        result,
      });
      if (
        isWatcherMemoryInvocation(auth) &&
        result &&
        typeof result === 'object' &&
        (('sealed' in result && result.sealed === true) ||
          ('error' in result && ['watcher_round_unverified', 'watcher_round_inactive'].includes(String(result.error))))
      ) {
        // A sealed or uncertain round cannot resume its batch through a later owner control change.
        for (const pending of parsed.data.items.slice(results.length))
          results.push({
            itemId: pending.itemId,
            target: pending.target,
            statusCode: 409,
            result: {
              error: 'sealed' in result && result.sealed === true ? 'watcher_batch_sealed' : 'watcher_batch_stopped',
              performed: false,
              delivered: false,
              caseId: 'caseId' in result ? result.caseId : undefined,
            },
          });
        break;
      }
    }
    if (isWatcherMemoryInvocation(auth)) return { groupId, results };
    const visible = results.filter(
      (row) =>
        !REMEMBER_QUIET_TARGETS.has(row.target) &&
        !(
          row.result &&
          typeof row.result === 'object' &&
          'sourceRole' in row.result &&
          row.result.sourceRole === 'watcher'
        ),
    );
    if (visible.length === 0) return { groupId, results };
    const group: RememberGroup = {
      v: 1,
      groupId,
      rows: visible.map((row) => ({
        ...rememberGroupRow(
          row,
          parsed.data.items.find((item) => item.itemId === row.itemId),
        ),
        turnInvocationId: auth.invocationId,
      })),
      turnInvocationId: auth.invocationId,
    };
    let message = await deps.messageStore.append({
      from: { kind: 'agent', catId: auth.catId },
      userId: auth.userId,
      threadId: auth.threadId,
      content: `这次提交的 ${visible.length} 项记忆`,
      mentions: [],
      timestamp: Date.now(),
      idempotencyKey: groupId,
      extra: {
        rich: {
          v: 1,
          blocks: [
            {
              kind: 'card',
              v: 1,
              id: groupId,
              title: '这次记忆提交结果',
              meta: { kind: 'memory_group', memoryGroup: group },
            },
          ],
        },
      },
    });
    const rich = message.extra?.rich;
    const savedGroup = rich?.blocks.find((block) => block.kind === 'card' && block.id === groupId);
    const saved = savedGroup?.kind === 'card' ? (savedGroup.meta?.memoryGroup as RememberGroup | undefined) : undefined;
    const next = saved ? mergedGroup(saved, group) : group;
    if (rich && savedGroup?.kind === 'card' && !isDeepStrictEqual(saved, next)) {
      const updated = await deps.messageStore.updateExtra(message.id, {
        rich: {
          ...rich,
          blocks: rich.blocks.map((block) =>
            block.kind === 'card' && block.id === groupId
              ? { ...block, meta: { ...block.meta, memoryGroup: next } }
              : block,
          ),
        },
      });
      if (!updated) throw new Error('Memory group message is unavailable');
      message = updated;
      emitStoredMessageUpdated(deps.socketManager, auth.userId, message);
    }
    deps.socketManager.broadcastToRoom([`thread:${auth.threadId}`, `user:${auth.userId}`], 'connector_message', {
      threadId: auth.threadId,
      message: {
        id: message.id,
        from: message.from,
        type: 'cat',
        catId: auth.catId,
        content: message.content,
        timestamp: message.timestamp,
        extra: message.extra,
      },
    });
    return { groupId, messageId: message.id, results };
  });
}
