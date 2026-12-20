/**
 * ConciergeThreadService (F229 PR-A1)
 *
 * 懒创建/获取 per-user 专属前台猫对话载体（concierge thread）。
 *
 * 设计决策（架构归一，Design Gate §3 选项 a）：
 * - 对话载体 = 普通 thread（消息/invocation/记忆全复用现有设施）
 * - 创建者为 userId（P1 fix：每个用户的 concierge thread 在自己的 Redis user index 下，
 *   无跨用户泄漏风险）
 * - thread.threadKind = 'concierge' — route 层只把 key owner 的 canonical 载体放进
 *   默认列表和搜索；includeConcierge=true 可额外读到该 owner 的同类旧载体
 * - 懒创建：第一次 getOrCreate 时建立，后续调用幂等返回相同 threadId
 *
 * 存储方式：
 * - 生产环境：Redis（ConciergeKeys.threadId(userId)）
 * - 测试/无 Redis：内部 Map（单实例内幂等，跨实例不持久）
 */

import type { CatId } from '@cat-cafe/shared';
import type { RedisClient } from '@cat-cafe/shared/utils';
import {
  awaitStoreRead,
  type StoreReadOptions,
  throwIfStoreReadAborted,
} from '../cats/services/stores/ports/StoreReadOptions.js';
import type { IThreadStore, Thread } from '../cats/services/stores/ports/ThreadStore.js';
import type { ReadCompanionSettings } from './companion-settings.js';
import { ConciergeKeys } from './concierge-keys.js';

export const CONCIERGE_THREAD_TITLE = '猫猫球 · 伴随对话';

function isGeneratedTitle(userId: string, title: string | null): boolean {
  return !title?.trim() || title === `前台猫·${userId}`;
}

// ---------------------------------------------------------------------------
// Service
// ---------------------------------------------------------------------------

export interface ConciergeThreadServiceDeps {
  threadStore: IThreadStore;
  /** Production: Redis client for per-user threadId persistence */
  redis?: RedisClient;
  /**
   * F229 P1 routing fix: read 猫猫球's settings to sync thread.preferredCats = [dutyCatProfileId].
   * When provided, getOrCreate() calls updatePreferredCats so routing targets the duty cat
   * on threads with no @mentions (standard AgentRouter preferredCats fallback path).
   */
  companionSettings?: ReadCompanionSettings;
}

export class ConciergeThreadService {
  private readonly threadStore: IThreadStore;
  private readonly redis?: RedisClient;
  /** Fallback in-memory index when Redis is absent (testing / standalone) */
  private readonly memIndex = new Map<string, string>();
  /** In-flight deduplication: concurrent getOrCreate for same userId share one Promise */
  private readonly inFlight = new Map<string, Promise<string>>();
  private readonly companionSettings?: ReadCompanionSettings;

  constructor(deps: ConciergeThreadServiceDeps) {
    this.threadStore = deps.threadStore;
    this.redis = deps.redis;
    this.companionSettings = deps.companionSettings;
  }

  /**
   * 获取或懒创建 per-user concierge thread。
   * 幂等：同 userId 多次调用（含并发）返回相同 threadId。
   */
  async getOrCreate(userId: string): Promise<string> {
    const existing = this.inFlight.get(userId);
    if (existing) return existing;

    const promise = this._doGetOrCreate(userId).finally(() => {
      this.inFlight.delete(userId);
    });
    this.inFlight.set(userId, promise);
    return promise;
  }

  /** Read-only check for a call that must still belong to this owner's canonical thread. */
  async isCurrent(userId: string, threadId: string): Promise<boolean> {
    if ((await this.getStoredThreadId(userId)) !== threadId) return false;
    const thread = await this.threadStore.get(threadId);
    // The per-user index is the authority. Legacy carriers may predate userId in createdBy.
    return !!thread && !thread.deletedAt && thread.threadKind === 'concierge';
  }

