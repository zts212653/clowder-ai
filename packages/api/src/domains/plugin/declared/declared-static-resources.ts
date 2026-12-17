import { cp, lstat, mkdir, mkdtemp, readdir, readFile, realpath, rm, stat, writeFile } from 'node:fs/promises';
import { basename, isAbsolute, join, relative, resolve, sep, toNamespacedPath } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import type { CapabilitiesConfig, CapabilityEntry, MountRules } from '@cat-cafe/shared';
import type { McpConfigIO } from '../../../config/capabilities/capability-mcp-service.js';
import {
  readCapabilitiesConfig,
  withCapabilityLock,
  writeCapabilitiesConfig,
} from '../../../config/capabilities/capability-orchestrator.js';
import { isSameCapabilityRoot } from '../../../config/capabilities/invoke-capability-root.js';
import { resolveMountRulesFromConfigs } from '../../../config/mount/mount-rules-store.js';
import { addSkill, mountSkillSymlinks, removeSkill, unmountSkillSymlinks } from '../../../skills/skill-manage.js';
import type { PluginRuntimeAdmission } from '../carrier/runtime-carrier.js';
import { packageDirectoryName } from '../external-runtime/filesystem-package-locator.js';
import { ExternalPluginRuntimeError, type VerifiedPluginPackageLocator } from '../external-runtime/types.js';
import type { BuiltinPluginPackageMaterializer } from '../manager/package-assets/builtin-package-materializer.js';
import type { PluginRuntimeConfigurationPort } from '../manifest-configuration-projection.js';
import { publishPackageDirectory } from '../package-directory-publish.js';
import { resolveDeclaredPackage } from '../package-resolution/declared-package-resolution.js';
import { activateDeclaredMcp, removeDeclaredMcp } from './declared-mcp-resources.js';
import { pluginResourceRoot } from './declared-resource-paths.js';
import type { DeclaredMcpLaunch } from './native-mcp-launches.js';

export interface DeclaredStaticResourceHost {
  readonly projectRoot: string;
  /** Invocation workspace for project-local skill discovery, separate from the capability owner. */
  readonly skillWorkspace?: {
    readonly root: string;
    readonly mounted: Map<string, MaterializedSkills & { readonly mountRules: MountRules }>;
  };
  /** Read-only deployments keep local resources/launches without publishing to shared clients. */
  readonly persistCapabilities?: boolean;
  readonly packages: VerifiedPluginPackageLocator;
  readonly mcpPackages?: BuiltinPluginPackageMaterializer;
  readonly resourcesRoot?: string;
  readonly configuration: PluginRuntimeConfigurationPort;
  readonly mcpConfigIO?: McpConfigIO;
  readonly nativeActionEnvironmentReferences?: (contributionId: string) => Readonly<Record<string, string>>;
  readonly nativeActionEnvironment?: (contributionId: string) => Readonly<Record<string, string>>;
  /**
   * Skill publication is a consumer-facing projection, not part of the runtime contract. The
   * Host may legitimately be unable to create provider symlinks (no symlink privilege on
   * Windows, or a restricted fs-write fence), so the caller receives the real error instead of
   * an otherwise-startable plugin being stranded.
   */
  readonly onSkillPublicationFailure?: (pluginId: string, error: unknown) => void;
}

interface MaterializedSkills {
  readonly names: readonly string[];
  readonly source: string;
}

const MARKER = '.clowder-resource.json';
const SHARED_MOUNT = { alias: 'agents', path: '.agents/skills' };

function declaredSkillMountRules(config: CapabilitiesConfig | null, cleanup = false) {
  const rules = resolveMountRulesFromConfigs(config, config);
  // Clients without a vendor-specific mount discover workspace skills at this shared path.
  // Explicit project or owner rules replace the defaults, including a disabled shared mount.
  if (cleanup || (!config?.mountRules?.length && !config?.defaultMountRules?.length)) {
    rules.customPaths.push(SHARED_MOUNT);
  }
  return rules;
}

export async function captureDeclaredSkillPolicy(
  pluginId: string,
  host: DeclaredStaticResourceHost | undefined,
): Promise<readonly CapabilityEntry[]> {
  if (!host) return [];
  const config = await readCapabilitiesConfig(host.projectRoot);
  return structuredClone(
    config?.capabilities.filter((entry) => entry.type === 'skill' && entry.pluginId === pluginId) ?? [],
  );
}

