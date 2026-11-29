import { createHash } from 'node:crypto';
import { builtinAccountIdForClient, type CatCafeConfig, type CatConfig } from '@cat-cafe/shared';
import { resolveByAccountRef, validateRuntimeProviderBinding } from './account-resolver.js';
import { inspectAgyLogin } from './agy-account.js';
import {
  inspectNativeProfileIdentityDetailed,
  resolveCandidateProfileHome,
  unreadableReasonForAuthMode,
} from './agy-native-profile-owner.js';
import {
  type AgyQuotaOwnerOptions,
  type AgyQuotaUnavailableReason,
  resolveNativeProfileAuthMode,
} from './agy-quota-identity.js';
import { toAllCatConfigs } from './cat-config-loader.js';
import type { CodexBindingSelection } from './codex-account-binding.js';
import { isLocalAccountMember, readLocalAccountSelection } from './local-account-selection.js';

/**
 * The builtin login has no account file: every member launches on the login in its own profile
 * keychain (prepareAgyNativeKeychain). Check the logins of the members switching in, naming the ones
 * that would fail, and that they are the same Google account as the members already on the login.
 */
async function assertBuiltinLoginReady(
  root: string,
  switching: CatConfig[],
  staying: CatConfig[],
  options?: AgyQuotaOwnerOptions,
) {
  if (!switching.length) return;
  const fail = (reason: AgyQuotaUnavailableReason, cats: CatConfig[]) => {
    throw new Error(`agy_default_login_${reason}: ${cats.map((cat) => cat.nickname || cat.displayName).join(', ')}`);
  };
  const authMode = resolveNativeProfileAuthMode(options?.platform, options?.env);
  if (authMode === 'unsupported') return fail('unsupported_platform', switching);
  const problems = new Map<AgyQuotaUnavailableReason, CatConfig[]>();
  const report = (reason: AgyQuotaUnavailableReason, cats: CatConfig[]) =>
    problems.set(reason, [...(problems.get(reason) ?? []), ...cats]);
  const homes = new Map<string, CatConfig[]>();
  for (const cat of [...switching, ...staying]) {
    const home = resolveCandidateProfileHome(cat, root);
    if (home.kind === 'resolved') homes.set(home.homePath, [...(homes.get(home.homePath) ?? []), cat]);
    else if (switching.includes(cat))
      report(home.kind === 'rejected' ? unreadableReasonForAuthMode(authMode) : 'profile_missing', [cat]);
  }
  // A login already broken for staying members is not this switch's to fix; only switching members block.
  const principals = new Set<string>();
  const signedIn: CatConfig[] = [];
  for (const [home, cats] of homes) {
    const login = await inspectNativeProfileIdentityDetailed(home, authMode, options);
    if (login.status === 'verified') {
      principals.add(login.digests.principalDigest);
      signedIn.push(...cats);
    } else
      report(
        login.status === 'not_logged_in' ? 'not_logged_in' : unreadableReasonForAuthMode(authMode),
        cats.filter((cat) => switching.includes(cat)),
      );
  }
  for (const [reason, cats] of problems) if (cats.length) fail(reason, cats);
  if (principals.size > 1)
    fail(
      'identity_conflict',
      [...switching, ...staying].filter((cat) => signedIn.includes(cat)),
    );
}

/** Reuse F320 preview/commit. Native members take a bound file login, or the builtin profile-keychain login. */
export async function planAgyAccountBinding(
  root: string,
  catalog: CatCafeConfig,
  selection: CodexBindingSelection,
  options?: AgyQuotaOwnerOptions,
) {
  const cats = toAllCatConfigs(catalog);
  const previous = readLocalAccountSelection(catalog, 'google');
  const local = (id: string) =>
    !!cats[id] &&
    isLocalAccountMember(cats[id], 'google') &&
    cats[id].agyProfile?.carrier === 'native' &&
    cats[id].carrier !== 'acp';
  if (selection.scope !== 'local' && (!selection.catId || !local(selection.catId)))
    throw new Error('AGY Native member required');
  const account = resolveByAccountRef(root, selection.accountRef);
  const builtin =
    account?.id === (builtinAccountIdForClient('google') ?? 'gemini') &&
    !account.agy &&
    !account.baseUrl &&
    !Object.keys(account.envVars ?? {}).length;
  if ((!account?.agy && !builtin) || account?.client !== 'google' || account.authType !== 'oauth')
    throw new Error('AGY personal OAuth account required');
  if (account.agy) {
    const status = await inspectAgyLogin(account.agy.credentialHome);
    if (status !== 'ready' && status !== 'refreshable')
      throw new Error('AGY 账号未登录或登录文件读不到，请先完成官方登录');
  }
  const active = (id: string) => catalog.version !== 2 || catalog.roster[id]?.available !== false;
  const family = (id: string) =>
    catalog.version === 2 ? (catalog.roster[id]?.family ?? cats[id].breedId) : cats[id].breedId;
  const follows = (id: string) => previous.members.find((member) => member.id === id)?.bindingMode === 'follow';
  const targets = Object.keys(cats)
    .filter(
      (id) =>
        local(id) &&
        (selection.scope === 'local'
          ? active(id) && (selection.includeOverrides || follows(id))
          : selection.scope === 'cat'
            ? id === selection.catId
            : family(id) === family(selection.catId ?? '')),
    )
    .sort();
  for (const id of targets) {
    const error = validateRuntimeProviderBinding('google', account, cats[id].defaultModel);
    if (error) throw new Error(error);
  }
  if (builtin)
    await assertBuiltinLoginReady(
      root,
      targets.map((id) => cats[id]),
      Object.keys(cats)
        .filter(
          (id) =>
            local(id) && active(id) && !targets.includes(id) && (cats[id].accountRef ?? account.id) === account.id,
        )
        .sort()
        .map((id) => cats[id]),
      options,
    );
  return {
    previewToken: createHash('sha256').update(JSON.stringify({ catalog, selection, targets, account })).digest('hex'),
    accountRef: account.id,
    nextRequestOnly: true,
    identityVerified: false,
    selectionState: previous.state,
    targets: targets.map((id) => ({
      catId: id,
      name: cats[id].nickname || cats[id].displayName,
      previousAccountRef: cats[id].accountRef ?? 'gemini',
    })),
    exceptions:
      selection.scope === 'local'
        ? previous.members
            .filter((member) => member.available && !targets.includes(member.id))
            .map((member) => ({ catId: member.id, name: member.name, previousAccountRef: member.accountRef }))
        : [],
  };
}