  private async _doGetOrCreate(userId: string): Promise<string> {
    // 1. Check stored threadId
    const stored = await this.getStoredThreadId(userId);
    let threadId: string;

    if (stored) {
      const thread = await this.threadStore.get(stored);
      if (thread && !thread.deletedAt) {
        // R19 P2 self-heal: if the canonical thread lacks threadKind='concierge' (can happen
        // when a crash occurs after storeThreadId() wins SET NX but before updateThreadKind()
        // completes), repair the marker now so concierge prompt injection and route-layer
        // filtering (AgentRouter bypass, sidebar hide) activate correctly on this call.
        if (thread.threadKind !== 'concierge') {
          await this.threadStore.updateThreadKind(stored, 'concierge');
        }
        threadId = stored;
      } else {
        // Thread was hard-deleted or soft-deleted (deletedAt set) — re-create fresh.
        // CAS-DEL the stale key first. If another instance already wrote a fresh
        // canonical threadId (CAS no-op → false), read it back instead of creating
        // a new concierge thread — avoids user-indexed orphan threads appearing in
        // GET /api/threads?includeConcierge=true.
        const staleKeyRemoved = await this.deleteStaleKey(userId, stored);
        if (staleKeyRemoved) {
          threadId = await this.createThread(userId);
        } else {
          // CAS no-op: another instance is recovering this key. Two sub-cases:
          //   A) Winner already finished SET NX → getStoredThreadId returns canonical id.
          //   B) Winner deleted stale key but SET NX still in-flight → null.
          // Poll until the canonical id appears (handles slow winners: Redis hiccup,
          // event-loop pause, cold store). Fall back to createThread only if null
          // persists past the 500ms timeout window (winner crash — extremely unlikely).
          let canonical = await this.getStoredThreadId(userId);
          const deadline = Date.now() + 500;
          while (!canonical && Date.now() < deadline) {
            await new Promise<void>((r) => setTimeout(r, 50));
            canonical = await this.getStoredThreadId(userId);
          }
          threadId = canonical ?? (await this.createThread(userId));
        }
      }
    } else {
      threadId = await this.createThread(userId);
    }

    await this.repairGeneratedTitle(userId, threadId);

    // F229 P1 routing fix: sync preferredCats = [dutyCatProfileId] so routing targets the
    // duty cat on messages without @mention (standard AgentRouter preferredCats fallback path).
    // Called on every getOrCreate so config changes stay in sync.
    if (this.companionSettings) {
      const { dutyCatProfileId } = await this.companionSettings();
      await this.threadStore.updatePreferredCats(threadId, [dutyCatProfileId as CatId]);
    }

    return threadId;
  }

  private async createThread(userId: string): Promise<string> {
    // createdBy = userId: thread is per-user indexed; threadKind='concierge' is the
    // route-layer signal for canonical owner-scoped discovery.
    const thread = await this.threadStore.create(userId, CONCIERGE_THREAD_TITLE, undefined);
    // R18 P2 (crash-atomicity): claim the canonical key BEFORE setting threadKind.
    // If the process crashes between create() and storeThreadId(), the orphan is a
    // plain thread (no threadKind) — visible in sidebar but single-canonical-carrier
    // invariant holds (no key claimed, next getOrCreate creates a fresh canonical).
    // If it crashes after storeThreadId() but before updateThreadKind(), the thread is
    // canonical but lacks the marker — degraded UX, no duplicate carrier.
    // Contrast: old order (create → updateThreadKind → storeThreadId) could leave an
    // orphan thread with threadKind='concierge' but no key, allowing a second canonical.
    const canonicalId = await this.storeThreadId(userId, thread.id);
    if (canonicalId !== thread.id) {
      // SET NX lost the race — soft-delete our orphan so it doesn't appear in the
      // user's thread list as a ghost normal thread.
      await this.threadStore.softDelete(thread.id);
      return canonicalId;
    }
    await this.threadStore.updateThreadKind(thread.id, 'concierge');
    return thread.id;
  }

  // ---------------------------------------------------------------------------
  // Public discovery helpers
  // ---------------------------------------------------------------------------

  /**
   * Return the stored concierge threadId without creating one.
   * Used by threads route to surface the exact stored carrier to its key owner.
   * Returns null if the thread has not been created yet or was deleted. A
   * generated title or missing kind may be repaired, but no thread is created.
   */
  async findThreadId(
    userId: string,
    options: StoreReadOptions & { repairMetadata?: boolean } = {},
  ): Promise<string | null> {
    const stored = await this.getStoredThreadId(userId, options);
    if (!stored) return null;
    const thread = await this.threadStore.get(stored, options);
    // Treat soft-deleted threads as not found — caller should not surface tombstoned threads
    if (!thread || thread.deletedAt) return null;
    if (options.repairMetadata !== false) {
      throwIfStoreReadAborted(options);
      if (thread.threadKind !== 'concierge') await this.threadStore.updateThreadKind(stored, 'concierge');
      if (isGeneratedTitle(userId, thread.title)) await this.repairGeneratedTitle(userId, stored, options);
    }
    return stored;
  }

  private async repairGeneratedTitle(userId: string, threadId: string, options?: StoreReadOptions): Promise<void> {
    const current = await this.threadStore.get(threadId, options);
    // Blank and the former user-id template are generated states. Literal titles,
    // including a user-chosen "未命名对话", belong to the existing conversation.
    if (current && isGeneratedTitle(userId, current.title)) {
      throwIfStoreReadAborted(options);
      await this.threadStore.updateTitle(threadId, CONCIERGE_THREAD_TITLE);
    }
  }

  // ---------------------------------------------------------------------------
  // Phase B: propose_thread action
  // ---------------------------------------------------------------------------

