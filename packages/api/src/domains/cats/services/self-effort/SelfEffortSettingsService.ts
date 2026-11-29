import type { SelfEffortMemberStatus } from '@cat-cafe/shared';
import type { SelfEffortSettingsStorePort } from './SelfEffortSettingsStore.js';

/**
 * F262 Phase C switch. Trial default: ON for members on the trial model list, OFF (and hidden) elsewhere.
 * An explicit owner choice always wins; disabling is always allowed, enabling an unsupported member is not.
 */
export class SelfEffortSettingsService {
  constructor(
    private readonly deps: {
      store: SelfEffortSettingsStorePort;
      isSupported: (catId: string) => boolean;
    },
  ) {}

  async get(userId: string, catId: string): Promise<SelfEffortMemberStatus> {
    const preference = await this.deps.store.get(userId, catId);
    return { catId, supported: this.deps.isSupported(catId), enabled: preference ?? true };
  }

  async set(userId: string, catId: string, enabled: boolean): Promise<SelfEffortMemberStatus> {
    if (enabled && !this.deps.isSupported(catId)) throw new Error('self_effort_unsupported_member');
    await this.deps.store.set(userId, catId, enabled);
    return this.get(userId, catId);
  }

  /** True only when the member is on the trial list AND the owner has not switched it off. */
  async isEnabled(userId: string, catId: string): Promise<boolean> {
    if (!this.deps.isSupported(catId)) return false;
    return (await this.deps.store.get(userId, catId)) ?? true;
  }
}
