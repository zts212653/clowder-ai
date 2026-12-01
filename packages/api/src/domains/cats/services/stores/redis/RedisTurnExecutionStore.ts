import { watcherUsageSchema } from '@cat-cafe/shared';
import type { RedisClient } from '@cat-cafe/shared/utils';
import type { SettledTurnQuery, TurnResponseSettlement } from '../ports/TurnExecutionSettlement.js';
import {
  assertCoveredMessageIds,
  assertCreatableOutputFence,
  assertCreateTurnExecutionInput,
  assertTurnExecutionTerminalInput,
  type BindCoveredMessageIdsResult,
  type CreateTurnExecutionInput,
  type CreateTurnExecutionResult,
  cloneTurnExecutionRecord,
  createdOutputFence,
  HOST_SLEEP_TERMINAL_REASON,
  type InterruptRunningTurnExecutionsInput,
  type ITurnExecutionStore,
  type MemberLastEndingsQuery,
  type MemberTurnStartedAfterQuery,
  matchesTurnExecutionSource,
  RESTART_SHUTDOWN_TERMINAL_REASON,
  serializeTurnExecutionIdentity,
  type TransitionTurnExecutionResult,
  type TurnExecutionRecord,
  type TurnExecutionSourceQuery,
  type TurnExecutionTerminalInput,
  type TurnOutputFenceVerdict,
} from '../ports/TurnExecutionStore.js';
import { prefixedScanPattern, TurnExecutionKeys } from '../redis-keys/turn-execution-keys.js';
import { RedisTurnExecutionCacheFacts } from './RedisTurnExecutionCacheFacts.js';
import { RedisTurnExecutionSettlement } from './RedisTurnExecutionSettlement.js';
import { readAuthoritativeHash } from './redis-pipeline-reply.js';
import { hydrateTurnExecution, type RedisTurnExecutionHash, sortTurnExecutions } from './turn-execution-redis-codec.js';
import {
  ADVANCE_TURN_PROVIDER_LUA,
  BIND_TURN_EXECUTION_COVERAGE_LUA,
  CREATE_TURN_EXECUTION_LUA,
  SETTLE_TURN_OUTPUT_FENCE_LUA,
  TERMINALIZE_TURN_EXECUTION_LUA,
} from './turn-execution-redis-scripts.js';
import { isUnrelatedRetiredTurnExecution } from './turn-execution-retired-record.js';

export class RedisTurnExecutionStore implements ITurnExecutionStore {
  async recordWatcherModelAttempt(
    invocationId: string,
    turnId: string,
    startedAt: number,
    usage?: import('@cat-cafe/shared').WatcherUsage,
  ): Promise<boolean> {
    if (!turnId || !Number.isSafeInteger(startedAt)) return false;
    if (usage) usage = watcherUsageSchema.parse(usage);
    return (
      Number(
        await this.redis.eval(
          `
      if redis.call('HGET', KEYS[1], 'executionKind') ~= 'watcher' then return 0 end
      local attempts = cjson.decode(redis.call('HGET', KEYS[1], 'watcherModelAttempts') or '{}')
      local previous = attempts[ARGV[1]]
      local usage = ARGV[3] ~= '' and cjson.decode(ARGV[3]) or nil
      if previous and previous.usage then return 1 end
      attempts[ARGV[1]] = {startedAt=previous and previous.startedAt or tonumber(ARGV[2]), usage=usage}
      redis.call('HSET', KEYS[1], 'watcherModelAttempts', cjson.encode(attempts))
      return 1
    `,
          1,
          TurnExecutionKeys.record(invocationId),
          turnId,
          String(startedAt),
          usage ? JSON.stringify(usage) : '',
        ),
      ) === 1
    );
  }
  async settledHead(userId: string, threadId?: string): Promise<number> {
    const head = await this.redis.zrevrange(
      threadId ? TurnExecutionKeys.settledThread(userId, threadId) : TurnExecutionKeys.settledUser(userId),
      0,
      0,
      'WITHSCORES',
    );
    return head.length > 0 ? Number(head[1]) : 0;
  }
  async recordWatcherUsage(invocationId: string, usage: import('@cat-cafe/shared').WatcherUsage): Promise<boolean> {
    usage = watcherUsageSchema.parse(usage);
    return (
      Number(
        await this.redis.eval(
          `
    if redis.call('HGET', KEYS[1], 'executionKind') ~= 'watcher' then return 0 end
    local old = redis.call('HGET', KEYS[1], 'watcherUsage')
    if old then if old == ARGV[1] then return 1 else return 0 end end
    redis.call('HSET', KEYS[1], 'watcherUsage', ARGV[1])
    return 1
   `,
          1,
          TurnExecutionKeys.record(invocationId),
          JSON.stringify(usage),
        ),
      ) === 1
    );
  }

