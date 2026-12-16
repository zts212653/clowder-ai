export type DshConnectionGenerationErrorCode =
  | 'dsh_setup_adapter_unbound'
  | 'dsh_setup_adapter_generation_mismatch'
  | 'dsh_setup_plugin_source_untrusted';

export interface DshConnectionGenerationDetail {
  generation?: string;
  code?: DshConnectionGenerationErrorCode;
}

export interface DshConnectionGenerationReaders {
  readConnectionGeneration?: () => Promise<string | undefined>;
  readConnectionGenerationDetail?: () => Promise<DshConnectionGenerationDetail>;
}

/**
 * Resolve the current DSH adapter generation, or the specific reason it is unavailable.
 * A legacy reader that returns undefined cannot explain why, so it reports an unbound adapter;
 * explicit detail readers preserve the reason computed from the same binding/source checks.
 */
export async function resolveDshConnectionGeneration(
  readers: DshConnectionGenerationReaders,
): Promise<DshConnectionGenerationDetail | undefined> {
  if (readers.readConnectionGenerationDetail) {
    const detail = await readers.readConnectionGenerationDetail();
    if (detail.generation) return { generation: detail.generation };
    return { code: detail.code ?? 'dsh_setup_adapter_unbound' };
  }
  if (readers.readConnectionGeneration) {
    const generation = await readers.readConnectionGeneration();
    return generation ? { generation } : { code: 'dsh_setup_adapter_unbound' };
  }
  return undefined;
}

export function hasDshConnectionGenerationReader(readers: DshConnectionGenerationReaders) {
  return Boolean(readers.readConnectionGeneration || readers.readConnectionGenerationDetail);
}
