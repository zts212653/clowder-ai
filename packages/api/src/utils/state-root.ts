import { resolve } from 'node:path';
import { findMonorepoRoot } from './monorepo-root.js';
import { redirectRuntimeProjectPath } from './persistent-project-path.js';

/**
 * The API's own writable state root. A packaged desktop keeps it under the install
 * tree (`<userData>/project`) while the default workspace is intentionally outside
 * the runtime root; resolving state through the workspace mapping therefore fails on
 * a clean install. The desktop passes CAT_CAFE_STATE_ROOT explicitly, so route
 * registration never has to guess from the working directory.
 */
export async function resolvePersistentStateRoot(explicit?: string): Promise<string> {
  const configured =
    explicit?.trim() ||
    process.env.CAT_CAFE_STATE_ROOT?.trim() ||
    process.env.CAT_CAFE_CONFIG_ROOT?.trim();
  if (configured) return resolve(configured);
  const fallback = findMonorepoRoot();
  return (await redirectRuntimeProjectPath(fallback)) ?? fallback;
}
