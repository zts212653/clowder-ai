/**
 * F136 Phase 4b — Unified account resolver
 *
 * Single resolution path: accounts (cat-catalog.json) + credentials (credentials.json).
 * Outputs RuntimeProviderProfile for backward-compatible consumption.
 */
import { resolve } from 'node:path';
import {
  type AccountConfig,
  type AccountProtocol,
  BUILTIN_ACCOUNT_CLIENT_FOR_ID,
  type BuiltinAccountClient,
  builtinAccountFamilyForClient,
  builtinAccountFamilyForRef,
  builtinAccountIdForClient,
  type ClientId,
  type CodexManagedAccount,
  type CredentialEntry,
  legacyAccountFamilyForRef,
  protocolForClient,
} from '@cat-cafe/shared';
import { readAccountSnapshot, readAccountStoreSnapshot } from './account-store-snapshot.js';
import { claudeAccountEndpoint, claudeModelAccountError } from './claude-account-compatibility.js';
import { claudeTokenEnvironment } from './claude-token-account.js';
import { codexManagedStatus } from './codex-account-identity.js';
import {
  assertProviderCredentialDestination,
  officialProviderFamily,
  profileFamilyIdentity,
} from './provider-credential-policy.js';
import { buildProviderEndpoint } from './provider-endpoint.js';

// ── Types surviving from provider-profiles.types.ts (F136 Phase 4d) ──
export { type BuiltinAccountClient, builtinAccountIdForClient } from '@cat-cafe/shared';
export type ProviderProfileKind = 'builtin' | 'api_key' | 'oauth';

export interface RuntimeProviderProfile {
  id: string;
  /** Resolver-owned catalog context, independent of the later execution cwd. */
  readonly accountOwnerRoot?: string;
  displayName?: string;
  codex?: CodexManagedAccount;
  claude?: AccountConfig['claude'];
  agy?: AccountConfig['agy'];
  authType: 'oauth' | 'api_key';
  kind?: ProviderProfileKind;
  /** Fresh-install CLI-owned identity; its active provider is selected by the CLI config. */
  syntheticNative?: boolean;
  /** Native carrier configuration revision; credentials remain in their owning store. */
  nativeSourceRevision?: string;
  client?: BuiltinAccountClient;
  /** Preserve explicit non-family identities (e.g. ACP), which must not fall back to an ID alias. */
  persistedClientId?: string;
  protocol?: AccountProtocol;
  baseUrl?: string;
  apiKey?: string;
  models?: string[];
  modelAliases?: Record<string, string>;
  /** F171: User-defined env vars for agent subprocess injection. */
  envVars?: Record<string, string>;
}

export interface AnthropicRuntimeProfile {
  id: string;
  mode: 'subscription' | 'api_key';
  baseUrl?: string;
  apiKey?: string;
}

/** Map ClientId to BuiltinAccountClient (null for clients without builtin accounts). */
export function resolveBuiltinClientForProvider(provider: ClientId): BuiltinAccountClient | null {
  return builtinAccountFamilyForClient(provider);
}

/**
 * Whether a provider's CLI must spawn with a concrete, validated thread workspace (cwd).
 *
 * OpenCode resolves project files relative to its working directory and — unlike
 * Claude/Codex — has no silent fallback: without a validated workspace it inherits the
 * runtime cwd and goes project-blind (clowder-ai#1000). Returning true makes the
 * invocation layer fail loud instead of silently inheriting the runtime cwd.
 *
 * Provider-level capability (not a per-variant config field): this is a CLI trait, not
 * per-cat data — every OpenCode variant needs it, and a second workspace-strict CLI only
 * adds one branch here, keeping the invocation layer a pure reader (no hardcoded check).
 */
export function providerRequiresThreadWorkspace(provider: ClientId | undefined): boolean {
  return provider === 'opencode';
}