/** Restore only this plugin's prior policy after failed activation cleanup.
 * The lifecycle rollback rematerializes the verified old package and its links.
 */
export async function restoreDeclaredSkillPolicy(
  pluginId: string,
  host: DeclaredStaticResourceHost | undefined,
  previous: readonly CapabilityEntry[],
): Promise<void> {
  if (!host || host.persistCapabilities === false || previous.length === 0) return;
  await withCapabilityLock(host.projectRoot, async () => {
    const config = await readCapabilitiesConfig(host.projectRoot);
    await writeCapabilitiesConfig(host.projectRoot, {
      ...(config ?? { version: 2 as const }),
      capabilities: [
        ...(config?.capabilities.filter((entry) => entry.type !== 'skill' || entry.pluginId !== pluginId) ?? []),
        ...structuredClone(previous),
      ],
    });
  });
}

export async function activateDeclaredStaticResources(
  admission: PluginRuntimeAdmission,
  host: DeclaredStaticResourceHost | undefined,
): Promise<readonly DeclaredMcpLaunch[]> {
  await activateDeclaredSkills(admission, host);
  try {
    return await activateDeclaredMcp(admission, host);
  } catch (error) {
    await removeDeclaredSkills(admission.packageRecord.pluginId, host).catch(() => undefined);
    throw error;
  }
}

export async function removeDeclaredStaticResources(
  pluginId: string,
  host: DeclaredStaticResourceHost | undefined,
  options: { readonly retainMaterialization?: boolean } = {},
): Promise<void> {
  if (!host) return;
  const results = await Promise.allSettled([removeDeclaredSkills(pluginId, host), removeDeclaredMcp(pluginId, host)]);
  const failures = results
    .filter((result): result is PromiseRejectedResult => result.status === 'rejected')
    .map((result) => result.reason);
  if (failures.length > 0) throw new AggregateError(failures, `Failed to remove static resources for ${pluginId}`);
  // Disable only revokes publication (skill mounts + capability entries). The bytes are
  // content-addressed and marker-validated, so keeping them makes re-enable reuse the verified
  // tree instead of copying a multi-thousand-file package again; uninstall removes them.
  if (options.retainMaterialization !== true) {
    await rm(pluginResourceRoot(host, pluginId), { recursive: true, force: true });
  }
}

