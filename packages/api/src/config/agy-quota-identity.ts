import { existsSync, realpathSync } from 'node:fs';
import { builtinAccountIdForClient, type CatConfig, type ExecutionAccountSnapshot } from '@cat-cafe/shared';
import { resolveActiveProjectRoot } from '../utils/active-project-root.js';
import { pathsEqual } from '../utils/project-path.js';
import { type RuntimeProviderProfile, resolveByAccountRef } from './account-resolver.js';
import { readAccountSnapshot } from './account-store-snapshot.js';
import { AGY_FILE_TOKEN_STORAGE_SSH_TTY, inspectAgyLogin } from './agy-account.js';
import {
  evaluateFallbackNativePool,
  type NativeAuthMode,
  type NativeProfileOwnerOutcome,
  resolveStrictBoundNativeOwner,
  type SupportedNativeAuthMode,
} from './agy-native-profile-owner.js';
import { type AgySecurityExec, inspectAgyOAuthFileIdentity, sha256Hex } from './agy-oauth-payload-digest.js';
import { resolveCatCatalogPath } from './cat-catalog-store.js';
import { loadCatConfig, toAllCatConfigs } from './cat-config-loader.js';

export type AgyKeychainIdentityInspector = (profileHome: string) => Promise<string | undefined> | string | undefined;

export type AgyQuotaUnavailableReason =
  | 'not_logged_in'
  | 'login_unreadable'
  | 'keychain_unavailable'
  | 'identity_conflict'
  | 'profile_missing'
  | 'unsupported_platform';

export interface AgyQuotaOwnerOptions {
  readonly keychainIdentityInspector?: AgyKeychainIdentityInspector;
  readonly platform?: NodeJS.Platform;
  readonly env?: NodeJS.ProcessEnv;
  readonly securityExec?: AgySecurityExec;
  readonly timeoutMs?: number;
}

export interface AgyQuotaSampleTarget {
  readonly kind: 'cli_file' | 'native_profile';
  readonly homePath: string;
  readonly usesKeychain: boolean;
}

export interface AgyQuotaExecutionOwner {
  readonly snapshot: ExecutionAccountSnapshot;
  readonly target: AgyQuotaSampleTarget;
  readonly unavailableReason?: AgyQuotaUnavailableReason;
}

export function hasInheritedSshAuthEnv(env: NodeJS.ProcessEnv = process.env): boolean {
  const sshTty = env.SSH_TTY?.trim();
  const realSshTty = Boolean(sshTty && sshTty !== AGY_FILE_TOKEN_STORAGE_SSH_TTY);
  return Boolean(realSshTty || env.SSH_CLIENT?.trim() || env.SSH_CONNECTION?.trim());
}

export function resolveNativeProfileAuthMode(
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env,
): NativeAuthMode {
  if (hasInheritedSshAuthEnv(env)) return 'ssh_file';
  if (platform === 'darwin') return 'keychain';
  return 'unsupported';
}

function isRuntimeRedirectedWorkspace(projectRoot: string, activeRoot: string): boolean {
  if (pathsEqual(projectRoot, activeRoot)) return true;
  const runtimeRoot = process.env.CAT_CAFE_RUNTIME_ROOT?.trim();
  const workspaceRoot = process.env.CAT_CAFE_WORKSPACE_ROOT?.trim();
  return Boolean(
    runtimeRoot && workspaceRoot && pathsEqual(activeRoot, runtimeRoot) && pathsEqual(projectRoot, workspaceRoot),
  );
}

function resolveCatalogPathForAgyMembers(projectRoot: string): string | null {
  try {
    const activeRoot = resolveActiveProjectRoot();
    if (isRuntimeRedirectedWorkspace(projectRoot, activeRoot)) {
      const activeCatalog = resolveCatCatalogPath(activeRoot);
      if (existsSync(activeCatalog)) return activeCatalog;
    }
  } catch {
    // Ignore unresolvable active root in isolated unit tests.
  }
  const direct = resolveCatCatalogPath(projectRoot);
  return existsSync(direct) ? direct : null;
}

