import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import type {
  CatConfig,
  ExecutionAccountSnapshot,
  RoutingAccountCapacityV1,
  RoutingCapacityWindowV1,
} from '@cat-cafe/shared';
import { parse } from 'smol-toml';
import { DEFAULT_KIMI_MODEL_ALIAS } from '../domains/cats/services/agents/providers/kimi-config.js';
import { stripReservedKimiSystemArgs } from '../domains/cats/services/agents/providers/kimi-l0-agent-file.js';
import { resolveEnvReferences } from '../utils/env-references.js';
import {
  inspectKimiOAuthCredentialVersion,
  KIMI_CODE_PROVIDER_NAME,
  mergeKimiEnvLayers,
  readKimiEnvValue,
  resolveKimiLaunchPathsFromEnv,
  resolveKimiQuotaExecutionOwner,
} from './kimi-quota-identity.js';
import { type KimiAccountQuotaObservationView, readKimiQuota } from './kimi-quota-store.js';
import { memberEnvironmentSchema } from './member-environment.js';

const KIMI_CAPACITY_MAX_AGE_MS = 10 * 60_000;
const MAX_KIMI_CONFIG_BYTES = 2 * 1024 * 1024;
const KIMI_CONFIG_OVERRIDE_FLAG = /^(?:--config(?:=|$)|--config-file(?:=|$)|--share-dir(?:=|$))/;
const KIMI_OWNED_ACCOUNT_ENV_KEYS = new Set([
  'KIMI_CODE_HOME',
  'KIMI_CODE_BASE_URL',
  'KIMI_CODE_OAUTH_HOST',
  'KIMI_OAUTH_HOST',
]);
const KIMI_LAUNCH_PATH_ENV_KEYS = new Set([
  'HOME',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'KIMI_CODE_HOME',
  'KIMI_CODE_BASE_URL',
  'KIMI_CODE_OAUTH_HOST',
  'KIMI_OAUTH_HOST',
]);
const opaque = (prefix: string, value: unknown) =>
  `${prefix}:${createHash('sha256').update(JSON.stringify(value)).digest('hex')}`;

export interface KimiRoutingOwnerOptions {
  readonly hostEnv?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
}

/** Extract only non-secret launch path/host keys from an execution env for C-preflight proof. */
export function pickKimiLaunchPathEnv(
  env: Readonly<Record<string, string>> | undefined,
): Record<string, string> | undefined {
  if (!env) return undefined;
  const picked: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (KIMI_LAUNCH_PATH_ENV_KEYS.has(key.toUpperCase())) {
      picked[key] = value;
    }
  }
  return Object.keys(picked).length > 0 ? picked : undefined;
}

export const hasKimiQuotaAuthOverride = (
  env: Readonly<Record<string, unknown>> | undefined,
  platform: NodeJS.Platform = process.platform,
): boolean =>
  Object.keys(env ?? {}).some((rawKey) => {
    const key = platform === 'win32' ? rawKey.toUpperCase() : rawKey;
    return /^(KIMI_CODE_(?:HOME|BASE_URL|OAUTH_HOST)|KIMI_(?:OAUTH_HOST|BASE_URL|SHARE_DIR|CONFIG_FILE)|CAT_CAFE_KIMI_(?:BASE_URL|API_KEY|MODEL_OVERRIDE)|NODE_OPTIONS|NODE_PATH)$|(?:API_KEY|TOKEN|^KIMI_MODEL_)/.test(
      key,
    );
  });

function hasNonOwnedKimiEnvOverride(
  env: Readonly<Record<string, unknown>> | undefined,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!env) return false;
  return Object.entries(env).some(([rawKey, value]) => {
    const key = platform === 'win32' ? rawKey.toUpperCase() : rawKey;
    if (value === undefined || value === '' || KIMI_OWNED_ACCOUNT_ENV_KEYS.has(key)) return false;
    return /^(KIMI_(?:BASE_URL|SHARE_DIR|CONFIG_FILE)|CAT_CAFE_KIMI_(?:BASE_URL|API_KEY|MODEL_OVERRIDE))$|(?:KIMI.*(?:API_KEY|TOKEN)|^KIMI_MODEL_(?:API_KEY|BASE_URL|NAME)$)/.test(
      key,
    );
  });
}

