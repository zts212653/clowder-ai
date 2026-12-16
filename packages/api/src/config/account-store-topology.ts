/** Account roots only: no general data-root migration, copy or cutover. */
import { accessSync, constants, mkdirSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { resolve } from 'node:path';
import { findMonorepoRoot } from '../utils/monorepo-root.js';
import { isPathUnderRoots, pathsEqual } from '../utils/project-path.js';
import { AccountStoreVerdictError } from './account-store-format.js';

export interface AccountStoreTopology {
  primaryRoot: string;
  legacyRoot?: string;
}

function directory(path: string): string {
  try {
    // Match fs.promises.realpath at the HTTP boundary, including Windows 8.3
    // aliases. The JS sync walker can retain an alias and lose the legacy root.
    const canonical = realpathSync.native(path);
    if (statSync(canonical).isDirectory()) return canonical;
  } catch {
    // Only the configuration path is included; no account or credential payload.
  }
  throw new AccountStoreVerdictError(`accounts root unresolvable: invalid directory ${path}`);
}

/**
 * F136 startup guard: the default packaged workspace lives at
 * `<home>/clowder-workspace` and may not exist on a fresh account/profile
 * (or when the installer root is not the default location). Create the
 * env-selected account root before any credential/catalog read, and turn
 * permission failures into an actionable diagnostic instead of F136.
 */
export function ensureAccountStoreRoot(): string | undefined {
  const override = process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT?.trim();
  const runtime = process.env.CAT_CAFE_RUNTIME_ROOT?.trim();
  const workspace = process.env.CAT_CAFE_WORKSPACE_ROOT?.trim();
  const candidate = override ? resolve(override) : runtime && workspace ? resolve(workspace) : undefined;
  if (!candidate) return undefined;
  try {
    mkdirSync(candidate, { recursive: true });
    const canonical = realpathSync.native(candidate);
    if (!statSync(canonical).isDirectory()) throw new Error('path is not a directory');
    accessSync(canonical, constants.W_OK);
    return canonical;
  } catch (error) {
    throw new AccountStoreVerdictError(
      `accounts root unavailable: ${candidate} could not be created or written (${
        error instanceof Error ? error.message : String(error)
      }). Check permissions for this directory or set CAT_CAFE_WORKSPACE_ROOT to a writable folder, then restart.`,
    );
  }
}

export function resolveAccountStoreTopology(projectRoot?: string): AccountStoreTopology {
  const override = process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT?.trim();
  if (override) return { primaryRoot: resolve(override) };
  const requested = resolve(projectRoot ?? homedir());
  const runtime = process.env.CAT_CAFE_RUNTIME_ROOT?.trim();
  if (!runtime) return { primaryRoot: requested };
  const runtimeRoot = directory(runtime);
  const target = directory(requested);
  const workspace = process.env.CAT_CAFE_WORKSPACE_ROOT?.trim();
  if (!isPathUnderRoots(target, [runtimeRoot])) {
    // External projects retain their own stores; a workspace API cwd shares its workspace root.
    if (!workspace) return { primaryRoot: requested };
    const workspaceRoot = directory(workspace);
    if (!pathsEqual(findMonorepoRoot(target), workspaceRoot)) return { primaryRoot: requested };
    return pathsEqual(workspaceRoot, runtimeRoot)
      ? { primaryRoot: workspaceRoot }
      : { primaryRoot: workspaceRoot, legacyRoot: runtimeRoot };
  }
  if (!workspace) throw new AccountStoreVerdictError('accounts root unresolvable: CAT_CAFE_WORKSPACE_ROOT is required');
  const primaryRoot = directory(workspace);
  return pathsEqual(primaryRoot, runtimeRoot) ? { primaryRoot } : { primaryRoot, legacyRoot: runtimeRoot };
}

export function resolveAccountWriteRoot(projectRoot?: string): string {
  return resolveAccountStoreTopology(projectRoot).primaryRoot;
}
