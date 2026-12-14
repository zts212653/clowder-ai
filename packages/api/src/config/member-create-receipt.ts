import { type CatVariant, catRegistry } from '@cat-cafe/shared';
import { planOwnedRoleCreation } from '../domains/cats/roles/member-create-receipt.js';
import { createRuntimeCat, type RuntimeCatInput, readRuntimeCatCatalog } from './runtime-cat-catalog.js';

export { MemberCreateConflict, memberCreationReceipt } from '../domains/cats/roles/member-create-receipt.js';

type Receipt = NonNullable<CatVariant['creationReceipt']>;

/** Must run inside the catalog mutation/file lock. Member + receipt share one atomic rename. */
export async function createOwnedRuntimeCat(
  projectRoot: string,
  input: RuntimeCatInput,
  receipt?: Receipt,
  validateNew?: () => void | Promise<void>,
): Promise<{ id: string; replayed: boolean }> {
  const catalog = readRuntimeCatCatalog(projectRoot);
  const result = planOwnedRoleCreation(catalog, Object.values(catRegistry.getAllConfigs()), input, receipt);
  if (!result.replayed) {
    await validateNew?.();
    createRuntimeCat(projectRoot, result.input);
  }
  return { id: result.id, replayed: result.replayed };
}