function parseKimiCliModelArgs(cliConfigArgs?: readonly string[]): { ok: boolean; cliModel?: string } {
  const tokens = stripReservedKimiSystemArgs(
    (cliConfigArgs ?? []).flatMap((arg) => arg.trim().split(/\s+/)).filter(Boolean),
  );
  let cliModel: string | undefined;
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (!token || token === '--') break;
    if (KIMI_CONFIG_OVERRIDE_FLAG.test(token)) return { ok: false };
    if (token === '--model' || token === '-m') {
      const value = tokens[i + 1]?.trim();
      if (!value || value.startsWith('-')) return { ok: false };
      cliModel = value;
      i += 1;
      continue;
    }
    if (token.startsWith('--model=')) {
      const value = token.slice('--model='.length).trim();
      if (!value) return { ok: false };
      cliModel = value;
      continue;
    }
    if (token.startsWith('-m=')) {
      const value = token.slice(3).trim();
      if (!value) return { ok: false };
      cliModel = value;
      continue;
    }
    if (token.startsWith('-m') && token.length > 2) {
      cliModel = token.slice(2).trim();
      continue;
    }
    if (/^-[^-]*m/.test(token)) return { ok: false };
  }
  return { ok: true, ...(cliModel ? { cliModel } : {}) };
}

function readKimiConfigModels(configPath: string): {
  defaultModel?: string;
  modelProviders: Map<string, string>;
} | null {
  try {
    if (!existsSync(configPath)) return null;
    const stat = statSync(configPath);
    if (!stat.isFile() || stat.size > MAX_KIMI_CONFIG_BYTES) return null;
    const raw = readFileSync(configPath, 'utf8');
    if (Buffer.byteLength(raw) > MAX_KIMI_CONFIG_BYTES) return null;
    const parsed = parse(raw) as Record<string, unknown>;
    const defaultModel =
      typeof parsed.default_model === 'string' ? parsed.default_model.trim() || undefined : undefined;
    const models =
      parsed.models && typeof parsed.models === 'object' && !Array.isArray(parsed.models)
        ? (parsed.models as Record<string, unknown>)
        : {};
    const modelProviders = new Map<string, string>();
    for (const [alias, entry] of Object.entries(models)) {
      if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
      const provider = (entry as Record<string, unknown>).provider;
      if (typeof provider === 'string' && provider.trim()) {
        modelProviders.set(alias, provider.trim());
      }
    }
    return { defaultModel, modelProviders };
  } catch {
    return null;
  }
}

export interface KimiManagedQuotaSourceInput {
  readonly sampledShareDir: string;
  readonly sampledCredentialVersion?: string;
  readonly catId: string;
  readonly carrier?: CatConfig['carrier'];
  readonly defaultModel?: string;
  readonly model?: string;
  readonly cliConfigArgs?: readonly string[];
  readonly memberEnv?: Readonly<Record<string, unknown>>;
  /** Account-owned env overrides (from account profile / prepareAcpProcessEnv). */
  readonly accountEnv?: Readonly<Record<string, unknown>>;
  /** Already-resolved execution launch env (preferred at freeze / C preflight). */
  readonly resolvedLaunchEnv?: Readonly<Record<string, string>>;
  /** Frozen native directory captured by KimiAgentService.captureInvocationOptions (if any). */
  readonly frozenKimiShareDir?: string;
  /** Fixed child launch cwd (thread workingDirectory at freeze / C; absent at Selection A). */
  readonly launchBaseDir?: string;
  readonly configurationSource?: CatConfig['configurationSource'];
  readonly hostEnv?: NodeJS.ProcessEnv;
  readonly platform?: NodeJS.Platform;
}

function toStringEnvMap(env: Readonly<Record<string, unknown>> | undefined): Record<string, string> | null {
  if (!env) return {};
  const result: Record<string, string> = {};
  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== 'string') return null;
    result[key] = value;
  }
  return result;
}

function resolveEffectiveKimiLaunchEnv(
  input: KimiManagedQuotaSourceInput,
  hostEnv: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): Record<string, string> | null {
  const canonicalKey = (key: string) => (platform === 'win32' ? key.toUpperCase() : key);
  const frozenLayer = input.frozenKimiShareDir ? { KIMI_CODE_HOME: input.frozenKimiShareDir } : undefined;
  let memberOverlay: Record<string, string> = {};
  let merged: Record<string, string>;

  if (input.resolvedLaunchEnv) {
    memberOverlay = { ...input.resolvedLaunchEnv };
    merged = mergeKimiEnvLayers(platform, hostEnv, input.resolvedLaunchEnv, frozenLayer);
  } else {
    const rawMemberEnv = toStringEnvMap(input.memberEnv);
    const stringAccountEnv = toStringEnvMap(input.accountEnv);
    if (!rawMemberEnv || !stringAccountEnv) return null;
    if (Object.keys(rawMemberEnv).length > 0) {
      try {
        memberOverlay = resolveEnvReferences(memberEnvironmentSchema.parse(rawMemberEnv), hostEnv, {
          hostOnly: true,
        });
      } catch {
        return null;
      }
      // Mirror prepareAcpProcessEnv: OAuth member env cannot override account-owned keys.
      const accountOwned = new Set(Object.keys(stringAccountEnv).map(canonicalKey));
      if (Object.keys(memberOverlay).some((key) => accountOwned.has(canonicalKey(key)))) {
        return null;
      }
    }
    merged = mergeKimiEnvLayers(platform, hostEnv, memberOverlay, stringAccountEnv, frozenLayer);
  }

  // Explicitly blanking HOME / USERPROFILE in member/launch env makes home resolution unprovable.
  for (const [key, value] of Object.entries(memberOverlay)) {
    const canonical = canonicalKey(key);
    if ((canonical === 'HOME' || canonical === 'USERPROFILE') && value.trim().length === 0) {
      return null;
    }
  }

  // On Windows, if neither KIMI_CODE_HOME nor USERPROFILE is set, member overrides to HOMEDRIVE/HOMEPATH
  // can redirect os.homedir() away from the sampled directory.
  if (
    platform === 'win32' &&
    !readKimiEnvValue(merged, 'KIMI_CODE_HOME', platform) &&
    !readKimiEnvValue(merged, 'USERPROFILE', platform)
  ) {
    for (const key of ['HOMEDRIVE', 'HOMEPATH'] as const) {
      const overlayVal = readKimiEnvValue(memberOverlay, key, platform);
      if (overlayVal !== undefined && overlayVal !== readKimiEnvValue(hostEnv, key, platform)) {
        return null;
      }
    }
  }

  return merged;
}

