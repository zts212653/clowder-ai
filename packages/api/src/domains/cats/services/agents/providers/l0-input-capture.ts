import { dirname, resolve } from 'node:path';
import { type CatConfig, catRegistry, resolveL0Projections } from '@cat-cafe/shared';
import { captureFrozenL0Input, resolveL0OverlayRoot } from '@cat-cafe/shared/l0-input-capture';
import { getCoCreatorConfig, isCatAvailable, loadResolvedCatConfig } from '../../../../../config/cat-config-loader.js';
import { getCatModel } from '../../../../../config/cat-models.js';
import { resolveProjectTemplatePath } from '../../../../../config/project-template-path.js';
import { resolveActiveProjectRoot } from '../../../../../utils/active-project-root.js';
import { loadCompiledGovernanceL0Sync } from '../../context/governance-l0.js';
import { resolveL0CompilerScriptPath } from './l0-compiler.js';

export type OpeningCapsuleReader = (userId: string) => Promise<string | null>;
export type OpeningIdentityReader = (userId: string, catId: string, signal?: AbortSignal) => Promise<readonly string[]>;

/** Called synchronously by the admission/control owner before any provider lease or send. */
export function captureInvocationL0Input(
  input: {
    catId: string;
  } & (
    | { projection: 'public' }
    | { projection: 'scoped-member'; catConfig: CatConfig; model: string }
    | {
        catConfig: CatConfig;
        userId: string;
        model?: string;
        /** Existing compiler owner cwd, independent of the task working directory. */
        compilerCwd?: string;
        profileRepository?: { profileDir(userId: string): string };
        openingCapsule?: string | null;
        openingIdentity?: readonly string[];
        /** Diagnostic reads must not persist catalog migrations. */
        readOnlyCatalog?: boolean;
        projection?: 'owner';
      }
  ),
) {
  const projection = input.projection ?? 'owner';
  if (!['owner', 'public', 'scoped-member'].includes(projection) || !resolveL0Projections().includes(projection))
    throw new Error(`Unsupported L0 projection: ${projection}`);
  const script = resolveL0CompilerScriptPath();
  if (!script) throw new Error('Frozen L0 compiler installation is unavailable');
  const installRoot = resolve(dirname(script), '..');
  if (input.projection === 'public')
    return captureFrozenL0Input({ catId: input.catId, projection: 'public', installRoot });
  if (input.projection === 'scoped-member')
    return captureFrozenL0Input({
      catId: input.catId,
      projection: 'scoped-member',
      member: input.catConfig,
      model: input.model,
      installRoot,
    });
  const catalog = loadResolvedCatConfig(
    resolveProjectTemplatePath(resolveActiveProjectRoot()),
    input.readOnlyCatalog ? { persistMigrations: false } : undefined,
  );
  const configs = catRegistry.getAllConfigs();
  return captureFrozenL0Input({
    catId: input.catId,
    member: input.catConfig,
    model: input.model ?? getCatModel(input.catId),
    teammates: Object.entries(configs)
      .filter(([id]) => isCatAvailable(id, catalog))
      .map(([id, config]) => ({ catId: id, config, model: getCatModel(id) })),
    coCreator: getCoCreatorConfig(catalog),
    installRoot,
    overlayRoot: resolveL0OverlayRoot(input.compilerCwd),
    projection: 'owner',
    profileDir: input.profileRepository?.profileDir(input.userId),
    openingCapsule: input.openingCapsule,
    openingIdentity: input.openingIdentity?.join('\n\n'),
    governanceText: loadCompiledGovernanceL0Sync(installRoot).content,
  });
}
