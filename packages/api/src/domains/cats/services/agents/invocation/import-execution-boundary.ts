import type { CatId, SessionRecord } from '@cat-cafe/shared';
import type { AgentService } from '../../types.js';
import type { FrozenExecutionBinding } from './execution-account-binding.js';
import { InvocationServiceScope } from './invocation-service-scope.js';
import { type InvocationDeps, prepareInvocationExecutionBinding } from './invoke-single-cat.js';

type ImportBoundary = NonNullable<SessionRecord['hostExecutionBoundary']>;
export type PrepareNativeHistory = (record: SessionRecord, assertCurrent: () => Promise<void>) => Promise<void>;
export type ImportedSessionPreparation =
  | ImportBoundary
  | { boundary: ImportBoundary; prepareNativeHistory: PrepareNativeHistory };

/** Use the same selected client/account/workspace as the first resumed turn, without sending input. */
export async function captureImportedSessionBinding(
  deps: InvocationDeps,
  input: { catId: CatId; threadId: string; userId: string; service: AgentService },
): Promise<FrozenExecutionBinding & { readonly hostExecutionBoundary: ImportBoundary }> {
  const services = new InvocationServiceScope();
  try {
    const service = services.pin(input.service);
    const binding = await prepareInvocationExecutionBinding(deps, { ...input, service, ownerAuthProvenance: 'strict' });
    if (!binding.hostExecutionBoundary) throw new Error('import_execution_boundary_unavailable');
    return { ...binding, hostExecutionBoundary: binding.hostExecutionBoundary };
  } finally {
    await services.dispose();
  }
}

export async function captureImportedSessionBoundary(
  deps: InvocationDeps,
  input: { catId: CatId; threadId: string; userId: string; service: AgentService },
): Promise<NonNullable<SessionRecord['hostExecutionBoundary']>> {
  return (await captureImportedSessionBinding(deps, input)).hostExecutionBoundary;
}