function resolveEffectiveKimiAlias(
  input: KimiManagedQuotaSourceInput,
  cliModel: string | undefined,
  configuredDefault: string | undefined,
  hostEnv: NodeJS.ProcessEnv,
): string | undefined {
  if (cliModel) return cliModel;
  const followsNativeConfig = input.configurationSource === 'native_tool';
  const catEnvKey = `CAT_${input.catId.toUpperCase().replace(/-/g, '_')}_MODEL`;
  const envModel = followsNativeConfig ? undefined : hostEnv[catEnvKey]?.trim();
  const requested = input.model?.trim() || envModel || input.defaultModel?.trim() || '';
  if (!requested) return configuredDefault;
  if (followsNativeConfig || requested.includes('/')) return requested;
  return configuredDefault ?? DEFAULT_KIMI_MODEL_ALIAS;
}

/**
 * Prove that a Kimi launch resolves to the same directory, OAuth credential identity, and
 * `managed:kimi-code` provider config that `/usage` sampled. Any unprovable override fails closed.
 */
export function isKimiManagedQuotaSourceProven(input: KimiManagedQuotaSourceInput): boolean {
  const hostEnv = input.hostEnv ?? process.env;
  const platform = input.platform ?? process.platform;
  if (!input.sampledCredentialVersion) return false;
  if (hasKimiQuotaAuthOverride(input.memberEnv, platform)) return false;
  if (
    hasNonOwnedKimiEnvOverride(input.accountEnv, platform) ||
    hasNonOwnedKimiEnvOverride(input.resolvedLaunchEnv, platform) ||
    hasNonOwnedKimiEnvOverride(hostEnv, platform)
  ) {
    return false;
  }

  const parsedArgs = parseKimiCliModelArgs(input.cliConfigArgs);
  if (!parsedArgs.ok) return false;

  const effectiveLaunchEnv = resolveEffectiveKimiLaunchEnv(input, hostEnv, platform);
  if (!effectiveLaunchEnv) return false;

  const launchPaths = resolveKimiLaunchPathsFromEnv(effectiveLaunchEnv, platform, input.launchBaseDir);
  if (!launchPaths) return false;
  const sampledShareDir = existsSync(input.sampledShareDir)
    ? realpathSync(input.sampledShareDir)
    : resolve(input.sampledShareDir);
  if (launchPaths.shareDir !== sampledShareDir) return false;

  const launchCredentialVersion = inspectKimiOAuthCredentialVersion(
    launchPaths.shareDir,
    launchPaths.configPath,
    effectiveLaunchEnv,
    platform,
  );
  if (!launchCredentialVersion || launchCredentialVersion !== input.sampledCredentialVersion) {
    return false;
  }

  const config = readKimiConfigModels(launchPaths.configPath);
  if (!config) return false;

  const effectiveAlias = resolveEffectiveKimiAlias(input, parsedArgs.cliModel, config.defaultModel, hostEnv);
  if (!effectiveAlias || config.modelProviders.get(effectiveAlias) !== KIMI_CODE_PROVIDER_NAME) {
    return false;
  }
  // Kimi ACP starts on config.toml's default_model and treats session/set_config_option as best-effort.
  if (
    input.carrier === 'acp' &&
    (!config.defaultModel || config.modelProviders.get(config.defaultModel) !== KIMI_CODE_PROVIDER_NAME)
  ) {
    return false;
  }
  return true;
}