function isNativeAgyGoogleCat(cat: CatConfig): boolean {
  return (
    cat.id !== 'gpt-pro' &&
    cat.clientId === 'google' &&
    cat.agyProfile?.enabled !== false &&
    cat.agyProfile?.carrier === 'native' &&
    cat.carrier !== 'acp'
  );
}

function isActiveCatalogCat(catalog: ReturnType<typeof loadCatConfig>, cat: CatConfig): boolean {
  return catalog.version !== 2 || catalog.roster[cat.id]?.available !== false;
}

function loadGoogleCatalogMembers(projectRoot: string) {
  const catalogPath = resolveCatalogPathForAgyMembers(projectRoot);
  if (!catalogPath) return null;
  try {
    const catalog = loadCatConfig(catalogPath);
    const allGoogle = Object.values(toAllCatConfigs(catalog)).filter(
      (cat) =>
        cat.id !== 'gpt-pro' &&
        Boolean(cat.cli || cat.carrier === 'acp' || cat.agyProfile) &&
        cat.clientId === 'google',
    );
    return { catalog, allGoogle };
  } catch {
    return null;
  }
}

async function resolveFallbackDefaultNativeOwner(input: {
  candidates: readonly CatConfig[];
  projectRoot: string;
  accountRef: string;
  authMode: SupportedNativeAuthMode;
  usesKeychain: boolean;
  fallbackTarget: AgyQuotaSampleTarget;
  options?: AgyQuotaOwnerOptions;
}): Promise<NativeProfileOwnerOutcome> {
  const outcome = await evaluateFallbackNativePool({
    candidates: input.candidates,
    projectRoot: input.projectRoot,
    accountRef: input.accountRef,
    authMode: input.authMode,
    usesKeychain: input.usesKeychain,
    options: input.options,
  });
  if (outcome.kind === 'verified') {
    return { credentialVersion: outcome.credentialVersion, target: outcome.target };
  }
  const target = outcome.target ?? input.fallbackTarget;
  if (outcome.kind === 'error') {
    return { target, unavailableReason: outcome.reason };
  }
  return { target, unavailableReason: outcome.sawUnlogged ? 'not_logged_in' : 'profile_missing' };
}

async function resolveNativeProfileOwner(
  projectRoot: string,
  accountRef: string,
  options?: AgyQuotaOwnerOptions,
): Promise<NativeProfileOwnerOutcome | null> {
  const authMode = resolveNativeProfileAuthMode(options?.platform, options?.env);
  const usesKeychain = authMode === 'keychain';
  const fallbackTarget: AgyQuotaSampleTarget = { kind: 'native_profile', homePath: projectRoot, usesKeychain };
  if (authMode === 'unsupported') return { target: fallbackTarget, unavailableReason: 'unsupported_platform' };

  const loaded = loadGoogleCatalogMembers(projectRoot);
  if (!loaded) return { target: fallbackTarget, unavailableReason: 'profile_missing' };

  const defaultGoogleRef = builtinAccountIdForClient('google') ?? 'gemini';
  const bound = loaded.allGoogle.filter((cat) => (cat.accountRef ?? defaultGoogleRef) === accountRef);
  const activeBound = bound.filter((cat) => isActiveCatalogCat(loaded.catalog, cat));

  if (activeBound.length > 0) {
    return resolveStrictBoundNativeOwner({
      candidates: activeBound,
      projectRoot,
      accountRef,
      authMode,
      usesKeychain,
      fallbackTarget,
      options,
    });
  }

  // Zero active members bound to builtin 'gemini': align strictly with the default-launch credential source.
  // When active AGY native members exist, their native profiles are the authoritative source (never fall through
  // to retired members when active profiles are unlogged or uninitialized); retired bound native members are
  // only inspected when no active AGY native member exists.
  const activeUnassignedNative =
    accountRef === defaultGoogleRef
      ? loaded.allGoogle.filter((cat) => isActiveCatalogCat(loaded.catalog, cat) && isNativeAgyGoogleCat(cat))
      : [];
  const fallbackCandidates =
    activeUnassignedNative.length > 0 ? activeUnassignedNative : bound.filter(isNativeAgyGoogleCat);
  if (fallbackCandidates.length === 0) {
    return { target: fallbackTarget, unavailableReason: 'profile_missing' };
  }

  return resolveFallbackDefaultNativeOwner({
    candidates: fallbackCandidates,
    projectRoot,
    accountRef,
    authMode,
    usesKeychain,
    fallbackTarget,
    options,
  });
}

