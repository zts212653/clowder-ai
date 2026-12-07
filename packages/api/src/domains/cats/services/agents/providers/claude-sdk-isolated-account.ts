import { catRegistry } from '@cat-cafe/shared';
import { usesNativeToolConfiguration } from '../../../../../config/cat-account-binding.js';
import { getCatModel } from '../../../../../config/cat-models.js';
import { resolveCatRuntimeAccount } from '../../../../../config/cat-runtime-account.js';
import { captureExecutionEnvironment } from '../invocation/execution-environment.js';
import { extractUserEnvTemplates, resolveEnvMap } from './env-map.js';

/** A fresh isolated turn still uses the registered member's selected account. */
export function resolveClaudeSdkIsolatedAccount(projectRoot: string, catId: string) {
  const config = catRegistry.tryGet(catId)?.config;
  if (config?.clientId !== 'anthropic') throw new Error('claude_sdk_isolated_role_unavailable');
  const account = resolveCatRuntimeAccount(projectRoot, catId, 'anthropic', config);
  if ((!account && !usesNativeToolConfiguration(config)) || (account?.authType === 'api_key' && !account.apiKey))
    throw new Error('claude_sdk_isolated_account_unavailable');
  const model = getCatModel(catId);
  let callbackEnv: Record<string, string> | undefined;
  if (account && !account.syntheticNative) {
    callbackEnv =
      account.authType === 'api_key'
        ? {
            ...resolveEnvMap(
              'anthropic',
              undefined,
              { apiKey: account.apiKey, baseUrl: account.baseUrl, baseModel: model },
              extractUserEnvTemplates(account.envVars ?? {}),
            ),
            CAT_CAFE_ANTHROPIC_PROFILE_MODE: 'api_key',
            CAT_CAFE_ANTHROPIC_MODEL_OVERRIDE: model,
          }
        : { CAT_CAFE_ANTHROPIC_PROFILE_MODE: 'subscription' };
  }
  return {
    accountEnv: captureExecutionEnvironment(config, account, model),
    ...(callbackEnv ? { callbackEnv } : {}),
    ...(account?.claude ? { claudeTokenAccount: true } : {}),
  };
}
