import { existsSync, lstatSync, realpathSync } from 'node:fs';
import { join } from 'node:path';
import type { CatConfig } from '@cat-cafe/shared';
import { resolveAgyProfile } from '../domains/cats/services/agents/providers/agy-profile-manager.js';
import {
  type AgyNativeIdentityInspection,
  inspectAgyOAuthFileIdentityDetailed,
  inspectAgyPrivateKeychainIdentityDetailed,
  parseAgyOAuthIdentityDigests,
  sha256Hex,
} from './agy-oauth-payload-digest.js';
import type {
  AgyKeychainIdentityInspector,
  AgyQuotaOwnerOptions,
  AgyQuotaSampleTarget,
  AgyQuotaUnavailableReason,
} from './agy-quota-identity.js';

export type SupportedNativeAuthMode = 'keychain' | 'ssh_file';
export type NativeAuthMode = SupportedNativeAuthMode | 'unsupported';

export interface NativeProfileOwnerOutcome {
  readonly credentialVersion?: string;
  readonly target: AgyQuotaSampleTarget;
  readonly unavailableReason?: AgyQuotaUnavailableReason;
}

export type CandidateProfileHomeResolution =
  | { readonly kind: 'resolved'; readonly homePath: string }
  | { readonly kind: 'missing_dir' }
  | { readonly kind: 'rejected' }
  | { readonly kind: 'not_applicable' };

export function unreadableReasonForAuthMode(authMode: NativeAuthMode): AgyQuotaUnavailableReason {
  return authMode === 'keychain' ? 'keychain_unavailable' : 'login_unreadable';
}

async function inspectCustomKeychainIdentity(
  resolvedHome: string,
  inspector: AgyKeychainIdentityInspector,
): Promise<AgyNativeIdentityInspection> {
  const raw = (await inspector(resolvedHome))?.trim();
  if (!raw) {
    const keychainDb = join(resolvedHome, 'Library', 'Keychains', 'cat-cafe.keychain-db');
    return existsSync(keychainDb) ? { status: 'unreadable' } : { status: 'not_logged_in' };
  }
  if (raw.startsWith('{')) {
    const digests = parseAgyOAuthIdentityDigests(raw);
    return digests ? { status: 'verified', digests } : { status: 'unreadable' };
  }
  if (raw.includes('@') && !/\s/.test(raw)) {
    return {
      status: 'verified',
      digests: {
        principalDigest: sha256Hex(`google_principal:${raw.toLowerCase()}`),
        grantDigest: sha256Hex(`keychain_custom:${raw}`),
      },
    };
  }
  const digest = sha256Hex(`keychain_custom:${raw}`);
  return { status: 'verified', digests: { principalDigest: digest, grantDigest: digest } };
}

export async function inspectNativeProfileIdentityDetailed(
  resolvedHome: string,
  authMode: NativeAuthMode,
  options?: AgyQuotaOwnerOptions,
): Promise<AgyNativeIdentityInspection> {
  if (authMode === 'ssh_file') return await inspectAgyOAuthFileIdentityDetailed(resolvedHome);
  if (authMode !== 'keychain') return { status: 'unreadable' };
  if (options?.keychainIdentityInspector) {
    return inspectCustomKeychainIdentity(resolvedHome, options.keychainIdentityInspector);
  }
  return inspectAgyPrivateKeychainIdentityDetailed(resolvedHome, {
    platform: options?.platform,
    securityExec: options?.securityExec,
    timeoutMs: options?.timeoutMs,
  });
}

