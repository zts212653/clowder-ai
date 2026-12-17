import { mkdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { AutoDreamStore } from './AutoDreamStore.js';
import {
  DiaryEvidenceProjector,
  type DiaryProjectionResult,
  type DiaryReadWritePort,
} from './DiaryEvidenceProjector.js';

interface CreateAutoDreamServicesOptions {
  dataDir: string;
  privateUserId: string;
  diary?: DiaryReadWritePort;
  productDbPath?: string;
  awakenedLeaseMs?: number;
}

export interface AutoDreamServices {
  store: AutoDreamStore;
  projector: DiaryEvidenceProjector;
  startupReconciliation: DiaryProjectionResult;
  close(): void;
}

export async function reconcileDiaryBacklog(
  projector: DiaryEvidenceProjector,
  ownerUserId: string,
): Promise<DiaryProjectionResult> {
  const total: DiaryProjectionResult = { projected: 0, removed: 0, failed: 0 };
  const batchSize = 100;
  for (;;) {
    const batch = await projector.reconcile(ownerUserId, batchSize);
    total.projected += batch.projected;
    total.removed += batch.removed;
    total.failed += batch.failed;
    if (batch.failed > 0 || batch.projected + batch.removed < batchSize) return total;
  }
}

export async function createAutoDreamServices(options: CreateAutoDreamServicesOptions): Promise<AutoDreamServices> {
  const privateUserId = options.privateUserId.trim();
  if (!privateUserId) throw new Error('privateUserId is required for auto-dream persistence');
  const productDbPath = options.productDbPath ?? join(options.dataDir, 'auto-dream', 'auto-dream.sqlite');
  if (productDbPath !== ':memory:') mkdirSync(dirname(productDbPath), { recursive: true });

  const store = new AutoDreamStore(productDbPath, { awakenedLeaseMs: options.awakenedLeaseMs });
  await store.initialize();
  const projector = new DiaryEvidenceProjector(store, options.diary, privateUserId);
  const startupReconciliation = await reconcileDiaryBacklog(projector, privateUserId);
  return { store, projector, startupReconciliation, close: () => store.close() };
}
