import { createHash } from 'node:crypto';
import { z } from 'zod';
import { resolveThreadAccess } from '../../cats/services/session/thread-access-policy.js';
import type { IThreadStore } from '../../cats/services/stores/ports/ThreadStore.js';
import type {
  InvocationUsageIndex,
  InvocationUsageIndexQuery,
} from '../../cats/services/stores/redis/invocation-usage-index.js';
import { currentPluginOwnerRequestContext } from '../carrier/plugin-owner-request-context.js';

const time = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const id = z.string().min(1).max(256);
const filterSchema = z
  .object({
    threadId: id.optional(),
    catId: id.optional(),
    sinceMs: time.default(0),
    untilMs: time.default(Number.MAX_SAFE_INTEGER),
    cursor: z
      .string()
      .regex(/^[A-Za-z0-9_-]{1,1024}$/)
      .optional(),
    limit: z.number().int().min(1).max(200).default(100),
  })
  .strict()
  .refine((filter) => filter.sinceMs <= filter.untilMs);
const number = z.number().finite().nonnegative().optional();
const usageSchema = z.object({
  inputTokens: number,
  outputTokens: number,
  totalTokens: number,
  cacheReadTokens: number,
  cacheCreationTokens: number,
  cacheCreation5mTokens: number,
  cacheCreation1hTokens: number,
  costUsd: number,
  costEstimated: z.boolean().optional(),
  durationMs: number,
  durationApiMs: number,
  numTurns: number,
  contextWindowSize: number,
  lastTurnInputTokens: number,
  isCumulativeUsage: z.boolean().optional(),
  contextUsedTokens: number,
  contextResetsAtMs: number,
});
const countsSchema = z.object({
  native: time,
  mcp: time,
  skill: time,
});
const executionSchema = z.object({ model: id, provider: id, carrier: id.optional() });

export interface PluginInvocationUsageRow {
  readonly invocationId: string;
  readonly threadId: string;
  readonly catId: string;
  readonly model: string;
  readonly provider: string;
  readonly carrier: string;
  readonly accountRef?: string;
  readonly intent: 'execute' | 'ideate' | 'compact';
  readonly status: 'succeeded' | 'failed' | 'canceled';
  readonly usage: Readonly<z.infer<typeof usageSchema>>;
  readonly toolCounts?: Readonly<z.infer<typeof countsSchema>>;
  readonly recordedAt: number;
}

export interface PluginUsageHost {
  listInvocations(filter: z.input<typeof filterSchema>): Promise<{
    readonly items: readonly PluginInvocationUsageRow[];
    readonly nextCursor?: string;
  }>;
}

function projectCandidate(
  { member, recordedAt, catId, record }: Awaited<ReturnType<InvocationUsageIndex['read']>>[number],
  query: InvocationUsageIndexQuery,
) {
  if (
    !record ||
    record.userId !== query.userId ||
    (query.threadId !== undefined && record.threadId !== query.threadId) ||
    (query.catId !== undefined && catId !== query.catId) ||
    (record.usageRecordedAt ?? record.usageIndexAt) !== recordedAt
  )
    return [];
  if (record.status !== 'succeeded' && record.status !== 'failed' && record.status !== 'canceled') return [];
  const storedUsage = record.usageByCat?.[catId];
  const usage = usageSchema.safeParse(storedUsage);
  const toolCounts = countsSchema.safeParse(record.toolCounts?.[catId]);
  if (!usage.success && !toolCounts.success) return [];
  const execution = executionSchema.safeParse(record.usageIdentityByCat?.[catId]);
  const ref = storedUsage?.executionAccount?.accountRef;
  const accountRef =
    typeof ref === 'string' && ref
      ? createHash('sha256').update(query.userId).update('\0').update(ref).digest('hex').slice(0, 24)
      : undefined;
  const row: PluginInvocationUsageRow = {
    invocationId: record.id,
    threadId: record.threadId,
    catId,
    provider: execution.data?.provider ?? 'unknown',
    model: execution.data?.model ?? 'unknown',
    carrier: execution.data?.carrier ?? 'unknown',
    ...(accountRef ? { accountRef } : {}),
    intent: record.intent,
    status: record.status,
    usage: usage.data ?? {},
    ...(toolCounts.success ? { toolCounts: toolCounts.data } : {}),
    recordedAt,
  };
  return [{ member, row }];
}

export function createPluginUsageHost(deps: {
  pluginInstanceId: string;
  ownerUserId: string;
  threadStore: Pick<IThreadStore, 'get' | 'list'>;
  index: Pick<InvocationUsageIndex, 'read' | 'backfill'>;
  assertCurrent: () => Promise<void>;
}): PluginUsageHost {
  return {
    async listInvocations(input) {
      const request = currentPluginOwnerRequestContext(deps.pluginInstanceId);
      if (!request?.requestIdentity || request.userId !== deps.ownerUserId) {
        throw new Error('Usage history requires an authenticated owner request');
      }
      await request.assertCurrent();
      await deps.assertCurrent();
      const { cursor, limit, ...filter } = filterSchema.parse(input);
      const query = { ...filter, userId: request.userId };
      const scope = createHash('sha256').update(JSON.stringify(query)).digest('hex').slice(0, 24);
      const decoded = cursor ? Buffer.from(cursor, 'base64url').toString('utf8') : undefined;
      if (cursor && !decoded?.startsWith(`${scope}:`)) throw new Error('Usage cursor belongs to another query');
      let after = decoded?.slice(scope.length + 1);
      const visibility = new Map<string, Promise<boolean>>();
      const visible = (threadId: string) => {
        const cached = visibility.get(threadId);
        if (cached) return cached;
        const pending = (async () => {
          const thread = await deps.threadStore.get(threadId);
          if (!thread || thread.deletedAt != null) return false;
          const access = await resolveThreadAccess({
            thread,
            threadStore: deps.threadStore,
            userId: query.userId,
            request: { resource: 'invocations', action: 'read' },
          });
          return access.status === 200;
        })();
        visibility.set(threadId, pending);
        return pending;
      };
      if (query.threadId !== undefined && !(await visible(query.threadId))) return { items: [] };
      await deps.index.backfill();
      const batchSize = Math.min(Math.max(limit + 1, 32), 200);
      const authorized: Array<{ member: string; row: PluginInvocationUsageRow }> = [];
      // Only visible row positions may appear in cursors returned to the plugin.
      for (;;) {
        await request.assertCurrent();
        const candidates = await deps.index.read(query, after, batchSize);
        const batch = await Promise.all(
          candidates
            .flatMap((candidate) => projectCandidate(candidate, query))
            .map(async (candidate) => ((await visible(candidate.row.threadId)) ? candidate : undefined)),
        );
        authorized.push(...batch.filter((candidate) => candidate !== undefined));
        if (authorized.length > limit || candidates.length < batchSize) break;
        after = candidates.at(-1)?.member;
      }
      const page = authorized.slice(0, limit);
      const next = authorized.length > limit ? page.at(-1)?.member : undefined;
      await deps.assertCurrent();
      await request.assertCurrent();
      return {
        items: page.map(({ row }) => row),
        ...(next ? { nextCursor: Buffer.from(`${scope}:${next}`).toString('base64url') } : {}),
      };
    },
  };
}
