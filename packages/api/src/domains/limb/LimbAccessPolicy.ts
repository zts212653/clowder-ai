/**
 * LimbAccessPolicy — F126 Phase B 三维权限检查
 *
 * catId × nodeId × capability → authLevel
 * 三级授权：free（直接通过）/ leased（需要租约）/ gated（需要co-creator审批）
 */

import type { LimbAccessEntry, LimbAuthLevel, LimbCapability } from '@cat-cafe/shared';
import {
  isLimbAccessEntry,
  type LimbAccessPolicyPersistence,
  limbAccessEntryKey,
} from './LimbAccessPolicyPersistence.js';

export class LimbAccessPolicy {
  private readonly policies = new Map<string, LimbAccessEntry>();
  private mutationTail: Promise<void> = Promise.resolve();

  constructor(private readonly persistence?: LimbAccessPolicyPersistence) {}

  static async restore(persistence: LimbAccessPolicyPersistence): Promise<LimbAccessPolicy> {
    const policy = new LimbAccessPolicy(persistence);
    const entries = await persistence.list();
    for (const entry of entries) {
      if (!isLimbAccessEntry(entry)) {
        throw new TypeError('Invalid limb access policy record');
      }
      const key = limbAccessEntryKey(entry.catId, entry.nodeId, entry.capability);
      if (policy.policies.has(key)) {
        throw new TypeError('Duplicate limb access policy record');
      }
      policy.policies.set(key, {
        catId: entry.catId,
        nodeId: entry.nodeId,
        capability: entry.capability,
        authLevel: entry.authLevel,
      });
    }
    return policy;
  }

  /**
   * Fault-isolated restore for Host composition: a corrupt or unreadable Limb
   * store degrades to an empty policy (fail-closed to each node's default
   * authLevel, never relaxing permissions) instead of aborting Host startup.
   */
  static async restoreIsolated(
    persistence: LimbAccessPolicyPersistence,
    onError?: (error: unknown) => void,
  ): Promise<{ policy: LimbAccessPolicy; degraded: boolean; error?: unknown }> {
    try {
      return { policy: await LimbAccessPolicy.restore(persistence), degraded: false };
    } catch (error) {
      onError?.(error);
      return { policy: new LimbAccessPolicy(persistence), degraded: true, error };
    }
  }

  private runMutation<T>(fn: () => Promise<T>): Promise<T> {
    const result = this.mutationTail.then(fn);
    this.mutationTail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  /** 设置权限条目（覆盖已有，配置 persistence 时先落盘再更新内存） */
  async setPolicy(entry: LimbAccessEntry): Promise<void> {
    return this.runMutation(async () => {
      if (!isLimbAccessEntry(entry)) {
        throw new TypeError('Invalid limb access policy record');
      }
      const normalized: LimbAccessEntry = {
        catId: entry.catId,
        nodeId: entry.nodeId,
        capability: entry.capability,
        authLevel: entry.authLevel,
      };
      if (this.persistence) {
        await this.persistence.put(normalized);
      }
      this.policies.set(limbAccessEntryKey(normalized.catId, normalized.nodeId, normalized.capability), normalized);
    });
  }

  /** 删除显式权限条目（配置 persistence 时先删除存储再更新内存） */
  async removePolicy(catId: string, nodeId: string, capability: string): Promise<boolean> {
    return this.runMutation(async () => {
      const key = limbAccessEntryKey(catId, nodeId, capability);
      const existed = this.policies.has(key);
      if (!existed) return false;
      if (this.persistence) {
        await this.persistence.remove(catId, nodeId, capability);
      }
      this.policies.delete(key);
      return true;
    });
  }

  /** 列出当前所有显式权限条目 */
  listPolicies(): LimbAccessEntry[] {
    return [...this.policies.values()].map((entry) => ({ ...entry }));
  }

  /** 检查显式策略（未配置返回 null） */
  check(catId: string, nodeId: string, capability: string): LimbAuthLevel | null {
    const entry = this.policies.get(limbAccessEntryKey(catId, nodeId, capability));
    return entry?.authLevel ?? null;
  }

  /** 获取生效的权限级别：显式策略优先，回退到能力自身的 authLevel */
  getEffectiveAuth(catId: string, nodeId: string, cap: LimbCapability): LimbAuthLevel {
    return this.check(catId, nodeId, cap.cap) ?? cap.authLevel;
  }
}