export async function activateDeclaredSkills(
  admission: PluginRuntimeAdmission,
  host: DeclaredStaticResourceHost | undefined,
): Promise<void> {
  const skills = (admission.packageRecord.manifest.contributions ?? []).filter(
    (contribution) => contribution.type === 'skill',
  );
  if (skills.length === 0) return;
  if (!host) {
    throw new ExternalPluginRuntimeError('UNSUPPORTED_TRANSPORT', 'Host static-resource activation is unavailable');
  }

  const located = await resolveDeclaredPackage(admission, host, {
    preferMaterializer: admission.packageRecord.manifest.runtime?.transport === 'builtin',
  });
  let materialized: MaterializedSkills;
  try {
    materialized = await materializeSkills(host, admission, located.rootDir, skills);
  } finally {
    await located.release();
  }

  const workspace =
    host.skillWorkspace && !isSameCapabilityRoot(host.skillWorkspace.root, host.projectRoot)
      ? host.skillWorkspace
      : undefined;
  if (host.persistCapabilities === false && !workspace) return;
  const pluginId = admission.packageRecord.pluginId;
  try {
    await withCapabilityLock(host.projectRoot, async () => {
      const config = await readCapabilitiesConfig(host.projectRoot);
      const mountRules = declaredSkillMountRules(config);
      if (host.persistCapabilities !== false) {
        for (const skillName of materialized.names) {
          const policy = config?.capabilities.find(
            (cap) => cap.type === 'skill' && cap.pluginId === pluginId && cap.id === skillName,
          );
          // Disabled custom targets are absent from the resolved rules. Revoke links to
          // the previously published source before applying a more restrictive policy.
          if (
            policy?.skillsSource &&
            (!(policy.globalEnabled ?? policy.enabled) ||
              (policy.mountPaths?.includes(SHARED_MOUNT.alias) &&
                !mountRules.customPaths.some(({ path }) => path === SHARED_MOUNT.path)))
          ) {
            await unmountSkillSymlinks(
              host.projectRoot,
              skillName,
              resolve(host.projectRoot, policy.skillsSource),
              declaredSkillMountRules(config, true),
            );
          }
          const result = await addSkill(host.projectRoot, skillName, materialized.source, {
            mountRules,
            ...(policy && { enabled: policy.globalEnabled ?? policy.enabled, mountPaths: policy.mountPaths }),
            pluginId,
            capabilityId: skillName,
            skillsSource: relative(host.projectRoot, materialized.source),
          });
          if (result.mounted.length === 0 && result.conflicts.length > 0) {
            throw new Error(
              `All skill mount points conflict for plugin skill '${skillName}': ${result.conflicts
                .map((conflict) => conflict.path)
                .join(', ')}`,
            );
          }
        }
      }
      if (!workspace) return;
      const old = workspace.mounted.get(pluginId);
      if (old && (old.source !== materialized.source || !isDeepStrictEqual(old.mountRules, mountRules))) {
        for (const name of old.names) await unmountSkillSymlinks(workspace.root, name, old.source, old.mountRules);
      }
      workspace.mounted.set(pluginId, { ...materialized, mountRules });
      for (const name of materialized.names) {
        const policy = config?.capabilities.find((cap) => cap.type === 'skill' && cap.id === name);
        if (policy && (policy.pluginId !== pluginId || !(policy.globalEnabled ?? policy.enabled))) {
          await unmountSkillSymlinks(workspace.root, name, materialized.source, mountRules);
          continue;
        }
        const result = await mountSkillSymlinks(
          workspace.root,
          name,
          materialized.source,
          mountRules,
          policy?.mountPaths,
          resolve(workspace.root, 'cat-cafe-skills'),
        );
        if (result.conflicts.length > 0) {
          host.onSkillPublicationFailure?.(
            pluginId,
            new Error(`Workspace skill mount conflicts: ${result.conflicts.map(({ path }) => path).join(', ')}`),
          );
        }
      }
    });
  } catch (error) {
    // The filesystem mount handles denied symlinks via a junction or managed copy.
    // A destination that also denies writes still needs a visible publication diagnostic.
    if (!isLinkPublicationUnavailable(error)) throw error;
    host.onSkillPublicationFailure?.(pluginId, error);
  }
}

/** Provider mounts are links: only an unavailable link capability may degrade to a warning. */
function isLinkPublicationUnavailable(error: unknown): boolean {
  const code = (error as NodeJS.ErrnoException | undefined)?.code;
  return code === 'ERR_ACCESS_DENIED' || code === 'EPERM' || code === 'EACCES' || code === 'EROFS';
}