  readonly cacheFacts: RedisTurnExecutionCacheFacts;
  constructor(private readonly redis: RedisClient) {
    this.cacheFacts = new RedisTurnExecutionCacheFacts(redis, (id) => this.get(id));
  }

  async createRunning(input: CreateTurnExecutionInput): Promise<CreateTurnExecutionResult> {
    assertCreateTurnExecutionInput(input);
    assertCreatableOutputFence(input);
    const result = Number(
      await this.redis.eval(
        CREATE_TURN_EXECUTION_LUA,
        4,
        TurnExecutionKeys.record(input.invocationId),
        TurnExecutionKeys.parent(input.parentInvocationId),
        TurnExecutionKeys.running,
        TurnExecutionKeys.memberStarted(input.userId, input.threadId, input.catId as string),
        serializeTurnExecutionIdentity(input),
        input.invocationId,
        input.parentInvocationId,
        input.threadId,
        input.userId,
        input.catId as string,
        input.executionKind,
        String(input.startedAt),
        JSON.stringify(input.causal ?? {}),
        createdOutputFence(input),
        input.queueCompletionPolicy ?? '',
        input.providerLifecycleTracked ? '1' : '',
      ),
    );
    if (result === -1) {
      throw new Error(`corrupt turn execution record already exists: ${input.invocationId}`);
    }
    const record = await this.get(input.invocationId);
    if (!record) throw new Error(`turn execution create lost record ${input.invocationId}`);
    return { outcome: result === 1 ? 'created' : result === 2 ? 'replayed' : 'conflict', record };
  }

  async bindCoveredMessageIds(
    invocationId: string,
    messageIds: readonly string[],
  ): Promise<BindCoveredMessageIdsResult> {
    assertCoveredMessageIds(messageIds);
    const before = await this.get(invocationId);
    if (!before) return { outcome: 'not_found', record: null };
    const existing = before.causal?.coveredMessageIds;
    if (existing) {
      const expected = [...messageIds].sort();
      const same =
        existing.length === expected.length && [...existing].sort().every((id, index) => id === expected[index]);
      return { outcome: same ? 'replayed' : 'conflict', record: before };
    }
    const requested = [...messageIds];
    const next = {
      ...before,
      causal: { ...(before.causal ?? {}), coveredMessageIds: requested },
    };
    const result = Number(
      await this.redis.eval(
        BIND_TURN_EXECUTION_COVERAGE_LUA,
        1,
        TurnExecutionKeys.record(invocationId),
        JSON.stringify(requested),
        serializeTurnExecutionIdentity(next),
      ),
    );
    const record = await this.get(invocationId);
    if (result === -1 || !record) return { outcome: 'not_found', record: null };
    if (result === 1) return { outcome: 'bound', record };
    if (result === 2) return { outcome: 'replayed', record };
    const current = record.causal?.coveredMessageIds;
    const same =
      current?.length === requested.length && [...current].sort().every((id, index) => id === requested[index]);
    return { outcome: same ? 'replayed' : 'conflict', record };
  }

  async get(invocationId: string): Promise<TurnExecutionRecord | null> {
    const data = (await this.redis.hgetall(TurnExecutionKeys.record(invocationId))) as RedisTurnExecutionHash;
    if (Object.keys(data).length === 0) return null;
    const record = hydrateTurnExecution(data);
    if (!record) throw new Error(`corrupt turn execution record: ${invocationId}`);
    return cloneTurnExecutionRecord(record);
  }

