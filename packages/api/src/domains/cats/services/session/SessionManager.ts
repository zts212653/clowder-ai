/**
 * Session Manager
 * 管理 user+cat+thread session ID 的存取。
 *
 * 注意：Session 按 threadId 隔离（茶话会夺魂 bug fix #38）
 * - 同一用户与同一猫在不同 thread 有独立的 session
 * - 避免跨 thread 上下文污染
 *
 * Redis SessionStore 可用时走 Redis，否则降级到内存 Map (LRU)。
 */

import type { CatId, SessionResumeBinding } from '@cat-cafe/shared';
import { parseSessionResumeBinding, type SessionStore, serializeSessionResumeBinding } from '@cat-cafe/shared/utils';

export type SessionWorkspaceProvenance = Pick<SessionResumeBinding, 'workingDirectory' | 'workspaceFingerprint'>;

/** Maximum number of sessions to keep in memory (fallback mode only) */
const MAX_SESSIONS = 1000;

export class SessionManager {
  private readonly sessionStore: SessionStore | null;
  /** In-memory fallback when no Redis SessionStore is provided */
  private readonly sessions: Map<string, string> = new Map();

  constructor(sessionStore?: SessionStore) {
    this.sessionStore = sessionStore ?? null;
  }

  private buildResumeBinding(sessionId: string, workspaceBinding?: SessionWorkspaceProvenance): SessionResumeBinding {
    return {
      sessionId,
      ...(workspaceBinding?.workingDirectory ? { workingDirectory: workspaceBinding.workingDirectory } : {}),
      ...(workspaceBinding?.workspaceFingerprint
        ? { workspaceFingerprint: workspaceBinding.workspaceFingerprint }
        : {}),
    };
  }

  private async storeInSessionStore(
    userId: string,
    catId: CatId,
    threadId: string,
    binding: SessionResumeBinding,
    purpose?: 'watcher',
  ): Promise<void> {
    if (!this.sessionStore) return;
    const hasWorkspace = Boolean(binding.workingDirectory || binding.workspaceFingerprint);
    if (hasWorkspace && typeof this.sessionStore.setSessionBinding === 'function') {
      if (purpose) await this.sessionStore.setSessionBinding(userId, catId, threadId, binding, 0, purpose);
      else await this.sessionStore.setSessionBinding(userId, catId, threadId, binding);
      return;
    }
    if (purpose) await this.sessionStore.setSessionId(userId, catId, threadId, binding.sessionId, 0, purpose);
    else await this.sessionStore.setSessionId(userId, catId, threadId, binding.sessionId);
  }

  /**
   * Store session ID (and optional workspace provenance) for user + cat + thread combination.
   * Uses Redis SessionStore when available, falls back to in-memory Map.
   */
  async store(
    userId: string,
    catId: CatId,
    threadId: string,
    sessionId: string,
    purpose?: 'watcher',
    workspaceBinding?: SessionWorkspaceProvenance,
  ): Promise<void> {
    const binding = this.buildResumeBinding(sessionId, workspaceBinding);
    if (this.sessionStore) {
      await this.storeInSessionStore(userId, catId, threadId, binding, purpose);
      return;
    }

    const key = this.key(userId, catId, threadId, purpose);
    this.sessions.delete(key);
    while (this.sessions.size >= MAX_SESSIONS) {
      const oldestKey = this.sessions.keys().next().value;
      if (oldestKey !== undefined) this.sessions.delete(oldestKey);
    }
    this.sessions.set(key, serializeSessionResumeBinding(binding));
  }

  /**
   * Get stored session resume binding (session ID + optional workspace provenance).
   * Uses Redis SessionStore when available, falls back to in-memory Map.
   */
  async getBinding(
    userId: string,
    catId: CatId,
    threadId: string,
    purpose?: 'watcher',
  ): Promise<SessionResumeBinding | undefined> {
    if (this.sessionStore) {
      if (typeof this.sessionStore.getSessionBinding === 'function') {
        const result = purpose
          ? await this.sessionStore.getSessionBinding(userId, catId, threadId, purpose)
          : await this.sessionStore.getSessionBinding(userId, catId, threadId);
        return result ?? undefined;
      }
      const fallbackId = purpose
        ? await this.sessionStore.getSessionId(userId, catId, threadId, purpose)
        : await this.sessionStore.getSessionId(userId, catId, threadId);
      return parseSessionResumeBinding(fallbackId) ?? undefined;
    }

    const raw = this.sessions.get(this.key(userId, catId, threadId, purpose));
    return parseSessionResumeBinding(raw) ?? undefined;
  }

  /**
   * Get stored session ID for user + cat + thread combination.
   * Uses Redis SessionStore when available, falls back to in-memory Map.
   */
  async get(userId: string, catId: CatId, threadId: string, purpose?: 'watcher'): Promise<string | undefined> {
    const binding = await this.getBinding(userId, catId, threadId, purpose);
    return binding?.sessionId;
  }

  /**
   * Delete stored session for user + cat + thread combination.
   * Used by self-healing flows when persisted CLI session becomes invalid.
   */
  async delete(userId: string, catId: CatId, threadId: string, purpose?: 'watcher'): Promise<void> {
    if (this.sessionStore) {
      if (purpose) await this.sessionStore.deleteSession(userId, catId, threadId, purpose);
      else await this.sessionStore.deleteSession(userId, catId, threadId);
      return;
    }
    this.sessions.delete(this.key(userId, catId, threadId, purpose));
  }

  private key(userId: string, catId: CatId, threadId: string, purpose?: 'watcher'): string {
    return `${userId}:${catId}:${threadId}${purpose ? ':role:watcher' : ''}`;
  }
}
