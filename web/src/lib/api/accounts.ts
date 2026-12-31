import { req } from "./client.ts";
import type { AuthMethodSpec, LoginFlowSnapshot } from "./topics.ts";

export interface AccountQuotaWindow {
  name: string;
  group?: string;
  usedPercent: number;
  spanSeconds?: number;
  resetsAt?: string;
  display?: string;
}

export interface AdapterAccountCapability {
  id: string;
  source?: "builtin" | "plugin";
  label: string;
  installed: boolean;
  supported: boolean;
  accountKind?: "account" | "byok" | string;
  acceptsApiProviders?: boolean;
  canOAuthAdd: boolean;
  loginMethods?: AuthMethodSpec[];
  canTokenAdd: boolean;
  tokenLabel?: string;
  tokenPlaceholder?: string;
  tokenHint?: string;
  supportsQuota: boolean;
  supportsAutoSwitch: boolean;
  manualAddHint?: string;
  unsupportedReason?: string;
}

export interface APIProviderKeyProbe {
  windows?: AccountQuotaWindow[];
  status?: string;
  balance?: string;
  error?: string;
  invalid?: boolean;
  latencyMs?: number;
  readAt?: string;
}

export interface APIProviderKeyView {
  id: string;
  bindingId: string;
  alias: string;
  maskedKey: string;
  active: boolean;
  createdAt: string;
  updatedAt: string;
  probe?: APIProviderKeyProbe;
}

export interface APIProviderView {
  id: string;
  preset: string;
  name: string;
  protocol: "openai-completions" | "anthropic-messages" | string;
  baseUrl: string;
  models: string[];
  targets: Record<string, boolean>;
  keys: APIProviderKeyView[];
  createdAt: string;
  updatedAt: string;
}

export interface APIProviderPreset {
  id: string;
  name: string;
  protocol: string;
  defaultBaseUrl: string;
  keyPlaceholder: string;
  defaultModels?: string[];
  supportsQuota: boolean;
}

export type ProviderFocus = { kind: "add" } | { kind: "account"; id: string } | {
  kind: "provider";
  id?: string;
  preset?: string;
}

export interface APIProviderTarget {
  unavailable?: boolean;
  unavailableReason?: string;
  unavailableCommand?: string;
  id: string;
  label: string;
  installed: boolean;
  configHint?: string;
}

export interface AccountQuota {
  plan?: string;
  balance?: string;
  until?: string;
  windows: AccountQuotaWindow[];
  readAt?: string;
  error?: string;
}

export interface AccountView {
  id: string;
  adapter: string;
  user: string;
  email?: string;
  alias: string;
  plan?: string;
  until?: string;
  source?: string;
  authKind: "oauth" | "setup_token" | string;
  active: boolean;
  inPool: boolean;
  lapsed?: string;
  previousLogin?: boolean;
  seenAt: string;
  updatedAt: string;
  quota?: AccountQuota;
}

export interface AccountsSnapshot {
  adapters: AdapterAccountCapability[];
  accounts: AccountView[];
  providers?: APIProviderView[];
  providerPresets?: APIProviderPreset[];
  providerTargets?: APIProviderTarget[];
  autoSwitch: Record<string, boolean>;
  dismissedLive?: Record<string, number>;
  magpieAvailable: boolean;
  magpieImportCount: number;
}

export interface AccountsImportResult {
  imported: number;
  skipped: number;
  names?: string[];
}