  async listBySource(query: TurnExecutionSourceQuery): Promise<TurnExecutionRecord[]> {
    // Recovery reads existing persistent records; no delivery ledger or private IDs in public History.
    const prefix = this.redis.options.keyPrefix ?? '';
    const pattern = prefixedScanPattern(prefix, TurnExecutionKeys.record('*'));
    const records = new Map<string, TurnExecutionRecord>();
    let cursor = '0';
    do {
      const [next, keys] = await this.redis.scan(cursor, 'MATCH', pattern, 'COUNT', 200);
      cursor = next;
      if (!keys.length) continue;
      const pipeline = this.redis.pipeline();
      for (const key of keys) pipeline.hgetall(prefix ? key.slice(prefix.length) : key);
      const results = await pipeline.exec();
      for (let i = 0; i < keys.length; i += 1) {
        const hash = readAuthoritativeHash(results?.[i], `turn execution ${keys[i]}`);
        if (hash === null) continue;
        if (isUnrelatedRetiredTurnExecution(hash as RedisTurnExecutionHash, query)) continue;
        const record = hydrateTurnExecution(hash as RedisTurnExecutionHash);
        if (!record) throw new Error(`turn execution ${keys[i]}: non-empty hash failed to hydrate`);
        if (matchesTurnExecutionSource(record, query))
          records.set(record.invocationId, cloneTurnExecutionRecord(record));
      }
    } while (cursor !== '0');
    return sortTurnExecutions([...records.values()]);
  }

  async listByParent(parentInvocationId: string): Promise<TurnExecutionRecord[]> {
    const childIds = await this.redis.smembers(TurnExecutionKeys.parent(parentInvocationId));
    if (childIds.length === 0) return [];
    const pipeline = this.redis.pipeline();
    for (const invocationId of childIds) pipeline.hgetall(TurnExecutionKeys.record(invocationId));
    const results = await pipeline.exec();
    const records: TurnExecutionRecord[] = [];
    for (let index = 0; index < childIds.length; index += 1) {
      const [error, data] = results?.[index] ?? [];
      const invocationId = childIds[index];
      if (error) throw error;
      const hash = data as RedisTurnExecutionHash | undefined;
      if (!hash || Object.keys(hash).length === 0) {
        throw new Error(`turn execution parent index references missing record: ${invocationId}`);
      }
      const record = hydrateTurnExecution(hash);
      if (!record || record.parentInvocationId !== parentInvocationId) {
        throw new Error(`corrupt turn execution record: ${invocationId}`);
      }
      records.push(record);
    }
    return sortTurnExecutions(records).map(cloneTurnExecutionRecord);
  }

  async markProviderStarted(invocationId: string, at: number): Promise<boolean> {
    if (!Number.isFinite(at)) return false;
    const record = await this.get(invocationId);
    if (!record) return false;
    const entryKeys = this.cacheFacts.entryKeys(record);
    return (
      Number(
        await this.redis.eval(
          ADVANCE_TURN_PROVIDER_LUA,
          1 + entryKeys.length,
          TurnExecutionKeys.record(invocationId),
          ...entryKeys,
          'providerStartedAt',
          String(at),
          invocationId,
        ),
      ) === 1
    );
  }

  async recordUserStopRequested(invocationId: string, at: number): Promise<boolean> {
    if (!Number.isFinite(at)) return false;
    return (
      Number(
        await this.redis.eval(
          `
          local started = redis.call('HGET', KEYS[1], 'startedAt')
          if not started or tonumber(ARGV[1]) < tonumber(started) then return 0 end
          if redis.call('HGET', KEYS[1], 'status') ~= 'running' then return 0 end
          redis.call('HSETNX', KEYS[1], 'userStopRequestedAt', ARGV[1])
          return 1
        `,
          1,
          TurnExecutionKeys.record(invocationId),
          String(at),
        ),
      ) === 1
    );
  }

  async recordProviderTeardown(invocationId: string, at: number): Promise<void> {
    if (
      !Number.isFinite(at) ||
      Number(
        await this.redis.eval(
          ADVANCE_TURN_PROVIDER_LUA,
          1,
          TurnExecutionKeys.record(invocationId),
          'providerTeardownAt',
          String(at),
        ),
      ) !== 1
    )
      throw new Error('invalid exact provider teardown');
    await new RedisTurnExecutionSettlement(this.redis, (id) => this.get(id)).publishPending(invocationId);
  }