  /**
   * Create a proposed thread (Phase B §2b).
   * Unlike getOrCreate (concierge-specific lazy singleton), this creates a regular
   * thread on behalf of the user, used by the propose_thread intent.
   * When preferredCats are provided, persists them on the new thread so routing and
   * sidebar/member projection know the assigned cat(s) immediately.
   */
  async createProposedThread(
    userId: string,
    title: string,
    _description?: string,
    options?: { preferredCats?: readonly CatId[] },
  ): Promise<string> {
    // threadStore.create(userId, title, projectPath?, parentThreadId?, proposalAudit?)
    // description is informational only — not stored as projectPath
    const thread = await this.threadStore.create(userId, title);
    if (options?.preferredCats && options.preferredCats.length > 0) {
      await this.threadStore.updatePreferredCats(thread.id, [...options.preferredCats]);
    }
    return thread.id;
  }

  /** Read an existing non-deleted thread owned by userId (for idempotent retry reuse). */
  async getOwnedActiveThread(userId: string, threadId: string): Promise<Thread | null> {
    const thread = await this.threadStore.get(threadId);
    if (!thread || thread.deletedAt || thread.createdBy !== userId) return null;
    return thread;
  }

  /** Sync preferredCats onto an already-created proposed thread before retry dispatch. */
  async syncProposedThreadPreferredCats(threadId: string, preferredCats: readonly CatId[]): Promise<void> {
    if (preferredCats.length > 0) {
      await this.threadStore.updatePreferredCats(threadId, [...preferredCats]);
    }
  }

  // ---------------------------------------------------------------------------
  // Private helpers
  // ---------------------------------------------------------------------------

  /**
   * Conditional compare-and-delete: remove the concierge Redis key for userId
   * ONLY if it still holds the exact `staleId` we read earlier.
   *
   * Why CAS instead of unconditional DEL:
   *   Race with two concurrent recovery paths (both see deleted thread):
   *   1. Process A: DEL key → createThread → thread-Y → SET NX → key = thread-Y
   *   2. Process B: DEL key — if fired AFTER step 1, this removes canonical thread-Y.
   *      B's SET NX then claims thread-Z; A returns an orphaned id.
   *   With CAS-DEL, B's eval sees `GET key = thread-Y ≠ staleId` → skips DEL →
   *   returns false → caller reads back thread-Y instead of calling createThread().
   *   No orphaned user-indexed concierge threads are created.
   *
   * In-memory fallback uses an equivalent synchronous compare-and-delete.
   * TTL=0 (no EX/PX) — persistent per LL-048.
   *
   * Returns true if the key was deleted (caller should createThread), false if
   * the key had already been updated (caller should read the canonical value).
   */
  private async deleteStaleKey(userId: string, staleId: string): Promise<boolean> {
    if (this.redis) {
      // Lua CAS-DEL: atomic GET + conditional DEL, returns 1 if deleted, 0 if no-op
      const casDelScript = `
        if redis.call('GET', KEYS[1]) == ARGV[1] then
          redis.call('DEL', KEYS[1])
          return 1
        else
          return 0
        end
      `;
      const result = await this.redis.eval(casDelScript, 1, ConciergeKeys.threadId(userId), staleId);
      return result === 1;
    } else {
      if (this.memIndex.get(userId) === staleId) {
        this.memIndex.delete(userId);
        return true;
      }
      return false;
    }
  }

  private async getStoredThreadId(userId: string, options?: StoreReadOptions): Promise<string | null> {
    throwIfStoreReadAborted(options);
    if (this.redis) {
      return awaitStoreRead(this.redis.get(ConciergeKeys.threadId(userId)), options);
    }
    return this.memIndex.get(userId) ?? null;
  }

  /**
   * Atomically store the concierge threadId for a user.
   *
   * Uses Redis SET NX so that concurrent API instances can't stomp each other:
   *   - If this process wins (key was absent), returns `threadId`.
   *   - If another process already wrote the key (race lost), soft-deletes our thread
   *     (best-effort) to prevent it from appearing as a duplicate in includeConcierge=true
   *     queries, then returns the winner's canonical threadId.
   *
   * TTL=0 implicit (no EX/PX) — persistent per LL-048.
   *
   * Returns the authoritative threadId (may differ from `threadId` on race loss).
   */
  private async storeThreadId(userId: string, threadId: string): Promise<string> {
    if (this.redis) {
      const claimed = await this.redis.set(ConciergeKeys.threadId(userId), threadId, 'NX');
      if (!claimed) {
        // Race lost — another API instance already created the concierge thread for this user.
        // Soft-delete our orphaned thread (best-effort) so it doesn't appear as a duplicate
        // empty concierge thread in GET /api/threads?includeConcierge=true.
        await Promise.resolve(this.threadStore.softDelete(threadId)).catch(() => {});
        return (await this.redis.get(ConciergeKeys.threadId(userId))) ?? threadId;
      }
      return threadId;
    } else {
      this.memIndex.set(userId, threadId);
      return threadId;
    }
  }
}
