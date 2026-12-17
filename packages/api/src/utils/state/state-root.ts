import { resolve } from 'node:path';
import { findMonorepoRoot } from '../monorepo-root.js';
import { redirectRuntimeProjectPath } from '../persistent-project-path.js';

/**
 * The API's own writable state root. A packaged desktop keeps it under the install
 * tree (`<userData>/project`) while the default workspace is intentionally outside
 * the runtime root; resolving state through the workspace mapping therefore fails on
 * a clean install. The desktop passes CAT_CAFE_STATE_ROOT explicitly, so route
 * registration never has to guess from the working directory.
 */
export async function resolvePersistentStateRoot(explicit?: string): Promise<string> {
  const configured =
    explicit?.trim() || process.env.CAT_CAFE_STATE_ROOT?.trim() || process.env.CAT_CAFE_CONFIG_ROOT?.trim();
  if (configured) return resolve(configured);
  const fallback = findMonorepoRoot();
  return (await redirectRuntimeProjectPath(fallback)) ?? fallback;
}

/**
 * Resolve a candidate persistent root for business state, account and configuration
 * reads.
 *
 * A runtime-rooted candidate (the disposable checkout) maps to its persistent
 * workspace twin. Anything that cannot be mapped falls back to the declared state
 * root instead of returning null, so a clean packaged install can never turn an
 * unmappable runtime path into an empty response or a 401/500.
 */
export async function resolvePersistentStateRootFor(candidate?: string): Promise<string> {
  const raw = candidate?.trim();
  if (!raw) return resolvePersistentStateRoot();
  return (await redirectRuntimeProjectPath(raw)) ?? (await resolvePersistentStateRoot());
}