export const accountsApi = {
  // Multi-Account Vault
  listAccounts: (refresh = false, snapshot = false) =>
    req<AccountsSnapshot>(`/api/v1/accounts${snapshot ? "?snapshot=1" : refresh ? "?refresh=1" : ""}`),

  switchAccount: (id: string) =>
    req<{ account: AccountView; snapshot: AccountsSnapshot }>("/api/v1/accounts/switch", {
      method: "POST",
      body: JSON.stringify({ id }),
    }),

  startAddAccount: (adapter: string, alias?: string, method?: string) =>
    req<{ flow: LoginFlowSnapshot }>("/api/v1/accounts/add", {
      method: "POST",
      body: JSON.stringify({ adapter, alias: alias || "", method: method || "" }),
    }).then((r) => r.flow),

  addTokenAccount: (adapter: string, token: string, alias?: string) =>
    req<{ account: AccountView; snapshot: AccountsSnapshot }>("/api/v1/accounts/token", {
      method: "POST",
      body: JSON.stringify({ adapter, token, alias: alias || "" }),
    }),

  addClaudeSetupToken: (token: string, alias?: string) =>
    req<{ account: AccountView; snapshot: AccountsSnapshot }>("/api/v1/accounts/claude-token", {
      method: "POST",
      body: JSON.stringify({ token, alias: alias || "" }),
    }),

  importMagpieAccounts: () =>
    req<{ result: AccountsImportResult; snapshot: AccountsSnapshot }>(
      "/api/v1/accounts/import-magpie",
      { method: "POST" },
    ),

  rediscoverAccounts: (adapter?: string) =>
    req<{ result: AccountsImportResult; snapshot: AccountsSnapshot }>(
      "/api/v1/accounts/rediscover",
      {
        method: "POST",
        body: JSON.stringify({ adapter: adapter || "" }),
      },
    ),

  updateAccount: (id: string, patch: { alias?: string; inPool?: boolean }) =>
    req<{ account: AccountView; snapshot: AccountsSnapshot }>(
      `/api/v1/accounts/${encodeURIComponent(id)}`,
      {
        method: "PATCH",
        body: JSON.stringify(patch),
      },
    ),

  deleteAccount: (id: string) =>
    req<{ ok: boolean; snapshot: AccountsSnapshot }>(
      `/api/v1/accounts/${encodeURIComponent(id)}`,
      { method: "DELETE" },
    ),

  refreshAccountQuota: (id: string) =>
    req<{ account: AccountView; snapshot: AccountsSnapshot }>(
      `/api/v1/accounts/${encodeURIComponent(id)}/refresh`,
      { method: "POST" },
    ),

  refreshAllAccountsQuota: () =>
    req<AccountsSnapshot>("/api/v1/accounts/refresh", { method: "POST" }),

  setAccountAutoSwitch: (adapter: string, enabled: boolean) =>
    req<{ autoSwitch: Record<string, boolean>; snapshot: AccountsSnapshot }>(
      "/api/v1/accounts/auto-switch",
      {
        method: "POST",
        body: JSON.stringify({ adapter, enabled }),
      },
    ),

  reorderAccounts: (adapter: string, ids: string[]) =>
    req<{ snapshot: AccountsSnapshot }>("/api/v1/accounts/order", {
      method: "PUT",
      body: JSON.stringify({ adapter, ids }),
    }),

  createAPIProvider: (body: {
    preset: string;
    name?: string;
    protocol?: string;
    baseUrl?: string;
    models?: string[];
    targets?: Record<string, boolean>;
    keyAlias?: string;
    apiKey: string;
  }) =>
    req<{ provider: APIProviderView; snapshot: AccountsSnapshot }>("/api/v1/accounts/providers", {
      method: "POST",
      body: JSON.stringify(body),
    }),

  updateAPIProvider: (
    id: string,
    body: {
      name?: string;
      protocol?: string;
      baseUrl?: string;
      models?: string[];
      targets?: Record<string, boolean>;
    },
  ) =>
    req<{ provider: APIProviderView; snapshot: AccountsSnapshot }>(
      `/api/v1/accounts/providers/${encodeURIComponent(id)}`,
      {
        method: "PATCH",
        body: JSON.stringify(body),
      },
    ),

  deleteAPIProvider: (id: string) =>
    req<{ ok: boolean; snapshot: AccountsSnapshot }>(
      `/api/v1/accounts/providers/${encodeURIComponent(id)}`,
      { method: "DELETE" },
    ),

  addAPIProviderKey: (
    providerId: string,
    body: { alias?: string; apiKey: string; active?: boolean },
  ) =>
    req<{ provider: APIProviderView; snapshot: AccountsSnapshot }>(
      `/api/v1/accounts/providers/${encodeURIComponent(providerId)}/keys`,
      {
        method: "POST",
        body: JSON.stringify(body),
      },
    ),

  updateAPIProviderKey: (
    providerId: string,
    keyId: string,
    body: { alias?: string; apiKey?: string; active?: boolean },
  ) =>
    req<{ provider: APIProviderView; snapshot: AccountsSnapshot }>(
      `/api/v1/accounts/providers/${encodeURIComponent(providerId)}/keys/${encodeURIComponent(keyId)}`,
      {
        method: "PATCH",
        body: JSON.stringify(body),
      },
    ),

  deleteAPIProviderKey: (providerId: string, keyId: string) =>
    req<{ provider: APIProviderView; snapshot: AccountsSnapshot }>(
      `/api/v1/accounts/providers/${encodeURIComponent(providerId)}/keys/${encodeURIComponent(keyId)}`,
      { method: "DELETE" },
    ),

  probeAPIProviderKey: (providerId: string, keyId: string) =>
    req<{ provider: APIProviderView; snapshot: AccountsSnapshot }>(
      `/api/v1/accounts/providers/${encodeURIComponent(providerId)}/keys/${encodeURIComponent(keyId)}/probe`,
      { method: "POST" },
    ),

  reorderAPIProviderKeys: (providerId: string, ids: string[]) =>
    req<{ provider: APIProviderView; snapshot: AccountsSnapshot }>(
      `/api/v1/accounts/providers/${encodeURIComponent(providerId)}/keys/order`,
      {
        method: "PUT",
        body: JSON.stringify({ ids }),
      },
    ),
};
