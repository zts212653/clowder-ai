import type { CatConfig } from '@cat-cafe/shared';
import { resolveByAccountRef, validateRuntimeProviderBinding } from '../../../../config/account-resolver.js';
import { resolveBoundAccountRefForCat } from '../../../../config/cat-account-binding.js';
import { parseProviderBaseUrl } from '../../../../config/provider-endpoint.js';

export function resolveIsolatedTextAccount(
  projectRoot: string,
  role: CatConfig,
  protocol: string,
  readAccount = resolveByAccountRef,
) {
  const accountRef = resolveBoundAccountRefForCat(projectRoot, role.id, role);
  if (!accountRef) return;
  const account = readAccount(projectRoot, accountRef);
  if (
    !account ||
    account.syntheticNative ||
    account.authType !== 'api_key' ||
    account.protocol !== protocol ||
    !account.apiKey?.trim()
  )
    return;
  const configuredModel = role.defaultModel?.trim();
  if (!configuredModel) return;
  const model = account.modelAliases?.[configuredModel]?.trim() || configuredModel;
  if (
    (account.models?.length && !account.models.includes(configuredModel) && !account.models.includes(model)) ||
    validateRuntimeProviderBinding(role.clientId, account, model)
  )
    return;
  if (account.baseUrl) {
    const url = parseProviderBaseUrl(account.baseUrl);
    if (url.search || url.hash) return;
    if (url.protocol !== 'https:' && !['127.0.0.1', 'localhost', '[::1]'].includes(url.hostname)) return;
  }
  return Object.freeze({ apiKey: account.apiKey.trim(), baseUrl: account.baseUrl, model });
}
