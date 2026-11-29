import { builtinAccountIdForClient, type ClientId } from '@cat-cafe/shared';
import type { CatData } from '@/hooks/useCatData';
import { AccountRequestError } from '../codex-accounts/account-request';
import type { AccountMember, AccountSelection, AgyQuotaUnavailableReason, ProfileItem } from '../hub-accounts.types';
import { builtinClientLabel, googleCloudLabel } from '../hub-accounts.view';
import { accountMessage } from './account-message';
import { accountsCopy } from './accounts.shell-copy';
import { claudeQuotaCopy } from './claude-quota.shell-copy';

function isLocalDirectoryCat(cat: CatData): boolean {
  if (cat.id === 'gpt-pro') return false;
  if (cat.cli) return true;
  if (cat.acp) return true;
  return cat.carrier === 'acp';
}

export function isAgyOAuthAccount(account: ProfileItem): boolean {
  if (account.authType !== 'oauth' || account.googleCloud) return false;
  return Boolean(account.agy || account.clientId === 'google');
}

export function isKimiOAuthAccount(account: ProfileItem): boolean {
  return account.authType === 'oauth' && account.clientId === 'kimi';
}

export function canSwitchAccount(account: ProfileItem): boolean {
  if (account.authType !== 'oauth' || account.googleCloud) return false;
  return ['openai', 'anthropic', 'google'].includes(account.clientId ? account.clientId : '');
}

export function accountProvider(account: ProfileItem, t = accountsCopy.zh): string {
  if (account.agy) return builtinClientLabel('google');
  if (account.authType === 'oauth') return googleCloudLabel(account) ?? builtinClientLabel(account.clientId);
  if (!account.baseUrl)
    return account.clientId ? builtinClientLabel(account.clientId, account.authType) : t.customProvider;
  try {
    const host = new URL(account.baseUrl).hostname;
    const providers: Array<[string, string]> = [
      ['anthropic.com', 'Anthropic'],
      ['openai.com', 'OpenAI'],
      ['googleapis.com', 'Google'],
      ['moonshot.cn', 'Kimi'],
      ['moonshot.ai', 'Kimi'],
      ['minimax.io', 'MiniMax'],
      ['minimaxi.com', 'MiniMax'],
      ['deepseek.com', 'DeepSeek'],
      ['openrouter.ai', 'OpenRouter'],
    ];
    return providers.find(([domain]) => host === domain || host.endsWith(`.${domain}`))?.[1] ?? t.customProvider;
  } catch {
    return t.customProvider;
  }
}
export function accountMembers(account: ProfileItem, cats: CatData[], selection?: AccountSelection): AccountMember[] {
  if (!account.googleCloud && ['openai', 'anthropic', 'google'].includes(account.clientId ?? '') && selection)
    return selection.members.filter((m) => m.accountRef === account.id);
  return cats
    .filter(
      (cat) =>
        isLocalDirectoryCat(cat) &&
        (cat.accountRef ?? builtinAccountIdForClient(cat.clientId as ClientId)) === account.id,
    )
    .map((cat) => ({
      id: cat.id,
      name: cat.nickname || cat.displayName,
      avatar: cat.avatar,
      accountRef: account.id,
      searchText: [cat.name, cat.displayName, cat.nickname, cat.breedDisplayName, cat.id].filter(Boolean).join(' '),
      available: cat.roster?.available !== false,
      bindingMode: cat.accountBindingMode,
    }));
}
export function accountIsSelected(account: ProfileItem, cats: CatData[], selection?: AccountSelection): boolean {
  if (account.googleCloud) return false;
  if (['openai', 'anthropic', 'google'].includes(account.clientId ?? '') && selection)
    return selection.accountRef === account.id;
  const local = cats.filter(
    (cat) => isLocalDirectoryCat(cat) && cat.clientId === account.clientId && cat.roster?.available !== false,
  );
  return (
    local.length > 0 &&
    local.every((cat) => (cat.accountRef ?? builtinAccountIdForClient(cat.clientId as ClientId)) === account.id)
  );
}
/**
 * Actually in use: the confirmed choice while an active member runs on it. The choice itself
 * (accountIsSelected) stays what writers consume and what removal protects.
 */