export function resolveCandidateProfileHome(cat: CatConfig, projectRoot: string): CandidateProfileHomeResolution {
  if (cat.agyProfile?.enabled === false || cat.agyProfile?.carrier !== 'native' || cat.carrier === 'acp') {
    return { kind: 'not_applicable' };
  }
  const model = cat.agyProfile?.model?.trim() || cat.defaultModel;
  if (!model) return { kind: 'not_applicable' };
  try {
    const profile = resolveAgyProfile({
      materializeSettings: false,
      ensureDirectories: false,
      catId: cat.id,
      expectedModel: model,
      workingDirectory: projectRoot,
      config: cat.agyProfile ?? undefined,
    });
    if (!profile) return { kind: 'not_applicable' };
    const stat = lstatSync(profile.homePath, { throwIfNoEntry: false });
    if (!stat) return { kind: 'missing_dir' };
    if (stat.isSymbolicLink() || !stat.isDirectory()) return { kind: 'rejected' };
    return { kind: 'resolved', homePath: realpathSync(profile.homePath) };
  } catch {
    // Safety rejections (e.g. symlinked/unsafe home paths) must never be misclassified as missing/unlogged.
    return { kind: 'rejected' };
  }
}

export function buildNativeCredentialVersion(
  authMode: SupportedNativeAuthMode,
  accountRef: string,
  principalDigest: string,
  profileGrants: Array<{ home: string; grantDigest: string }>,
): string {
  const sortedGrants = [...profileGrants].sort((a, b) => a.home.localeCompare(b.home));
  return sha256Hex(
    JSON.stringify({
      mode: 'native_profile',
      authMode,
      accountRef,
      principalDigest,
      profileGrants: sortedGrants,
    }),
  );
}

function collectCandidateHomeStates(candidates: readonly CatConfig[], projectRoot: string, usesKeychain: boolean) {
  const uniqueHomes: string[] = [];
  const seenHomes = new Set<string>();
  let sawMissingDir = false;
  let sawNotApplicable = false;
  let sawRejected = false;
  let firstTarget: AgyQuotaSampleTarget | undefined;

  for (const cat of candidates) {
    const resolved = resolveCandidateProfileHome(cat, projectRoot);
    if (resolved.kind === 'rejected') {
      sawRejected = true;
      continue;
    }
    if (resolved.kind === 'missing_dir') {
      sawMissingDir = true;
      continue;
    }
    if (resolved.kind === 'not_applicable') {
      sawNotApplicable = true;
      continue;
    }
    firstTarget ??= { kind: 'native_profile', homePath: resolved.homePath, usesKeychain };
    if (!seenHomes.has(resolved.homePath)) {
      seenHomes.add(resolved.homePath);
      uniqueHomes.push(resolved.homePath);
    }
  }
  return { uniqueHomes, sawMissingDir, sawNotApplicable, sawRejected, firstTarget };
}

export async function resolveStrictBoundNativeOwner(input: {
  candidates: readonly CatConfig[];
  projectRoot: string;
  accountRef: string;
  authMode: SupportedNativeAuthMode;
  usesKeychain: boolean;
  fallbackTarget: AgyQuotaSampleTarget;
  options?: AgyQuotaOwnerOptions;
}): Promise<NativeProfileOwnerOutcome> {
  const { uniqueHomes, sawMissingDir, sawNotApplicable, sawRejected, firstTarget } = collectCandidateHomeStates(
    input.candidates,
    input.projectRoot,
    input.usesKeychain,
  );
  if (sawRejected) {
    return {
      target: firstTarget ?? input.fallbackTarget,
      unavailableReason: unreadableReasonForAuthMode(input.authMode),
    };
  }
  if (sawMissingDir || sawNotApplicable || !firstTarget) {
    return { target: firstTarget ?? input.fallbackTarget, unavailableReason: 'profile_missing' };
  }

  const inspected = await Promise.all(
    uniqueHomes.map(async (home) => ({
      home,
      result: await inspectNativeProfileIdentityDetailed(home, input.authMode, input.options),
    })),
  );
  if (inspected.some((entry) => entry.result.status === 'unreadable')) {
    return { target: firstTarget, unavailableReason: unreadableReasonForAuthMode(input.authMode) };
  }
  if (inspected.some((entry) => entry.result.status === 'not_logged_in')) {
    return { target: firstTarget, unavailableReason: 'not_logged_in' };
  }

  const principalDigests = new Set<string>();
  const profileGrants: Array<{ home: string; grantDigest: string }> = [];
  for (const entry of inspected) {
    if (entry.result.status !== 'verified') continue;
    principalDigests.add(entry.result.digests.principalDigest);
    profileGrants.push({ home: entry.home, grantDigest: entry.result.digests.grantDigest });
  }
  if (principalDigests.size !== 1) return { target: firstTarget, unavailableReason: 'identity_conflict' };
  const [singlePrincipal] = [...principalDigests];
  return {
    credentialVersion: buildNativeCredentialVersion(input.authMode, input.accountRef, singlePrincipal, profileGrants),
    target: firstTarget,
  };
}

