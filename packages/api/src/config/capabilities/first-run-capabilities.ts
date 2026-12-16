import {
  ensureCoreManagedMcps,
  readCapabilitiesConfigState,
  withCapabilityLock,
  writeCapabilitiesConfig,
} from './capability-orchestrator.js';
import { ensureDeclaredCapabilitySource } from './invoke-capability-root.js';
import { allowsImplicitCapabilityWrites } from './startup-cli-config.js';

/** Bootstrap the host-owned registry before plugins can create a sparse file.
 * Existing files remain authority, including empty, disabled or unreadable
 * configurations. This does not discover/import or rewrite native CLI configs.
 *
 * A declared persistent root is the owner even inside a linked checkout, so a
 * first run there initializes an absent registry instead of waiting for Settings.
 * Unreadable content still stays untouched: only `ENOENT` is initialized.
 */
export async function initializeFirstRunCapabilities(
  projectRoot: string,
  binaryRoot: string,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ status: 'initialized' | 'preserved' | 'read_only' | 'unreadable' }> {
  const declared = await ensureDeclaredCapabilitySource(projectRoot, binaryRoot, env);
  if (declared === 'initialized') return { status: 'initialized' };
  if (declared === 'present') return { status: 'preserved' };
  if (declared === 'unreadable') return { status: 'unreadable' };
  if (!allowsImplicitCapabilityWrites(env, binaryRoot)) return { status: 'read_only' };
  return withCapabilityLock(projectRoot, async () => {
    const state = await readCapabilitiesConfigState(projectRoot);
    if (state.kind === 'present') return { status: 'preserved' };
    if (state.kind === 'unreadable') return { status: 'unreadable' };
    const { config } = ensureCoreManagedMcps({ version: 2, capabilities: [] }, { catCafeRepoRoot: binaryRoot });
    await writeCapabilitiesConfig(projectRoot, config);
    return { status: 'initialized' };
  });
}

/** Automatic plugin migration must not turn unknown or explicit empty state
 * into a new default registry. Existing settings remain the repair authority.
 */
export async function readImplicitStartupCapabilities(
  projectRoot: string,
  binaryRoot: string,
  env: NodeJS.ProcessEnv = process.env,
) {
  if (!allowsImplicitCapabilityWrites(env, binaryRoot)) return null;
  const state = await readCapabilitiesConfigState(projectRoot);
  return state.kind === 'present' && state.config.capabilities.length > 0 ? state.config : null;
}
