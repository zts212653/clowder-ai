import { builtinAccountIdForClient } from '@cat-cafe/shared';
import type { CatData } from '@/hooks/useCatData';
import type { ProfileItem } from './hub-accounts.types';
import type { HubCatEditorFormState } from './hub-cat-editor.model';

export const MEMBER_SETUP_ACCOUNTS_PATH = '/api/accounts?includeAgyNativeDefault=1';

export function eligibleAgyNativeAccounts(accounts: ProfileItem[]): ProfileItem[] {
  return accounts.filter(
    (account) =>
      account.clientId === 'google' && account.authType === 'oauth' && !Object.keys(account.envVars ?? {}).length,
  );
}

export function defaultAgyNativeAccountRef(accounts: ProfileItem[]): string {
  const eligible = eligibleAgyNativeAccounts(accounts);
  const builtin = builtinAccountIdForClient('google');
  return (eligible.find((account) => account.id === builtin) ?? eligible[0])?.id ?? '';
}

export function restoreAgyNativeCreationBinding(form: HubCatEditorFormState, accounts: ProfileItem[]) {
  if (!usesAgyNative(form)) return form;
  const hasIsolatedBinding =
    form.accountRef || form.agyHomeRoot?.trim() || (form.agyProfileId?.trim() && form.agyProfileId !== form.catId);
  if (form.agyLoginMode === 'local' || (!form.agyLoginMode && !hasIsolatedBinding)) {
    if (form.agyLoginMode === 'local' && form.configurationSource === 'native_tool' && !form.accountRef) return form;
    return { ...form, agyLoginMode: 'local' as const, configurationSource: 'native_tool' as const, accountRef: '' };
  }
  if (form.configurationSource === 'managed_account' && form.accountRef) return form;
  return {
    ...form,
    configurationSource: 'managed_account' as const,
    accountRef: form.accountRef || defaultAgyNativeAccountRef(accounts),
  };
}

export function agyNativeCreationIssue(form: HubCatEditorFormState, accounts: ProfileItem[]): string | undefined {
  if (!usesAgyNative(form)) return;
  if (
    form.agyLoginMode !== 'local' &&
    (form.configurationSource !== 'managed_account' ||
      !eligibleAgyNativeAccounts(accounts).some((a) => a.id === form.accountRef))
  ) {
    return '请为 AGY Native 选择可用的 Google OAuth 连接。';
  }
  try {
    buildAgyProfilePatch(form);
  } catch (error) {
    return error instanceof Error ? error.message : 'AGY Native Profile 配置无效。';
  }
}

export function usesAgyNative(form: Pick<HubCatEditorFormState, 'clientId' | 'carrier' | 'agyNativeEnabled'>) {
  return form.clientId === 'google' && form.carrier !== 'acp' && form.agyNativeEnabled === true;
}

export function usesAgyAcp(form: Pick<HubCatEditorFormState, 'clientId' | 'carrier' | 'agyAcpEnabled'>) {
  return form.clientId === 'google' && form.carrier === 'acp' && form.agyAcpEnabled === true;
}

function isAbsolutePath(value: string): boolean {
  return value.startsWith('/') || /^[A-Za-z]:[\\/]/.test(value) || value.startsWith('\\\\');
}

export function buildAgyProfilePatch(
  form: HubCatEditorFormState,
  cat?: CatData | null,
  accountAuthType?: 'oauth' | 'api_key' | null,
): Record<string, unknown> {
  const acp = usesAgyAcp(form);
  if (!usesAgyNative(form) && !acp)
    return cat?.agyProfile?.carrier === 'native' || cat?.agyProfile?.carrier === 'acp' ? { agyProfile: null } : {};
  if (accountAuthType === 'api_key') throw new Error('AGY Native 需要隔离 Profile 中已登录的个人 OAuth');
  const localLogin = !acp && form.agyLoginMode === 'local';
  const profileId = (localLogin ? form.catId : form.agyProfileId || form.catId).trim();
  if (!/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,79}$/.test(profileId)) throw new Error('隔离 Profile ID 格式无效');
  const model = form.defaultModel.trim();
  if (!/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/.test(model))
    throw new Error('AGY Native 模型需填写实际模型 ID，例如 gemini-4-neon-xhigh');
  const homeRoot = localLogin ? undefined : form.agyHomeRoot?.trim();
  if (homeRoot && !isAbsolutePath(homeRoot)) {
    throw new Error('Profile 根目录必须使用绝对路径');
  }
  const previous = cat?.agyProfile;
  // Only a retained ACP profile can reuse its legacy snapshot recovery approvals.
  const trustedWorkspaces =
    acp &&
    previous?.carrier === 'acp' &&
    (previous.profileId ?? cat?.id) === profileId &&
    previous.homeRoot === (homeRoot || undefined)
      ? previous.trustedWorkspaces
      : undefined;
  return {
    agyProfile: {
      enabled: form.agyProfileEnabled ?? true,
      carrier: acp ? 'acp' : 'native',
      ...(localLogin ? { loginMode: 'local' } : {}),
      profileId,
      ...(homeRoot ? { homeRoot } : {}),
      model,
      autoApprove: form.agyAutoApprove === true,
      ...(trustedWorkspaces ? { trustedWorkspaces } : {}),
    },
  };
}