function kimiWindowKind(poolId: string, label: string): RoutingCapacityWindowV1['kind'] {
  if (poolId === 'kimi-rate-limit' || /(?:5小时|\b5\s*h(?:our)?\b|\b5-hour\b)/i.test(label)) return 'five_hour';
  if (poolId === 'kimi-weekly' || /(?:每周|\bweekly\b)/i.test(label)) return 'seven_day';
  if (poolId === 'kimi-monthly' || /(?:每月|月度|\bmonthly\b)/i.test(label)) return 'monthly';
  return 'unknown';
}

export interface KimiRoutingAccountReading {
  readonly owner: ExecutionAccountSnapshot;
  readonly shareDir: string;
  readonly configPath: string;
  readonly accountEnv: Readonly<Record<string, string>>;
  readonly capacity: RoutingAccountCapacityV1;
}

function projectKimiWindow(
  item: KimiAccountQuotaObservationView['items'][number],
  owner: ExecutionAccountSnapshot,
  observationFresh: boolean,
  now: number,
): RoutingCapacityWindowV1 | undefined {
  if (!item.poolId || !item.percentKind) return undefined;
  const resetAt = item.resetsAt === undefined ? undefined : Date.parse(item.resetsAt);
  if (resetAt !== undefined && (!Number.isFinite(resetAt) || resetAt < 0)) return undefined;
  const remainingPercent =
    item.percentKind === 'remaining'
      ? Math.round(item.usedPercent * 100) / 100
      : Math.round((100 - item.usedPercent) * 100) / 100;
  return {
    poolId: opaque('quota-pool', ['kimi', owner.accountRef, owner.credentialVersion, item.poolId]),
    poolKind: 'kimi-subscription',
    windowKey: item.poolId,
    applicability: 'unknown',
    freshness: observationFresh && (resetAt === undefined || now < resetAt) ? 'fresh' : 'stale',
    kind: kimiWindowKind(item.poolId, item.label),
    remainingPercent,
    ...(resetAt === undefined ? {} : { resetAt }),
  };
}

function safeAccountLabel(displayName: string | undefined, ref: string): string | undefined {
  const label = displayName?.trim();
  return label && label.length <= 80 && label !== ref && !label.includes('@') ? label : undefined;
}

function projectKimiCapacity(
  ref: string,
  root: string,
  owner: ExecutionAccountSnapshot,
  now: number,
  displayName?: string,
): RoutingAccountCapacityV1 {
  const unknown = (reason: RoutingAccountCapacityV1['reason']): RoutingAccountCapacityV1 => ({
    state: 'unknown',
    reason,
    windows: [],
    bindingRevision: owner.accountRevision,
  });
  if (!owner.credentialVersion) return unknown('principal_unverified');
  const quota = readKimiQuota(root, ref, owner.credentialVersion);
  if (!quota) return unknown('observation_missing');
  if (quota.items.length === 0 || quota.items.length > 16) return unknown('no_supported_pool');

  const validUntil = quota.observedAt + KIMI_CAPACITY_MAX_AGE_MS;
  const observationFresh = quota.observedAt <= now && now < validUntil;
  const windows: RoutingCapacityWindowV1[] = [];
  for (const item of quota.items) {
    const projected = projectKimiWindow(item, owner, observationFresh, now);
    if (!projected) return unknown('no_supported_pool');
    windows.push(projected);
  }

  const elapsed = windows.some((window) => window.resetAt !== undefined && now >= window.resetAt);
  const fresh = windows.every((window) => window.freshness === 'fresh');
  const accountLabel = safeAccountLabel(displayName ?? owner.displayName, ref);
  return {
    state: fresh ? 'fresh' : 'stale',
    ...(!fresh ? { reason: elapsed ? ('reset_elapsed' as const) : ('observation_stale' as const) } : {}),
    ...(accountLabel ? { accountLabel } : {}),
    bindingRevision: owner.accountRevision,
    evidenceRef: opaque('account-capacity', [owner.accountRevision, quota]),
    observedAt: quota.observedAt,
    validUntil,
    windows,
  };
}

/** Project one Kimi OAuth account observation with separate 5h/7d/monthly windows and unknown applicability. */
export function readKimiRoutingAccount(
  ref: string,
  root: string,
  now: number,
  displayName?: string,
  options?: KimiRoutingOwnerOptions,
): KimiRoutingAccountReading | null {
  const resolved = resolveKimiQuotaExecutionOwner(root, ref, options?.hostEnv, options?.platform);
  if (!resolved) return null;
  return {
    owner: resolved.snapshot,
    shareDir: resolved.shareDir,
    configPath: resolved.configPath,
    accountEnv: resolved.accountEnv,
    capacity: projectKimiCapacity(ref, root, resolved.snapshot, now, displayName),
  };
}
