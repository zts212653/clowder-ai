import { hasSupportedEnvTemplate, resolveEnvMap } from '../domains/cats/services/agents/providers/env-map.js';
import type { RuntimeProviderProfile } from './account-resolver.js';
import { officialProviderFamily } from './provider-credential-policy.js';
import { PROVIDER_BASE_URLS, parseProviderBaseUrl } from './provider-endpoint.js';

/** Protocol/client compatibility does not make a gateway model an official Claude model. */
type ClaudeAccountEndpoint = Pick<RuntimeProviderProfile, 'baseUrl' | 'claude' | 'envVars' | 'authType'>;

/** Match the existing account-env precedence; no credentials are needed to classify an endpoint. */
export function claudeAccountEndpoint(profile: ClaudeAccountEndpoint, model?: string | null): string {
  const baseUrl = profile.baseUrl ?? PROVIDER_BASE_URLS.anthropic;
  if (profile.claude) return PROVIDER_BASE_URLS.anthropic;
  if (profile.authType !== 'api_key') return baseUrl;
  const literal = profile.envVars?.ANTHROPIC_BASE_URL;
  if (literal !== undefined && !hasSupportedEnvTemplate(literal)) return literal.trim() || PROVIDER_BASE_URLS.anthropic;
  const env = resolveEnvMap('anthropic', undefined, { baseUrl, baseModel: model ?? undefined }, profile.envVars);
  return env.ANTHROPIC_BASE_URL?.trim() || baseUrl;
}

export function isOfficialClaudeAccount(profile: ClaudeAccountEndpoint, model?: string | null): boolean {
  if (profile.claude) return true;
  return officialProviderFamily(parseProviderBaseUrl(claudeAccountEndpoint(profile, model)).hostname) === 'anthropic';
}

export function claudeModelAccountError(profile: RuntimeProviderProfile, model?: string | null): string | null {
  // No version list: future native model names and CLI aliases keep working. A
  // provider/model namespace is passed literally by Claude, not mapped by this account.
  return model?.includes('/') && isOfficialClaudeAccount(profile, model)
    ? 'claude_model_requires_gateway_account'
    : null;
}