async function buildCliFileOwner(
  profile: RuntimeProviderProfile,
  rawHome: string,
): Promise<AgyQuotaExecutionOwner | null> {
  let canonicalHome: string;
  try {
    canonicalHome = realpathSync(rawHome);
  } catch {
    return null;
  }
  const identity = await inspectAgyOAuthFileIdentity(canonicalHome);
  const credentialVersion = identity
    ? sha256Hex(
        JSON.stringify({
          mode: 'cli_file',
          credentialHome: canonicalHome,
          principalDigest: identity.principalDigest,
          grantDigest: identity.grantDigest,
        }),
      )
    : undefined;
  const unavailableReason: AgyQuotaUnavailableReason | undefined = credentialVersion
    ? undefined
    : (await inspectAgyLogin(canonicalHome)) === 'not_logged_in'
      ? 'not_logged_in'
      : 'login_unreadable';
  const accountRevision = sha256Hex(
    JSON.stringify({
      id: profile.id,
      authType: profile.authType,
      credentialHome: canonicalHome,
      credentialVersion: credentialVersion ?? null,
    }),
  );
  return Object.freeze({
    snapshot: Object.freeze({
      accountRef: profile.id,
      displayName: profile.displayName ?? profile.id,
      authType: profile.authType,
      accountRevision,
      ...(credentialVersion ? { credentialVersion } : {}),
    }),
    target: Object.freeze({ kind: 'cli_file', homePath: canonicalHome, usesKeychain: false }),
    ...(unavailableReason ? { unavailableReason } : {}),
  });
}

export async function resolveAgyQuotaExecutionOwner(
  projectRoot: string,
  accountRef: string,
  options?: AgyQuotaOwnerOptions,
): Promise<AgyQuotaExecutionOwner | null> {
  if (readAccountSnapshot(projectRoot, accountRef).account?.googleCloud) return null;
  const profile = resolveByAccountRef(projectRoot, accountRef);
  if (!profile || profile.client !== 'google' || profile.authType !== 'oauth' || profile.baseUrl) {
    return null;
  }
  if (profile.agy) return await buildCliFileOwner(profile, profile.agy.credentialHome);

  const defaultGoogleRef = builtinAccountIdForClient('google') ?? 'gemini';
  if (accountRef !== defaultGoogleRef) return null;

  const nativeOwner = await resolveNativeProfileOwner(projectRoot, accountRef, options);
  const credentialVersion = nativeOwner?.credentialVersion;
  const unavailableReason = credentialVersion ? undefined : (nativeOwner?.unavailableReason ?? 'profile_missing');
  const accountRevision = sha256Hex(
    JSON.stringify({
      id: profile.id,
      authType: profile.authType,
      mode: 'native_profile',
      credentialVersion: credentialVersion ?? null,
    }),
  );
  return Object.freeze({
    snapshot: Object.freeze({
      accountRef: profile.id,
      displayName: profile.displayName ?? profile.id,
      authType: profile.authType,
      accountRevision,
      ...(credentialVersion ? { credentialVersion } : {}),
    }),
    target: Object.freeze<AgyQuotaSampleTarget>(
      nativeOwner?.target ?? {
        kind: 'native_profile',
        homePath: projectRoot,
        usesKeychain: resolveNativeProfileAuthMode(options?.platform, options?.env) === 'keychain',
      },
    ),
    ...(unavailableReason ? { unavailableReason } : {}),
  });
}