export function accountIsInUse(account: ProfileItem, cats: CatData[], selection?: AccountSelection): boolean {
  if (!accountIsSelected(account, cats, selection)) return false;
  if (!selection || !['openai', 'anthropic', 'google'].includes(account.clientId ?? '')) return true;
  const active = selection.members.filter((member) => member.available);
  return !active.length || active.some((member) => member.accountRef === account.id);
}
export function accountLoginReady(account: ProfileItem) {
  if (account.agy) {
    if (account.agyQuotaReady === false) return false;
    return account.agyLoginStatus === 'ready' || account.agyLoginStatus === 'refreshable';
  }
  if (isAgyOAuthAccount(account)) return account.agyQuotaReady === true;
  if (isKimiOAuthAccount(account)) return account.kimiLoginReady === true;
  if (account.claude) return account.claudeTokenStatus === 'saved';
  if (account.googleCloud) return false;
  return account.codex ? account.codex.status === 'ready' : account.codexLoginStatus === 'ready';
}
export function accountStatus(account: ProfileItem, t = accountsCopy.zh, language: 'zh' | 'en' = 'zh') {
  if (account.agy) {
    const ready = accountLoginReady(account);
    const notLoggedIn =
      account.agyLoginStatus === 'not_logged_in' ||
      (account.agyQuotaReady === false && account.agyQuotaReason === 'not_logged_in');
    const unreadable =
      account.agyLoginStatus === 'unreadable' || (!ready && !notLoggedIn && account.agyQuotaReady === false);
    return {
      label: ready
        ? language === 'zh'
          ? '登录文件已就绪'
          : 'Login file ready'
        : unreadable
          ? t.unreadable
          : t.notLoggedIn,
      detail:
        language === 'zh'
          ? '由 AGY 在调用时验证身份并自动续期'
          : 'AGY verifies identity and refreshes credentials at launch',
      ready,
    };
  }
  if (account.claude)
    return {
      label:
        account.claudeTokenStatus === 'saved'
          ? t.tokenSaved
          : account.claudeTokenStatus === 'expired'
            ? t.tokenExpired
            : t.tokenMissing,
      detail: t.tokenIdentityUnknown,
      ready: account.claudeTokenStatus === 'saved',
    };
  if (account.authType === 'api_key')
    return { label: account.hasApiKey ? t.keyReady : t.keyMissing, detail: '', ready: false };
  if (account.googleCloud) return { label: t.cliManaged, detail: '', ready: false };
  if (isAgyOAuthAccount(account)) {
    const ready = account.agyQuotaReady === true;
    const notLoggedIn = account.agyQuotaReady === false && account.agyQuotaReason === 'not_logged_in';
    const label = ready
      ? t.loggedIn
      : notLoggedIn
        ? t.notLoggedIn
        : account.agyQuotaReady === false
          ? t.unreadable
          : t.cliManaged;
    const detail =
      account.agyQuotaReady === false && !notLoggedIn
        ? agyQuotaUnavailableReasonText(account, claudeQuotaCopy[language]) || claudeQuotaCopy[language].ownerUnknown
        : '';
    return { label, detail, ready };
  }
  if (isKimiOAuthAccount(account)) {
    const ready = account.kimiLoginReady === true;
    const label = ready ? t.loggedIn : account.kimiLoginReady === false ? t.notLoggedIn : t.unreadable;
    return { label, detail: '', ready };
  }
  if (account.clientId === 'anthropic' && account.builtin) return { label: t.cliManaged, detail: '', ready: false };
  const attempt = account.codex?.attempt;
  const ready = accountLoginReady(account);
  const waiting = ['preparing', 'queued', 'waiting'].includes(attempt?.state ?? '');
  let detail = account.nativeLogin?.identity?.email ?? '';
  if (waiting) detail = attempt?.state === 'waiting' ? t.awaitTerminal : t.preparingLogin;
  else if (attempt?.state === 'review') detail = t.reviewIdentity;
  else if (attempt?.error)
    detail = ready
      ? t.previousLoginFailed(accountMessage(attempt.error, language))
      : accountMessage(attempt.error, language);
  else if (attempt?.state === 'canceled') detail = t.canceledLogin;
  const unreadable =
    account.codexLoginStatus === 'unreadable' ||
    account.codex?.status === 'identity_changed' ||
    (!account.codex && !account.codexLoginStatus);
  return { label: ready ? t.loggedIn : waiting ? t.waiting : unreadable ? t.unreadable : t.notLoggedIn, detail, ready };
}

