import { resolve } from 'node:path';
import {
  assertNamedAlphaInput,
  assertNamedAlphaPrivateInput,
  NamedAlphaPathRefusal,
} from '../../../utils/named-alpha-path-policy.js';
import { resolveCanonicalTasteRoot, type TasteRepository } from '../../taste/services/TasteRepository.js';

/** An unavailable optional source is skipped before directory enumeration or file reads. */
export function admittedTasteSourcePath(root: string, sourcePath: string): string | undefined {
  const path = resolve(root, sourcePath);
  try {
    if (sourcePath.startsWith('private/')) assertNamedAlphaPrivateInput(path);
    else assertNamedAlphaInput(path);
    return path;
  } catch (error) {
    if (error instanceof NamedAlphaPathRefusal) return undefined;
    throw error;
  }
}

/** Ordinary immutable publication reads retain their existing no-main-probe fast path. */
export async function canReadPublishedTasteSource(repository: TasteRepository, sourcePath: string): Promise<boolean> {
  if (process.env.CAT_CAFE_ALPHA_COORDINATES === undefined) return true;
  return admittedTasteSourcePath(await resolveCanonicalTasteRoot(repository), sourcePath) !== undefined;
}