export type FallbackPoolEvaluation =
  | { readonly kind: 'verified'; readonly target: AgyQuotaSampleTarget; readonly credentialVersion: string }
  | { readonly kind: 'error'; readonly target?: AgyQuotaSampleTarget; readonly reason: AgyQuotaUnavailableReason }
  | { readonly kind: 'empty'; readonly target?: AgyQuotaSampleTarget; readonly sawUnlogged: boolean };

function classifyFallbackInspections(input: {
  inspected: ReadonlyArray<{ home: string; result: AgyNativeIdentityInspection }>;
  authMode: SupportedNativeAuthMode;
  usesKeychain: boolean;
  accountRef: string;
  firstTarget?: AgyQuotaSampleTarget;
}): FallbackPoolEvaluation {
  if (input.inspected.some((entry) => entry.result.status === 'unreadable')) {
    return { kind: 'error', target: input.firstTarget, reason: unreadableReasonForAuthMode(input.authMode) };
  }

  let sawUnlogged = false;
  let eligibleTarget: AgyQuotaSampleTarget | undefined;
  const principalDigests = new Set<string>();
  const profileGrants: Array<{ home: string; grantDigest: string }> = [];

  for (const entry of input.inspected) {
    if (entry.result.status === 'not_logged_in') {
      sawUnlogged = true;
      continue;
    }
    if (entry.result.status !== 'verified') continue;
    eligibleTarget ??= { kind: 'native_profile', homePath: entry.home, usesKeychain: input.usesKeychain };
    principalDigests.add(entry.result.digests.principalDigest);
    profileGrants.push({ home: entry.home, grantDigest: entry.result.digests.grantDigest });
  }

  if (profileGrants.length === 0 || !eligibleTarget) {
    return { kind: 'empty', target: input.firstTarget, sawUnlogged };
  }
  if (principalDigests.size !== 1) {
    return { kind: 'error', target: eligibleTarget, reason: 'identity_conflict' };
  }
  const [singlePrincipal] = [...principalDigests];
  return {
    kind: 'verified',
    target: eligibleTarget,
    credentialVersion: buildNativeCredentialVersion(input.authMode, input.accountRef, singlePrincipal, profileGrants),
  };
}

export async function evaluateFallbackNativePool(input: {
  candidates: readonly CatConfig[];
  projectRoot: string;
  accountRef: string;
  authMode: SupportedNativeAuthMode;
  usesKeychain: boolean;
  options?: AgyQuotaOwnerOptions;
}): Promise<FallbackPoolEvaluation> {
  const { uniqueHomes, sawRejected, firstTarget } = collectCandidateHomeStates(
    input.candidates,
    input.projectRoot,
    input.usesKeychain,
  );
  if (sawRejected) {
    return { kind: 'error', target: firstTarget, reason: unreadableReasonForAuthMode(input.authMode) };
  }
  if (uniqueHomes.length === 0) {
    return { kind: 'empty', target: firstTarget, sawUnlogged: false };
  }
  const inspected = await Promise.all(
    uniqueHomes.map(async (home) => ({
      home,
      result: await inspectNativeProfileIdentityDetailed(home, input.authMode, input.options),
    })),
  );
  return classifyFallbackInspections({
    inspected,
    authMode: input.authMode,
    usesKeychain: input.usesKeychain,
    accountRef: input.accountRef,
    firstTarget,
  });
}