/** Translate product default names only; notes, emails and tool names remain user data. */
export function accountDisplayName(account: ProfileItem, t = accountsCopy.zh): string {
  if (!account.builtin) return account.displayName;
  if (account.displayName === 'Codex App 登录（本机默认）') return t.codexAppName;
  if (account.displayName === '本机默认登录') return t.nativeName;
  return account.displayName;
}

export function agyQuotaUnavailableReasonText(
  account: Pick<ProfileItem, 'agyQuotaReason' | 'agyLoginStatus'>,
  ct: (typeof claudeQuotaCopy)['zh'],
): string {
  const reason: AgyQuotaUnavailableReason | undefined =
    account.agyQuotaReason ??
    (account.agyLoginStatus === 'not_logged_in'
      ? 'not_logged_in'
      : account.agyLoginStatus === 'unreadable'
        ? 'login_unreadable'
        : undefined);
  switch (reason) {
    case 'not_logged_in':
      return ct.agyReasonNotLoggedIn;
    case 'login_unreadable':
      return ct.agyReasonLoginUnreadable;
    case 'keychain_unavailable':
      return ct.agyReasonKeychainUnavailable;
    case 'identity_conflict':
      return ct.agyReasonIdentityConflict;
    case 'profile_missing':
      return ct.agyReasonProfileMissing;
    case 'unsupported_platform':
      return ct.agyReasonUnsupportedPlatform;
    default:
      return '';
  }
}

export function extractCliQuotaErrorCode(error: unknown): string {
  if (error instanceof AccountRequestError && error.status === 409) return 'agy_quota_credential_changed';
  const msg = error instanceof Error ? error.message : '';
  return msg || 'agy_quota_reading_unavailable';
}

export function classifyCliQuotaErrorCode(code: string, ct: (typeof claudeQuotaCopy)['zh']): string {
  switch (code) {
    case 'agy_quota_credential_changed':
    case 'kimi_quota_credential_changed':
      return ct.changed;
    case 'agy_quota_owner_unknown':
    case 'kimi_quota_owner_unknown':
      return ct.ownerUnknown;
    case 'agy_quota_cli_missing':
      return ct.agyCliMissing;
    case 'agy_quota_auth_required':
      return ct.agyAuthRequired;
    case 'agy_quota_timeout':
      return ct.agyTimeout;
    case 'agy_quota_network_failed':
      return ct.agyNetworkFailed;
    case 'agy_quota_cli_failed':
      return ct.agyCliFailed;
    case 'agy_quota_empty_usage':
      return ct.agyEmptyUsage;
    case 'agy_quota_cwd_unsafe':
      return ct.agyCwdUnsafe;
    default:
      return ct.unavailable;
  }
}

export function classifyCliQuotaError(error: unknown, ct: (typeof claudeQuotaCopy)['zh']): string {
  return classifyCliQuotaErrorCode(extractCliQuotaErrorCode(error), ct);
}