export async function removeDeclaredSkills(pluginId: string, host: DeclaredStaticResourceHost | undefined) {
  if (!host) return;
  await withCapabilityLock(host.projectRoot, async () => {
    const workspace = host.skillWorkspace;
    const mount = workspace?.mounted.get(pluginId);
    if (workspace && mount) {
      for (const name of mount.names) await unmountSkillSymlinks(workspace.root, name, mount.source, mount.mountRules);
      workspace.mounted.delete(pluginId);
    }
    if (host.persistCapabilities === false) return;
    const config = await readCapabilitiesConfig(host.projectRoot);
    const mountRules = declaredSkillMountRules(config, true);
    const owned =
      config?.capabilities.filter((capability) => capability.type === 'skill' && capability.pluginId === pluginId) ??
      [];
    const failures: unknown[] = [];
    for (const skill of owned) {
      try {
        await removeSkill(host.projectRoot, skill.id, {
          mountRules,
          pluginId,
          capabilityId: skill.id,
          ...(skill.skillsSource ? { skillsSource: resolve(host.projectRoot, skill.skillsSource) } : {}),
        });
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length > 0) {
      throw new AggregateError(failures, `Failed to remove all persisted skills for ${pluginId}`);
    }
  });
}

async function materializeSkills(
  host: DeclaredStaticResourceHost,
  admission: PluginRuntimeAdmission,
  packageRoot: string,
  skills: readonly { readonly path: string }[],
): Promise<MaterializedSkills> {
  const pluginRoot = pluginResourceRoot(host, admission.packageRecord.pluginId);
  const stableRoot = resolve(pluginRoot, packageDirectoryName(admission.packageRecord.packageDigest));
  const names = await declaredSkillNames(packageRoot, skills);
  if (await validMaterialization(stableRoot, admission, names)) {
    return { names, source: resolve(stableRoot, 'skills') };
  }

  await mkdir(pluginRoot, { recursive: true, mode: 0o700 });
  // mkdtemp needs the extended spelling on Windows when the digest directory is already deep.
  const staged = await mkdtemp(toNamespacedPath(resolve(pluginRoot, '.materialize-')));
  const temporary = resolve(pluginRoot, basename(staged));
  try {
    const target = resolve(temporary, 'skills');
    await mkdir(target, { recursive: true, mode: 0o700 });
    for (let index = 0; index < skills.length; index += 1) {
      const source = await resolvePackageSkillDirectory(packageRoot, skills[index].path);
      await cp(source, resolve(target, names[index]), { recursive: true, force: false, errorOnExist: true });
    }
    await writeFile(
      resolve(temporary, MARKER),
      `${JSON.stringify({ pluginId: admission.packageRecord.pluginId, packageDigest: admission.packageRecord.packageDigest })}\n`,
      { encoding: 'utf8', flag: 'wx', mode: 0o600 },
    );
    try {
      await publishPackageDirectory(temporary, stableRoot);
    } catch (error) {
      if (!['EEXIST', 'ENOTEMPTY'].includes((error as NodeJS.ErrnoException).code ?? '')) throw error;
      if (!(await validMaterialization(stableRoot, admission, names))) throw error;
    }
    return { names, source: resolve(stableRoot, 'skills') };
  } finally {
    await rm(temporary, { recursive: true, force: true });
  }
}

async function validMaterialization(
  root: string,
  admission: PluginRuntimeAdmission,
  names: readonly string[],
): Promise<boolean> {
  try {
    const rootStat = await lstat(root);
    if (!rootStat.isDirectory() || rootStat.isSymbolicLink()) return false;
    const marker = JSON.parse(await readFile(resolve(root, MARKER), 'utf8')) as Record<string, unknown>;
    if (
      marker.pluginId !== admission.packageRecord.pluginId ||
      marker.packageDigest !== admission.packageRecord.packageDigest ||
      Object.keys(marker).length !== 2
    ) {
      return false;
    }
    for (const name of names) {
      const skillRoot = await lstat(resolve(root, 'skills', name));
      const skillManifest = await lstat(resolve(root, 'skills', name, 'SKILL.md'));
      if (!skillRoot.isDirectory() || skillRoot.isSymbolicLink()) return false;
      if (!skillManifest.isFile() || skillManifest.isSymbolicLink()) return false;
    }
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

async function declaredSkillNames(
  packageRoot: string,
  skills: readonly { readonly path: string }[],
): Promise<string[]> {
  const names = await Promise.all(
    skills.map(async (skill) => basename(await resolvePackageSkillDirectory(packageRoot, skill.path))),
  );
  if (new Set(names).size !== names.length) throw new Error('Declared plugin skills must have unique directory names');
  return names;
}

async function resolvePackageSkillDirectory(packageRoot: string, declaredPath: string): Promise<string> {
  const realPackageRoot = await realpath(packageRoot);
  const skillSourceDir = await realpath(resolve(realPackageRoot, declaredPath));
  const relativePath = relative(realPackageRoot, skillSourceDir);
  if (relativePath === '' || relativePath === '..' || relativePath.startsWith(`..${sep}`) || isAbsolute(relativePath)) {
    throw new Error(`Skill resource escapes the verified package root: ${declaredPath}`);
  }
  if (!(await stat(skillSourceDir)).isDirectory()) {
    throw new Error(`Skill resource must be a directory: ${declaredPath}`);
  }
  if (!(await stat(join(skillSourceDir, 'SKILL.md')).catch(() => undefined))?.isFile()) {
    throw new Error(`Skill resource directory must contain SKILL.md: ${declaredPath}`);
  }
  return skillSourceDir;
}