  async transitionTerminal(
    invocationId: string,
    input: TurnExecutionTerminalInput,
  ): Promise<TransitionTurnExecutionResult> {
    const before = await this.get(invocationId);
    if (!before) return { outcome: 'not_found', record: null };
    assertTurnExecutionTerminalInput(before, input);
    const result = Number(
      await this.redis.eval(
        TERMINALIZE_TURN_EXECUTION_LUA,
        5,
        TurnExecutionKeys.record(invocationId),
        TurnExecutionKeys.running,
        TurnExecutionKeys.responsePending,
        TurnExecutionKeys.continuationOwed,
        TurnExecutionKeys.memberLastEnded(before.userId, before.threadId),
        input.status,
        String(input.endedAt),
        input.terminalReason ?? '',
        invocationId,
        input.providerTeardownAt === undefined ? '' : String(input.providerTeardownAt),
        HOST_SLEEP_TERMINAL_REASON,
        RESTART_SHUTDOWN_TERMINAL_REASON,
        before.catId as string,
      ),
    );
    if (result === -2) throw new Error('provider_teardown_unconfirmed');
    await new RedisTurnExecutionSettlement(this.redis, (id) => this.get(id)).publishPending(invocationId);
    const record = await this.get(invocationId);
    if (result === -1 || !record) return { outcome: 'not_found', record: null };
    return { outcome: result === 1 ? 'transitioned' : 'already_terminal', record };
  }

  /**
   * F297 (PR #3748 R3 P1-2): user-scoped running children，read-only 投影。
   *
   * 复用既有的全局 `TurnExecutionKeys.running` 集合 + 一次 pipeline。
   *
   * 这里不需要 per-user 索引，理由是**本模块自己成立的**，不再挂靠 `listRunningThreadIds`
   * 的取舍——后者已被 cloud R7 P2 推翻并改成 per-user 索引。此处成立是因为：该全局 set 可
   * 直接寻址（SMEMBERS，不是 `SCAN MATCH`），成本随**在跑的 child 数**增长，而不随整个
   * keyspace；running child 天然是小集合。
   * 刻意**不做 srem 清理**：本方法是观测路径，stale 成员由 `interruptRunningBefore` 的
   * 清扫路径负责；观测路径写终态正是 F297 一直在防的那类越权。
   */
  async listRunningByUser(userId: string): Promise<TurnExecutionRecord[]> {
    const childIds = await this.redis.smembers(TurnExecutionKeys.running);
    if (childIds.length === 0) return [];
    const pipeline = this.redis.pipeline();
    for (const invocationId of childIds) pipeline.hgetall(TurnExecutionKeys.record(invocationId));
    const results = await pipeline.exec();
    const records: TurnExecutionRecord[] = [];
    for (let index = 0; index < childIds.length; index += 1) {
      const invocationId = childIds[index];
      // 判据收口到 readAuthoritativeHash（R10 P1-1）：null / 非 plain object / 短 reply
      // 以前都被 `!hash` 或 `typeof === 'object'` 静默降成空。
      const hash = readAuthoritativeHash(results?.[index], `turn execution ${invocationId}`);
      // 权威空：记录已不存在 ⇒ running set 里的 stale 成员，跳过即可。
      if (hash === null) continue;
      const record = hydrateTurnExecution(hash as RedisTurnExecutionHash);
      // 非空却 hydrate 不出来 = 损坏，属未知，**不得**降成"没在跑"。
      if (!record) throw new Error(`turn execution ${invocationId}: non-empty hash failed to hydrate`);
      // 合法 terminal / 非本人 scope 才是可证明的非 live。
      if (record.status !== 'running' || record.userId !== userId) continue;
      records.push(cloneTurnExecutionRecord(record));
    }
    return sortTurnExecutions(records);
  }

  async listResponsePending(): Promise<TurnExecutionRecord[]> {
    const childIds = await this.redis.smembers(TurnExecutionKeys.responsePending);
    if (childIds.length === 0) return [];
    const pipeline = this.redis.pipeline();
    for (const invocationId of childIds) pipeline.hgetall(TurnExecutionKeys.record(invocationId));
    const results = await pipeline.exec();
    const records: TurnExecutionRecord[] = [];
    for (let index = 0; index < childIds.length; index += 1) {
      const invocationId = childIds[index];
      const hash = readAuthoritativeHash(results?.[index], `turn execution ${invocationId}`);
      // No record means no turn whose response could still settle.
      if (hash === null) continue;
      const record = hydrateTurnExecution(hash as RedisTurnExecutionHash);
      if (!record) throw new Error(`turn execution ${invocationId}: non-empty hash failed to hydrate`);
      records.push(cloneTurnExecutionRecord(record));
    }
    return sortTurnExecutions(records);
  }

