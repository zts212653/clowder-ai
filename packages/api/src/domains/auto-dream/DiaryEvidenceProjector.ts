import type { AutoDreamStore } from './AutoDreamStore.js';
import type { DreamDiaryEntryRecord } from './store-types.js';

/** Derived diary collection. The Auto-Dream store owns the source rows and keeps serving private reads. */
export interface DiaryReadWritePort {
  /** False means the collection is unavailable and the source revision must stay pending. */
  project(ownerUserId: string, diary: DreamDiaryEntryRecord): Promise<boolean>;
}

export interface DiaryProjectionResult {
  projected: number;
  removed: number;
  failed: number;
}

export class DiaryEvidenceProjector {
  constructor(
    private readonly productStore: AutoDreamStore,
    private readonly diary: DiaryReadWritePort | undefined,
    private readonly privateOwnerUserId: string,
  ) {}

  async reconcile(ownerUserId: string, limit = 100): Promise<DiaryProjectionResult> {
    if (ownerUserId !== this.privateOwnerUserId) {
      throw new Error('diary projection owner does not match the configured private owner');
    }
    const result: DiaryProjectionResult = { projected: 0, removed: 0, failed: 0 };
    if (!this.diary) return result;

    const candidates = await this.productStore.listProjectionCandidates(ownerUserId, limit);
    for (const candidate of candidates) {
      try {
        if (!(await this.diary.project(ownerUserId, candidate.diary))) break;
        const committed = await this.productStore.markDiaryProjected(
          ownerUserId,
          candidate.diary.diaryId,
          candidate.diary.revision,
        );
        if (!committed) throw new Error('product revision changed during diary projection');
        if (candidate.diary.status === 'archived' || candidate.diary.sealedAt !== undefined) result.removed += 1;
        else result.projected += 1;
      } catch (error) {
        result.failed += 1;
        await this.productStore.markDiaryProjectionFailed(
          ownerUserId,
          candidate.diary.diaryId,
          error instanceof Error ? error.message : String(error),
        );
      }
    }
    return result;
  }
}