export function resolveAnthropicRuntimeProfile(
  projectRoot: string,
  preferredAccountRef?: string,
): AnthropicRuntimeProfile {
  // Deterministic binding: use explicit ref or well-known builtin.
  // Never walk the discovery chain — prevents installer-* credential hijack (502 regression).
  const accountRef = preferredAccountRef ?? builtinAccountIdForClient('anthropic') ?? 'claude';
  const runtime = resolveForClient(projectRoot, 'anthropic', accountRef);
  if (runtime?.apiKey) {
    assertProviderCredentialDestination(
      runtime,
      'anthropic',
      buildProviderEndpoint({ protocol: 'anthropic', baseUrl: runtime.baseUrl }),
    );
    return {
      id: runtime.id,
      mode: runtime.authType === 'oauth' ? 'subscription' : 'api_key',
      ...(runtime.baseUrl ? { baseUrl: runtime.baseUrl } : {}),
      apiKey: runtime.apiKey,
    };
  }
  // Controlled fallback for installer-only setups (self-hosted, no Anthropic OAuth builtin):
  // Only when no explicit preferredAccountRef AND no Anthropic builtin alias exists in catalog.
  // Checks all known aliases (claude, builtin_anthropic) — not just the default accountRef.
  // Single deterministic ref — NOT the discovery chain.
  if (!preferredAccountRef) {
    const store = readAccountStoreSnapshot(projectRoot);
    // Healthy-only catalog projections cannot distinguish rejected aliases from absence.
    // Adjudicate an existing builtin before deciding installer fallback is eligible.
    const hasRealAnthropicBuiltin = Object.entries(BUILTIN_ACCOUNT_CLIENT_FOR_ID).some(
      ([id, info]) => info === 'anthropic' && store.refs.includes(id) && store.resolve(id).account !== undefined,
    );
    if (!hasRealAnthropicBuiltin) {
      const installer = resolveForClient(projectRoot, 'anthropic', 'installer-anthropic');
      if (installer?.apiKey) {
        assertProviderCredentialDestination(
          installer,
          'anthropic',
          buildProviderEndpoint({ protocol: 'anthropic', baseUrl: installer.baseUrl }),
        );
        return {
          id: installer.id,
          mode: 'api_key',
          ...(installer.baseUrl ? { baseUrl: installer.baseUrl } : {}),
          apiKey: installer.apiKey,
        };
      }
    }
  }
  return { id: runtime?.id ?? 'builtin_anthropic', mode: 'subscription' };
}

// Known builtin OAuth account refs — both legacy names and new naming convention.
// clowder-ai#340: protocol is derived from client identity, no longer stored on accounts.
function isOfficialGoogleHostname(hostname: string): boolean {
  return officialProviderFamily(hostname) === 'google';
}