  async clearResponsePending(invocationId: string): Promise<void> {
    await this.redis.eval(
      `
      if redis.call('EXISTS', KEYS[1]) == 0 or redis.call('HEXISTS', KEYS[1], 'responseSettlement') == 1 then
        redis.call('SREM', KEYS[2], ARGV[1])
      end
      return 1
    `,
      2,
      TurnExecutionKeys.record(invocationId),
      TurnExecutionKeys.responsePending,
      invocationId,
    );
  }

  markResponseSettled(invocationId: string, settlement: TurnResponseSettlement) {
    return new RedisTurnExecutionSettlement(this.redis, (id) => this.get(id)).mark(invocationId, settlement);
  }

  async hasMemberTurnStartedAfter(query: MemberTurnStartedAfterQuery): Promise<boolean> {
    const later = await this.redis.zrangebyscore(
      TurnExecutionKeys.memberStarted(query.userId, query.threadId, query.catId),
      `(${query.startedAfter}`,
      '+inf',
      'LIMIT',
      0,
      1,
    );
    return later.length > 0;
  }

  async listOwedContinuations(): Promise<TurnExecutionRecord[]> {
    const ids = await this.redis.smembers(TurnExecutionKeys.continuationOwed);
    const records = await Promise.all(ids.map((id) => this.get(id)));
    return records.filter((record): record is TurnExecutionRecord => record !== null);
  }

  async settleOwedContinuations(invocationIds: readonly string[]): Promise<void> {
    if (invocationIds.length > 0) await this.redis.srem(TurnExecutionKeys.continuationOwed, ...invocationIds);
  }

  async listMemberLastEndings(query: MemberLastEndingsQuery): Promise<TurnExecutionRecord[]> {
    const pointers = await this.redis.hgetall(TurnExecutionKeys.memberLastEnded(query.userId, query.threadId));
    const ids = Object.values(pointers).map((pointer) => pointer.slice(pointer.indexOf(':') + 1));
    const records = await Promise.all(ids.map((id) => this.get(id)));
    return records.filter(
      (record): record is TurnExecutionRecord =>
        record !== null && record.userId === query.userId && record.threadId === query.threadId,
    );
  }

  listSettled(query: SettledTurnQuery) {
    return new RedisTurnExecutionSettlement(this.redis, (id) => this.get(id)).list(query);
  }

  async settleOutputFence(invocationId: string, verdict: TurnOutputFenceVerdict): Promise<TurnExecutionRecord | null> {
    if (verdict !== 'allowed' && verdict !== 'rejected') throw new Error(`invalid output fence verdict: ${verdict}`);
    const result = Number(
      await this.redis.eval(SETTLE_TURN_OUTPUT_FENCE_LUA, 1, TurnExecutionKeys.record(invocationId), verdict),
    );
    if (result === -1) throw new Error(`turn execution ${invocationId}: corrupt output fence`);
    if (result === 0) return null;
    const record = await this.get(invocationId);
    if (!record) throw new Error(`turn execution ${invocationId}: non-empty hash failed to hydrate`);
    return record;
  }

  async interruptRunningBefore(
    cutoffStartedAt: number,
    input: InterruptRunningTurnExecutionsInput,
  ): Promise<TurnExecutionRecord[]> {
    if (!Number.isFinite(cutoffStartedAt) || cutoffStartedAt < 0) {
      throw new Error('cutoffStartedAt must be a finite non-negative number');
    }
    const childIds = await this.redis.smembers(TurnExecutionKeys.running);
    const interrupted: TurnExecutionRecord[] = [];
    const excluded = new Set(input.excludedInvocationIds ?? []);
    for (const invocationId of childIds) {
      const record = await this.get(invocationId);
      if (!record || record.status !== 'running') {
        await this.redis.srem(TurnExecutionKeys.running, invocationId);
        continue;
      }
      if (
        record.startedAt >= cutoffStartedAt ||
        input.excludedExecutionKinds?.includes(record.executionKind) ||
        excluded.has(invocationId)
      )
        continue;
      const result = await this.transitionTerminal(invocationId, {
        status: 'interrupted',
        endedAt: input.endedAt,
        terminalReason: input.terminalReason,
      });
      if (result.outcome === 'transitioned' && result.record) interrupted.push(result.record);
    }
    return sortTurnExecutions(interrupted).map(cloneTurnExecutionRecord);
  }
}
