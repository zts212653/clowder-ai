import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type AccountQuotaObservation, accountQuotaOwnerMatches, type CodexManagedAccount } from '@cat-cafe/shared';
import { type RuntimeProviderProfile, resolveByAccountRef } from '../config/account-resolver.js';
import { readAccountStoreSnapshot } from '../config/account-store-snapshot.js';
import { writeCatalogAccount } from '../config/catalog-accounts.js';
import {
  codexIdentityFromAuth,
  codexManagedStatus,
  readCodexAccountIdentity,
  sameCodexIdentity,
} from '../config/codex-account-identity.js';
import { resolveCodexAccountLaunch } from '../config/codex-account-launch.js';
import { renewCodexQuotaLogin } from '../config/codex-quota-renewal.js';
import { readNativeCodexQuota, writeNativeCodexQuota } from '../config/native-codex-quota.js';
import { officialQuotaFailure, projectQuotaRenewal, quotaCredentialVersion } from './accounts-quota-feedback.js';
import { readCodexWhamUsage } from './codex-quota-fetch.js';
import { type CodexQuotaAccess, readCodexQuotaViaAdapter } from './codex-quota-worker.js';
import { parseCodexWhamUsageResponse } from './quota.js';

export class QuotaCredentialChanged extends Error {}

function readQuotaCredential(home: string) {
  let raw: string;
  try {
    raw = readFileSync(join(home, 'auth.json'), 'utf8');
  } catch {
    throw new Error('login_required');
  }
  if (raw.length > 262144) throw new Error('credentials_invalid');
  let auth: { tokens?: { access_token?: string; account_id?: string } } | undefined;
  try {
    auth = JSON.parse(raw);
  } catch {
    throw new Error('credentials_invalid');
  }
  const tokens = auth?.tokens;
  if (
    typeof tokens?.access_token !== 'string' ||
    !tokens.access_token ||
    typeof tokens.account_id !== 'string' ||
    !tokens.account_id
  )
    throw new Error('login_required');
  return {
    accessToken: tokens.access_token,
    accountId: tokens.account_id,
    credentialVersion: quotaCredentialVersion(tokens.access_token),
    identity: codexIdentityFromAuth(raw),
    secrets: Object.values(auth?.tokens ?? {}).filter((value): value is string => typeof value === 'string' && !!value),
  };
}

function quotaAccountRevision(
  profile: RuntimeProviderProfile,
  home: string,
  auth: ReturnType<typeof readQuotaCredential>,
) {
  return createHash('sha256')
    .update(
      JSON.stringify([
        profile.id,
        profile.client,
        profile.authType,
        profile.accountOwnerRoot,
        profile.syntheticNative,
        profile.nativeSourceRevision,
        profile.codex?.prepared,
        profile.codex?.identity?.userId,
        profile.codex?.identity?.workspaceId,
        home,
        auth.accountId,
        auth.identity?.userId,
        auth.identity?.workspaceId,
      ]),
    )
    .digest('hex');
}

function managedQuotaOwnerUnchanged(
  requested: CodexManagedAccount,
  current: CodexManagedAccount | undefined,
  wasReady: boolean,
): boolean {
  if (!current || current.credentialHome !== requested.credentialHome) return false;
  if ((requested.identity || current.identity) && !sameCodexIdentity(requested.identity, current.identity))
    return false;
  return !wasReady || sameCodexIdentity(requested.identity, readCodexAccountIdentity(requested.credentialHome));
}

