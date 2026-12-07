import { catRegistry } from '@cat-cafe/shared';
import { validateRuntimeProviderBinding } from '../../../../../config/account-resolver.js';
import { resolveCatRuntimeAccount } from '../../../../../config/cat-runtime-account.js';
import { captureExecutionEnvironment } from '../invocation/execution-environment.js';
import { extractUserEnvTemplates, resolveEnvMap } from './env-map.js';

/** Admit only the registered member's resolved account, with no CLI login probe. */
export function resolveClaudeSdkIsolatedAccount(projectRoot: string, catId: string, model: string) {
  try {
    const config = catRegistry.tryGet(catId)?.config;
    if (config?.clientId !== 'anthropic') return undefined;
    const account = resolveCatRuntimeAccount(projectRoot, catId, 'anthropic', config);
    if (!account || validateRuntimeProviderBinding('anthropic', account, model)) return undefined;
    if (account.authType === 'api_key' ? !account.apiKey?.trim() : !account.claude) return undefined;

    const accountEnv = captureExecutionEnvironment(config, account, model);
    const callbackEnv: Record<string, string> =
      account.authType === 'api_key'
        ? {
            ...resolveEnvMap(
              'anthropic',
              undefined,
              { apiKey: account.apiKey, baseUrl: account.baseUrl, baseModel: model },
              extractUserEnvTemplates(account.envVars),
            ),
            CAT_CAFE_ANTHROPIC_PROFILE_MODE: 'api_key',
            CAT_CAFE_ANTHROPIC_MODEL_OVERRIDE: model,
          }
        : { CAT_CAFE_ANTHROPIC_PROFILE_MODE: 'subscription' };
    // The launcher applies accountEnv last, so validate its actual endpoint too.
    const launchBaseUrl = accountEnv.ANTHROPIC_BASE_URL ?? callbackEnv.ANTHROPIC_BASE_URL;
    if (
      account.authType === 'api_key' &&
      launchBaseUrl !== undefined &&
      validateRuntimeProviderBinding('anthropic', { ...account, baseUrl: launchBaseUrl }, model)
    )
      return undefined;
    return { accountEnv, callbackEnv, claudeTokenAccount: Boolean(account.claude) };
  } catch {
    // Invalid account metadata, credentials or templates cannot admit an isolated turn.
    return undefined;
  }
}