function parseHostname(baseUrl: string): string | null {
  try {
    return new URL(baseUrl).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/**
 * Resolve a single accountRef to RuntimeProviderProfile.
 * Falls back to a synthetic builtin profile for known OAuth refs
 * that haven't been migrated to the catalog yet (fresh installs).
 */
export function resolveByAccountRef(projectRoot: string, accountRef: string): RuntimeProviderProfile | null {
  const snapshot = readAccountSnapshot(projectRoot, accountRef);
  if (snapshot.account) return accountToRuntimeProfile(accountRef, snapshot.account, snapshot.credential, projectRoot);

  // Synthetic builtin profile for known OAuth refs
  const builtinClient = builtinAccountFamilyForRef(accountRef);
  const builtinProtocol = builtinClient ? protocolForClient(builtinClient) : null;
  if (builtinClient) {
    const envKeys =
      builtinClient === 'anthropic'
        ? ['ANTHROPIC_API_KEY']
        : builtinClient === 'openai'
          ? ['OPENAI_API_KEY']
          : builtinClient === 'google'
            ? ['GOOGLE_API_KEY', 'GEMINI_API_KEY']
            : builtinClient === 'kimi'
              ? ['MOONSHOT_API_KEY']
              : builtinClient === 'opencode'
                ? ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GOOGLE_API_KEY', 'GEMINI_API_KEY', 'MOONSHOT_API_KEY']
                : [];
    const apiKey = envKeys.map((key) => process.env[key]?.trim()).find((value) => value);
    const baseUrl =
      builtinClient === 'anthropic'
        ? process.env.ANTHROPIC_BASE_URL?.trim()
        : builtinClient === 'openai'
          ? (process.env.OPENAI_BASE_URL ?? process.env.OPENAI_API_BASE)?.trim()
          : builtinClient === 'google'
            ? process.env.GEMINI_BASE_URL?.trim()
            : builtinClient === 'kimi'
              ? (process.env.CAT_CAFE_KIMI_BASE_URL ?? process.env.KIMI_BASE_URL)?.trim()
              : builtinClient === 'opencode'
                ? (process.env.CAT_CAFE_OC_BASE_URL ?? process.env.OPENCODE_BASE_URL)?.trim()
                : undefined;
    if (apiKey) {
      return {
        id: accountRef,
        authType: 'api_key',
        kind: 'api_key',
        syntheticNative: true,
        client: builtinClient,
        ...(builtinClient === 'openai' ? { accountOwnerRoot: resolve(projectRoot) } : {}),
        ...(builtinProtocol ? { protocol: builtinProtocol } : {}),
        ...(baseUrl ? { baseUrl } : {}),
        apiKey,
      };
    }
    return {
      id: accountRef,
      authType: 'oauth',
      kind: 'builtin',
      syntheticNative: true,
      client: builtinClient,
      ...(builtinClient === 'openai' ? { accountOwnerRoot: resolve(projectRoot) } : {}),
      ...(builtinProtocol ? { protocol: builtinProtocol } : {}),
    };
  }
  return null;
}

/**
 * Resolve a RuntimeProviderProfile for a given built-in client.
 * If preferredAccountRef is given, tries that first.
 * Falls back to the well-known builtin account ID for the client.
 *
 * clowder-ai#340: No longer matches by account.protocol — protocol is derived from
 * client identity at runtime, not stored on accounts.
 */
export function resolveForClient(
  projectRoot: string,
  client: BuiltinAccountClient | AccountProtocol,
  preferredAccountRef?: string,
): RuntimeProviderProfile | null {
  const store = readAccountStoreSnapshot(projectRoot);

  // Try preferred first — fail closed if explicit ref doesn't resolve.
  if (preferredAccountRef) {
    const preferred = store.resolve(preferredAccountRef);
    if (preferred.account)
      return accountToRuntimeProfile(preferredAccountRef, preferred.account, preferred.credential, projectRoot);
    // Preserve the CLI-owned identity, including a fresh-install environment key.
    return resolveByAccountRef(projectRoot, preferredAccountRef);
  }

  // clowder-ai#340: Walk the full discovery chain; prefer accounts with credentials.
  // This ensures installer-${client} (which holds API keys) is chosen over
  // an OAuth builtin that has no stored credential.
  const normalizedClient = normalizeToClient(client);
  let sawIncompatibleAccount = false;
  if (normalizedClient) {
    const wellKnownId = builtinAccountIdForClient(normalizedClient);
    if (!wellKnownId) return null;
    const candidateIds = [
      ...new Set([wellKnownId, normalizedClient, `builtin_${normalizedClient}`, `installer-${normalizedClient}`]),
    ];
    let firstMatch: RuntimeProviderProfile | null = null;
    for (const id of candidateIds) {
      const snapshot = store.resolve(id);
      if (snapshot.account) {
        const profile = accountToRuntimeProfile(id, snapshot.account, snapshot.credential, projectRoot);
        if (profile.persistedClientId !== undefined && profileFamilyIdentity(profile) !== normalizedClient) {
          // Do not let the synthetic builtin fallback below re-read this account
          // through its well-known alias. A foreign persisted identity is an
          // explicit negative signal, not an empty fresh-install catalog.
          sawIncompatibleAccount = true;
          continue;
        }
        if (profile.authType === 'api_key' && profile.apiKey) return profile;
        firstMatch ??= profile;
      }
    }
    if (firstMatch) return firstMatch;
  }

  // Synthetic builtin fallback: only when no real accounts matched at all
  // (fresh install, test env with empty accounts)
  if (normalizedClient) {
    const wellKnownRef = builtinAccountIdForClient(normalizedClient);
    const builtinClient = wellKnownRef ? builtinAccountFamilyForRef(wellKnownRef) : null;
    if (builtinClient && wellKnownRef && !sawIncompatibleAccount) {
      return resolveByAccountRef(projectRoot, wellKnownRef);
    }
  }

  return null;
}

const PLATFORM_ACCOUNT_LABELS = {
  anthropic: 'Anthropic Platform',
  openai: 'OpenAI Platform',
  google: 'Google Platform',
} as const;
export type PlatformApiKeyClient = keyof typeof PLATFORM_ACCOUNT_LABELS;

function automaticPlatformDestination(account: AccountConfig, client: PlatformApiKeyClient): boolean {
  if (!account.baseUrl) return true;
  try {
    const url = new URL(account.baseUrl);
    return url.protocol === 'https:' && officialProviderFamily(url.hostname) === client;
  } catch {
    return false;
  }
}

/** Shared platform credentials are discovered independently of CLI/OAuth bindings. */
export function resolvePlatformApiKeyAccount(
  projectRoot: string,
  client: PlatformApiKeyClient,
  accountRef?: string,
): RuntimeProviderProfile | undefined {
  const label = PLATFORM_ACCOUNT_LABELS[client];
  const store = readAccountStoreSnapshot(projectRoot);
  const eligible = (
    account: AccountConfig | undefined,
    credential: CredentialEntry | undefined,
  ): account is AccountConfig =>
    account?.clientId === client && account.authType === 'api_key' && Boolean(credential?.apiKey?.trim());
  if (accountRef !== undefined) {
    const entry = store.resolve(accountRef);
    if (!eligible(entry.account, entry.credential)) throw new Error(`${label} API key account unavailable`);
    return accountToRuntimeProfile(accountRef, entry.account, entry.credential, projectRoot);
  }
  const candidates: RuntimeProviderProfile[] = [];
  for (const ref of store.refs) {
    const verdict = store.inspect(ref);
    if (verdict.state !== 'resolved') continue;
    const { account, credential } = verdict.entry;
    if (eligible(account, credential) && automaticPlatformDestination(account, client))
      candidates.push(accountToRuntimeProfile(ref, account, credential, projectRoot));
  }
  if (candidates.length > 1) throw new Error(`Multiple ${label} accounts; specify accountRef`);
  return candidates[0];
}

export function resolveAnthropicPlatformAccount(
  projectRoot: string,
  accountRef?: string,
): RuntimeProviderProfile | undefined {
  return resolvePlatformApiKeyAccount(projectRoot, 'anthropic', accountRef);
}

export function resolveOpenAIPlatformAccount(
  projectRoot: string,
  accountRef?: string,
): RuntimeProviderProfile | undefined {
  return resolvePlatformApiKeyAccount(projectRoot, 'openai', accountRef);
}

export function resolveGooglePlatformAccount(
  projectRoot: string,
  accountRef?: string,
): RuntimeProviderProfile | undefined {
  return resolvePlatformApiKeyAccount(projectRoot, 'google', accountRef);
}

/** Map a client ID or protocol string to its BuiltinAccountClient equivalent. */
function normalizeToClient(clientOrProtocol: string): BuiltinAccountClient | null {
  if (clientOrProtocol === 'openai-responses') return 'openai';
  return Object.values(BUILTIN_ACCOUNT_CLIENT_FOR_ID).find((family) => family === clientOrProtocol) ?? null;
}

export function accountToRuntimeProfile(
  ref: string,
  account: AccountConfig,
  credential?: CredentialEntry,
  accountOwnerRoot?: string,
): RuntimeProviderProfile {
  const apiKey = credential?.apiKey;

  // Persisted identity wins; only legacy accounts use the shared ref identity table.
  // Retired account.protocol does not establish credential identity.
  const builtinClient =
    account.clientId !== undefined ? normalizeToClient(account.clientId) : legacyAccountFamilyForRef(ref);
  const builtinProtocol = builtinClient ? protocolForClient(builtinClient) : null;
  const isOAuth = account.authType === 'oauth';
  const isBuiltin = !!builtinAccountFamilyForRef(ref) && isOAuth;
  return {
    id: ref,
    authType: account.authType,
    kind: isBuiltin ? 'builtin' : account.authType,
    ...(account.displayName ? { displayName: account.displayName } : {}),
    ...(account.codex
      ? {
          codex: account.codex,
          envVars: {
            // OAuth owns Codex credentials/state, not the host's ordinary tools.
            // Managed launches force file auth under CODEX_HOME; changing HOME
            // also hides gh/Git settings, SSH config, browser caches and extensions.
            CODEX_HOME: account.codex.credentialHome,
            CODEX_SQLITE_HOME: account.codex.sqliteHome,
          },
        }
      : {}),
    ...(account.claude ? { claude: account.claude, envVars: claudeTokenEnvironment(credential) } : {}),
    ...(account.agy ? { agy: account.agy } : {}),
    ...(builtinClient ? { client: builtinClient } : {}),
    ...(builtinClient === 'openai' && accountOwnerRoot ? { accountOwnerRoot: resolve(accountOwnerRoot) } : {}),
    ...(account.clientId !== undefined ? { persistedClientId: account.clientId } : {}),
    ...(builtinProtocol ? { protocol: builtinProtocol } : {}),
    ...(account.baseUrl ? { baseUrl: account.baseUrl } : {}),
    ...(apiKey ? { apiKey } : {}),
    ...(account.models && account.models.length > 0 ? { models: [...account.models] } : {}),
    ...(account.modelAliases && Object.keys(account.modelAliases).length > 0
      ? { modelAliases: { ...account.modelAliases } }
      : {}),
    ...(!account.codex && !account.claude && account.envVars && Object.keys(account.envVars).length > 0
      ? { envVars: { ...account.envVars } }
      : {}),
  };
}

// ── Validation helpers (moved from provider-binding-compat.ts, F136 Phase 4d) ──

export function validateRuntimeProviderBinding(
  clientId: ClientId,
  profile: RuntimeProviderProfile,
  _defaultModel?: string | null,
): string | null {
  if (profile.claude && clientId !== 'anthropic')
    return `Claude token accounts require the native anthropic client, not "${clientId}"`;
  if (profile.codex && codexManagedStatus(profile.codex) !== 'ready') return 'Codex 账号尚未完成登录或身份已改变';
  const protocol = protocolForClient(clientId);
  const concreteProtocol = clientId === 'opencode' ? null : protocol;
  if (profile.baseUrl || concreteProtocol) {
    try {
      assertProviderCredentialDestination(
        profile,
        protocol ?? 'openai',
        // Framework transports own their default destination, but an explicit
        // baseUrl still cannot receive credentials belonging to another family.
        profile.baseUrl ??
          buildProviderEndpoint({
            protocol: concreteProtocol!,
            ...(concreteProtocol === 'google' ? { model: _defaultModel || 'binding-check' } : {}),
          }),
      );
      if (clientId === 'anthropic') {
        // Account templates are not expanded on every launch path; validate both destinations.
        assertProviderCredentialDestination(profile, 'anthropic', claudeAccountEndpoint(profile, _defaultModel));
        const modelError = claudeModelAccountError(profile, _defaultModel);
        if (modelError) return modelError;
      }
    } catch (error) {
      return error instanceof Error ? error.message : String(error);
    }
  }
  // Allow api_key accounts for google only when using third-party gateways.
  if (clientId === 'google' && profile.authType !== 'oauth') {
    const trimmedBaseUrl = profile.baseUrl?.trim();
    if (!trimmedBaseUrl) {
      return 'client "google" only supports builtin Gemini auth (or third-party with baseUrl)';
    }
    const hostname = parseHostname(trimmedBaseUrl);
    if (!hostname) {
      return 'client "google" third-party gateway requires a valid baseUrl';
    }
    if (isOfficialGoogleHostname(hostname)) {
      return 'client "google" requires builtin OAuth for official Google endpoints (api_key only allowed for third-party gateways)';
    }
    return null;
  }
  // F161: Generic ACP is a transport, not a provider — any account is valid.
  if (clientId === 'acp') return null;
  const expectedClient = resolveBuiltinClientForProvider(clientId);
  if (expectedClient && profile.authType === 'oauth' && profile.client && profile.client !== expectedClient) {
    return `bound provider profile "${profile.id}" is incompatible with client "${clientId}"`;
  }
  // Protocol matching removed: protocol is now provider-determined, not an
  // account-level attribute. Runtime env injection uses provider directly.
  return null;
}

export function validateModelFormatForProvider(
  clientId: ClientId,
  defaultModel?: string | null,
  authType?: 'oauth' | 'api_key',
  providerName?: string | null,
  options?: { legacyCompat?: boolean; accountModels?: string[] },
): string | null {
  if (clientId !== 'opencode') return null;
  if (authType === 'api_key') {
    const trimmedProvider = providerName?.trim();
    // clowder-ai#223 intake: provider/model in defaultModel is the primary path.
    // provider name is only required when defaultModel is a bare model name.
    // Must match parseOpenCodeModel logic: slash must have content on both sides
    // (rejects trailing slash like "minimax/" and leading slash like "/model").
    const modelTrimmed = defaultModel?.trim() ?? '';
    const slashIdx = modelTrimmed.indexOf('/');
    const looksLikeProviderModel = slashIdx > 0 && slashIdx < modelTrimmed.length - 1;
    // Distinguish canonical provider/model from namespaced model (e.g. openrouter's z-ai/glm-4.7).
    // Two-layer check:
    //   Layer 1 — Known provider prefix: if the prefix before "/" is a known opencode provider
    //     (anthropic, openai, openrouter, google), it's canonical regardless of account model list.
    //     Synced with BUILTIN_OPENCODE_PROVIDERS in invoke-single-cat.ts.
    //   Layer 2 — Account model list fallback (for non-builtin providers like minimax):
    //     if "x/y" is in the list AND bare "y" is also in the list → canonical (dual-form).
    //     if "x/y" is in the list but bare "y" is not → ambiguous namespace → require provider name.
    //     if "x/y" is NOT in the list → user-provided canonical form → accept.
    const KNOWN_CANONICAL_PROVIDERS = new Set(['anthropic', 'openai', 'openrouter', 'google']);
    const bareModel = looksLikeProviderModel ? modelTrimmed.slice(slashIdx + 1) : '';
    const parsedPrefix = looksLikeProviderModel ? modelTrimmed.slice(0, slashIdx) : '';
    const models = options?.accountModels;
    const isNamespacedModel =
      looksLikeProviderModel &&
      !KNOWN_CANONICAL_PROVIDERS.has(parsedPrefix) &&
      models?.some((m) => m === modelTrimmed) === true &&
      models?.some((m) => m === bareModel) !== true;
    const modelHasProvider = looksLikeProviderModel && !isNamespacedModel;
    if (!trimmedProvider && !modelHasProvider) {
      if (options?.legacyCompat) return null;
      return 'client "opencode" with API key auth requires either a provider/model format (e.g. minimax/MiniMax-M2.7) or an explicit Provider name';
    }
    if (trimmedProvider?.includes('/')) {
      return 'OpenCode Provider name must not contain "/" — use a plain identifier (e.g. "openrouter", not "openrouter/google")';
    }
  }
  return null;
}
