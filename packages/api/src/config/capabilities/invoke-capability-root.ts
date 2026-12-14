import { realpathSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { redirectRuntimeProjectPath } from '../../utils/persistent-project-path.js';
import { pathsEqual } from '../../utils/project-path.js';
import {
  ensureCoreManagedMcps,
  readCapabilitiesConfigState,
  withCapabilityLock,
  writeCapabilitiesConfig,
} from './capability-orchestrator.js';

/** An explicit host configuration root is authoritative, including an absent registry. */
export function resolveDeclaredCapabilityRoot(env: NodeJS.ProcessEnv = process.env): string | undefined {
  // The desktop passes its writable API state root explicitly; this is the same
  // persistent authority as an ordinary deployment's CAT_CAFE_CONFIG_ROOT.
  const declared = env.CAT_CAFE_STATE_ROOT?.trim() || env.CAT_CAFE_CONFIG_ROOT?.trim();
  if (!declared) return undefined;
  const root = resolve(declared);
  try {
    if (statSync(root).isDirectory()) return root;
  } catch {
    // Invalid declared authority must not select a more permissive fallback.
  }
  throw new Error('Unable to resolve persistent global capabilities root: invalid CAT_CAFE_CONFIG_ROOT');
}

export type DeclaredCapabilitySourceState = 'skipped' | 'present' | 'initialized' | 'unreadable';

/**
 * First-run seeding for any persistent capability root the Host itself resolved.
 * Only a genuinely absent file (`ENOENT`) is created; an unreadable file stays
 * fail-closed and is never overwritten.
 */
export async function ensureCapabilitySourceSeeded(
  projectRoot: string,
  binaryRoot: string,
): Promise<Exclude<DeclaredCapabilitySourceState, 'skipped'>> {
  return withCapabilityLock(projectRoot, async () => {
    const state = await readCapabilitiesConfigState(projectRoot);
    if (state.kind === 'present') return 'present';
    if (state.kind === 'unreadable') return 'unreadable';
    const { config } = ensureCoreManagedMcps({ version: 2, capabilities: [] }, { catCafeRepoRoot: binaryRoot });
    await writeCapabilitiesConfig(projectRoot, config);
    return 'initialized';
  });
}

/**
 * A declared persistent root is the Host's own authority: a first run has no
 * `capabilities.json` yet, and invoke-time source resolution must not fail
 * closed merely because Settings was never opened.
 *
 * Only a genuinely absent file (`ENOENT`) is initialized. An unreadable file —
 * a permission error or invalid JSON/shape — is returned as `unreadable` and is
 * never overwritten, so the caller keeps its fail-closed assertion.
 */
export async function ensureDeclaredCapabilitySource(
  projectRoot: string,
  binaryRoot: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<DeclaredCapabilitySourceState> {
  const declared = resolveDeclaredCapabilityRoot(env);
  if (!declared || !isSameCapabilityRoot(projectRoot, declared)) return 'skipped';
  return ensureCapabilitySourceSeeded(projectRoot, binaryRoot);
}

/** Use the same persistent default as Settings; executable roots remain runtime-owned. */
export async function resolveInvokeCapabilityRoot(binaryRoot: string): Promise<string> {
  const declared = resolveDeclaredCapabilityRoot();
  if (declared) {
    // Every invoke-time resolution owns the same first-run guarantee as startup:
    // seed an absent declared registry before a caller asserts its presence.
    await ensureDeclaredCapabilitySource(declared, binaryRoot);
    return declared;
  }
  // Standalone/dev callers without a declared workspace retain their existing source.
  if (
    !process.env.CAT_CAFE_RUNTIME_ROOT?.trim() ||
    (!process.env.CAT_CAFE_WORKSPACE_ROOT?.trim() && process.env.CAT_CAFE_DEPLOYMENT_ID !== 'alpha')
  ) {
    return binaryRoot;
  }
  const root = await redirectRuntimeProjectPath(binaryRoot);
  if (!root) return binaryRoot;
  // Runtime-root redirection also owns a first-run guarantee: without this, a fresh
  // deployment that never opened Settings fails its first message with
  // "Persistent capabilities source is missing or unreadable".
  await ensureCapabilitySourceSeeded(root, binaryRoot);
  return root;
}

/** A declared persistent source is authority, including absence; do not enable default tools on read failure. */
export function assertMappedCapabilitySource(resolved: boolean, binaryRoot: string, configRoot: string): void {
  if (!resolved && (resolveDeclaredCapabilityRoot() !== undefined || !isSameCapabilityRoot(binaryRoot, configRoot))) {
    throw Object.assign(new Error('Persistent capabilities source is missing or unreadable'), {
      code: 'CAPABILITIES_SOURCE_INVALID',
    });
  }
}

/**
 * A corrupt persistent registry must reach the sender as a recognizable configuration
 * error while the API stays online; it must never fall through to a member invocation
 * whose failure can escape the background queue.
 */
export async function readInvokeCapabilitySourceState(
  binaryRoot: string,
): Promise<'present' | 'absent' | 'unreadable'> {
  try {
    const root = await resolveInvokeCapabilityRoot(binaryRoot);
    return (await readCapabilitiesConfigState(root)).kind;
  } catch {
    return 'unreadable';
  }
}

/** Path spelling must not select a less restrictive project policy for the same global source. */
export function isSameCapabilityRoot(left: string, right: string): boolean {
  if (pathsEqual(resolve(left), resolve(right))) return true;
  try {
    return pathsEqual(realpathSync(left), realpathSync(right));
  } catch {
    // A missing project retains the existing project-read → global-read behavior.
    return false;
  }
}