/** Official usage GET; only an explicit expired-login retry can request native diagnostics. */
export async function queryAccountQuota(
  root: string,
  profileId: string,
  fetcher: typeof fetch | undefined,
  automaticVersion?: string,
  renewExpired = false,
  renewer: typeof renewCodexQuotaLogin = renewCodexQuotaLogin,
  quotaAccess?: CodexQuotaAccess,
) {
  const profile = resolveByAccountRef(root, profileId);
  if (!profile || profile.client !== 'openai') throw new Error('Codex account not found');
  const native =
    profileId === 'codex' && profile.syntheticNative ? resolveCodexAccountLaunch(profile, { cwd: root }) : undefined;
  const nativeIdentity = native ? readCodexAccountIdentity(native.credentialHome) : undefined;
  const previousAttempt = native
    ? readNativeCodexQuota(root, native.credentialHome, nativeIdentity)
    : readAccountStoreSnapshot(root).resolve(profileId).account?.quota;
  const expired =
    previousAttempt?.failure?.kind === 'renewal_required' || /登录凭据已过期/.test(previousAttempt?.error ?? '');
  const homeForRenewal =
    renewExpired && expired ? resolveCodexAccountLaunch(profile, { cwd: root }).credentialHome : undefined;
  if (renewExpired && expired && !projectQuotaRenewal(previousAttempt, homeForRenewal)?.renewedCredentialVersion) {
    try {
      await renewer(profile, root);
    } catch (error) {
      if (error instanceof Error && error.message === 'quota_renewal_identity_changed')
        throw new QuotaCredentialChanged();
      // A failed diagnostic does not become a fabricated quota result; query the official endpoint next.
    }
  }
  let requestedIdentity = profile.codex?.identity ?? nativeIdentity;
  let credentialHome: string | undefined = native?.credentialHome;
  const wasReady = !!profile.codex && codexManagedStatus(profile.codex) === 'ready';
  let observation: AccountQuotaObservation;
  let credentialVersion: string | undefined;
  let failure: AccountQuotaObservation['failure'];
  let assertCurrentCredential: (() => void) | undefined;
  if (profile.authType === 'api_key')
    observation = {
      observedAt: Date.now(),
      source: 'codex_official_readonly',
      status: 'unsupported',
      items: [],
      error: 'API 账号请在服务商账单页查看余额',
    };
  else {
    try {
      if (profile.codex && codexManagedStatus(profile.codex) !== 'ready') throw new Error('login_required');
      const home = resolveCodexAccountLaunch(profile, { cwd: root }).credentialHome;
      credentialHome = home;
      const auth = readQuotaCredential(home);
      if (profile.codex && !sameCodexIdentity(profile.codex.identity, auth.identity)) throw new Error('login_required');
      credentialVersion = auth.credentialVersion;
      if (!profile.codex) requestedIdentity = auth.identity;
      if (automaticVersion) {
        if (automaticVersion !== credentialVersion) throw new QuotaCredentialChanged();
        const cached = native
          ? readNativeCodexQuota(root, home, requestedIdentity)
          : readAccountStoreSnapshot(root).resolve(profileId).account?.quota;
        if (
          cached?.credentialVersion === automaticVersion &&
          (!requestedIdentity || accountQuotaOwnerMatches(cached, profileId, requestedIdentity))
        )
          return { accountRef: profileId, quota: cached };
      }
      const read = (signal: AbortSignal) => readCodexWhamUsage(auth, signal, fetcher);
      let observedAt: number;
      let items: AccountQuotaObservation['items'];
      if (quotaAccess) {
        const accountRevision = quotaAccountRevision(profile, home, auth);
        const assertCurrent = () => {
          const currentProfile = resolveByAccountRef(root, profileId);
          if (!currentProfile || currentProfile.client !== 'openai' || currentProfile.authType !== 'oauth')
            throw new QuotaCredentialChanged();
          const currentHome = resolveCodexAccountLaunch(currentProfile, { cwd: root }).credentialHome;
          let currentAuth: ReturnType<typeof readQuotaCredential>;
          try {
            currentAuth = readQuotaCredential(currentHome);
          } catch {
            throw new QuotaCredentialChanged();
          }
          if (
            currentAuth.credentialVersion !== auth.credentialVersion ||
            quotaAccountRevision(currentProfile, currentHome, currentAuth) !== accountRevision
          )
            throw new QuotaCredentialChanged();
        };
        assertCurrentCredential = assertCurrent;
        ({ observedAt, items } = await readCodexQuotaViaAdapter({
          access: quotaAccess,
          account: { projectRoot: root, accountRef: profileId, accountRevision, credentialVersion },
          read,
          assertCurrent,
          secrets: auth.secrets,
          onFailure: (reason) => {
            failure = reason;
          },
        }));
      } else {
        // Embedders can inject an offline fetch fixture. Production uses the registered Worker.
        if (!fetcher) throw new Error('codex_quota_adapter_unavailable');
        const response = await read(AbortSignal.timeout(8000));
        if (!response.ok) {
          failure = await officialQuotaFailure(response, auth.secrets);
          throw new Error(failure.kind);
        }
        items = parseCodexWhamUsageResponse(
          (await response.json()) as Parameters<typeof parseCodexWhamUsageResponse>[0],
          response.headers,
        );
        observedAt = Date.now();
      }
      if (!items.length) throw new Error('quota_unavailable');
      observation = {
        observedAt,
        source: 'codex_official_readonly',
        status: 'ok',
        items,
        credentialVersion,
      };
    } catch (error) {
      if (error instanceof QuotaCredentialChanged) throw error;
      observation = {
        observedAt: Date.now(),
        source: 'codex_official_readonly',
        status: 'unavailable',
        items: [],
        credentialVersion,
        failure: failure ?? {
          kind: /login_required|credentials_invalid/.test(String(error)) ? 'signin_required' : 'service_unreachable',
        },
        error:
          failure?.kind === 'renewal_required'
            ? '登录凭据已过期，请让官方 Codex 完成续期后再查询'
            : failure?.kind === 'signin_required' || /login_required|credentials_invalid/.test(String(error))
              ? '请先完成此账号的官方登录'
              : '暂时无法查询此账号额度，请重试',
      };
    }
  }
  assertCurrentCredential?.();
  const current = readAccountStoreSnapshot(root).resolve(profileId).account;
  // The same ref may now name another principal. Reject late results before synchronous write.
  if (native) {
    const resolved = resolveByAccountRef(root, profileId);
    const currentIdentity = readCodexAccountIdentity(native.credentialHome);
    if (
      !resolved?.syntheticNative ||
      resolveCodexAccountLaunch(resolved, { cwd: root }).credentialHome !== native.credentialHome ||
      (requestedIdentity ? !sameCodexIdentity(requestedIdentity, currentIdentity) : !!currentIdentity)
    )
      throw new QuotaCredentialChanged();
  } else if (!current || (profile.codex && !managedQuotaOwnerUnchanged(profile.codex, current.codex, wasReady)))
    throw new QuotaCredentialChanged();
  if (!native && !profile.codex && credentialHome) {
    const resolved = resolveByAccountRef(root, profileId);
    if (
      !resolved ||
      resolveCodexAccountLaunch(resolved, { cwd: root }).credentialHome !== credentialHome ||
      (requestedIdentity && !sameCodexIdentity(requestedIdentity, readCodexAccountIdentity(credentialHome)))
    )
      throw new QuotaCredentialChanged();
  }
  if (requestedIdentity)
    observation = {
      ...observation,
      owner: {
        accountRef: profileId,
        userId: requestedIdentity.userId,
        workspaceId: requestedIdentity.workspaceId,
      },
    };
  const previous = native ? previousAttempt : current?.quota;
  const sameOwner = requestedIdentity
    ? accountQuotaOwnerMatches(previous, profileId, requestedIdentity)
    : !!credentialVersion && previous?.credentialVersion === credentialVersion;
  if (observation.status === 'unavailable' && previous && sameOwner && (!profile.codex || wasReady)) {
    const lastSuccess =
      previous.status === 'ok' ? { observedAt: previous.observedAt, items: previous.items } : previous.lastSuccess;
    if (lastSuccess) observation = { ...observation, lastSuccess };
  }
  // Preserve a concurrently changed note/attempt, without recreating a deleted account.
  if (native) writeNativeCodexQuota(root, native.credentialHome, observation);
  else writeCatalogAccount(root, profileId, { ...current!, quota: observation });
  return { accountRef: profileId, quota: observation };
}
