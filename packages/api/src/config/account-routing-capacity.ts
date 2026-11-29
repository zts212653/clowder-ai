/** Account-owner projection. Private principal, credential and account references never leave this module. */
import { createHash } from 'node:crypto';
import {
  type AccountConfig,
  type AccountQuotaObservation,
  accountQuotaOwnerMatches,
  builtinAccountFamilyForRef,
  builtinAccountIdForClient,
  type CatConfig,
  type CodexAccountIdentity,
  type RoutingAccountCapacityV1,
  type RoutingCandidateBindingV1,
  type RoutingCapacityWindowV1,
} from '@cat-cafe/shared';
import { accountToRuntimeProfile, resolveByAccountRef } from './account-resolver.js';
import { readAccountStoreSnapshot } from './account-store-snapshot.js';
import type { AgyQuotaOwnerOptions } from './agy-quota-identity.js';
import {
  type AgyCapacityPoolKind,
  type AgyRoutingAccountReading,
  isAgyRoutingCat,
  projectAgyPoolCapacity,
  readAgyRoutingAccount,
  resolveAgyCatPool,
  resolveAgyExecutionPool,
} from './agy-routing-capacity.js';
import { resolveBoundAccountRefForCat, usesNativeToolConfiguration } from './cat-account-binding.js';
import { hasClaudeQuotaAuthOverride } from './claude-quota-identity.js';
import { readClaudeRoutingAccount } from './claude-routing-capacity.js';
import { inspectCodexLogin, sameCodexIdentity } from './codex-account-identity.js';
import { resolveCodexAccountLaunch } from './codex-account-launch.js';
import {
  isKimiManagedQuotaSourceProven,
  type KimiRoutingAccountReading,
  type KimiRoutingOwnerOptions,
  readKimiRoutingAccount,
} from './kimi-routing-capacity.js';

// Read-only cache age, independent from provider reset schedules. No network work on a dispatch path.
export const ROUTING_CAPACITY_MAX_AGE_MS = 10 * 60_000;
/** Per-account ceiling for slow external reads (e.g. macOS keychain) so one stalled provider never blocks others. */
export const ROUTING_ACCOUNT_READ_BUDGET_MS = 90;

const opaque = (prefix: string, value: unknown) =>
  `${prefix}:${createHash('sha256').update(JSON.stringify(value)).digest('hex')}`;
const unknown = (reason: RoutingAccountCapacityV1['reason']): RoutingAccountCapacityV1 => ({
  state: 'unknown',
  reason,
  windows: [],
});

async function readWithinBudget<T>(
  work: Promise<T>,
  budgetMs: number,
): Promise<{ timedOut: true } | { timedOut: false; value: T }> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<{ timedOut: true }>((resolve) => {
    timer = setTimeout(() => resolve({ timedOut: true }), Math.max(1, budgetMs));
    timer.unref?.();
  });
  const guardedWork = work.then((value) => ({ timedOut: false as const, value }));
  // Prevent unhandled rejections if the inner work rejects after budget expiry.
  guardedWork.catch(() => undefined);
  try {
    return await Promise.race([guardedWork, timeoutPromise]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

function codexWindowKind(label: string, pool: string): RoutingCapacityWindowV1['kind'] {
  if (pool === 'codex-overflow') return 'credits';
  if (label === '5小时使用限额' || label.endsWith(' 5小时使用限额')) return 'five_hour';
  if (label === '每周使用限额' || label.endsWith(' 每周使用限额')) return 'seven_day';
  return 'unknown';
}

function projectWindows(
  items: AccountQuotaObservation['items'],
  identity: CodexAccountIdentity,
): RoutingCapacityWindowV1[] | undefined {
  if (items.length === 0 || items.length > 16) return undefined;
  const result: RoutingCapacityWindowV1[] = [];
  for (const item of items) {
    // Every simultaneous constraint must be interpretable. Never silently drop a limiting window.
    if (!item.poolId || !item.percentKind) return undefined;
    const resetAt = item.resetsAt === undefined ? undefined : Date.parse(item.resetsAt);
    if (resetAt !== undefined && (!Number.isFinite(resetAt) || resetAt < 0)) return undefined;
    result.push({
      poolId: opaque('quota-pool', ['openai', identity.userId, identity.workspaceId, item.poolId]),
      poolKind: ['codex-main', 'codex-spark', 'codex-review', 'codex-overflow'].includes(item.poolId)
        ? (item.poolId as Exclude<RoutingCapacityWindowV1['poolKind'], 'unknown'>)
        : 'unknown',
      applicability: 'unknown',
      freshness: 'stale',
      kind: codexWindowKind(item.label, item.poolId),
      ...(item.poolId === 'codex-overflow'
        ? { remainingAmount: { value: item.usedPercent, unit: 'credits' as const } }
        : { remainingPercent: item.percentKind === 'remaining' ? item.usedPercent : 100 - item.usedPercent }),
      ...(resetAt === undefined ? {} : { resetAt }),
    });
  }
  return result;
}

function projectAccount(ref: string, account: AccountConfig, root: string, now: number): RoutingAccountCapacityV1 {
  if (account.clientId !== 'openai' || account.authType !== 'oauth' || account.baseUrl)
    return unknown('provider_unverified');
  const profile = accountToRuntimeProfile(ref, account, undefined, root);
  const launch = resolveCodexAccountLaunch(profile, { cwd: root });
  const login = inspectCodexLogin(launch.credentialHome, root);
  if (
    login.status !== 'ready' ||
    (account.codex && (!account.codex.prepared || !sameCodexIdentity(account.codex.identity, login.identity)))
  )
    return unknown('principal_unverified');
  const quota = account.quota;
  if (!quota) return unknown('observation_missing');
  if (!accountQuotaOwnerMatches(quota, ref, login.identity)) return unknown('principal_unverified');
  const reading = quota.status === 'ok' ? quota : quota.lastSuccess;
  if (!reading) return unknown('refresh_failed');
  const windows = projectWindows(reading.items, login.identity);
  if (!windows) return unknown('no_supported_pool');
  const validUntil = reading.observedAt + ROUTING_CAPACITY_MAX_AGE_MS;
  const fresh = quota.status === 'ok' && reading.observedAt <= now && now < validUntil;
  for (const window of windows)
    window.freshness = fresh && (window.resetAt === undefined || now < window.resetAt) ? 'fresh' : 'stale';
  const label = account.displayName?.trim();
  const plan = login.identity.planType ?? account.codex?.identity?.planType;
  return {
    state: fresh ? 'fresh' : 'stale',
    ...(!fresh
      ? {
          reason: quota.status !== 'ok' ? ('refresh_failed' as const) : ('observation_stale' as const),
        }
      : {}),
    ...(label && label.length <= 80 && label !== ref && !label.includes('@') ? { accountLabel: label } : {}),
    bindingRevision: launch.accountRevision,
    evidenceRef: opaque('account-capacity', [launch.accountRevision, quota]),
    ...(plan && plan.length <= 40 ? { plan } : {}),
    observedAt: reading.observedAt,
    validUntil,
    windows,
  };
}

export interface RoutingExecutionBindingProof {
  catId: string;
  accountRevision?: string;
  credentialVersion?: string;
  providerId?: string;
  /** Frozen execution model (AGY profile model or Kimi effective requested model). */
  model?: string;
  /** Frozen AGY quota pool proven at execution admission. */
  agyPool?: AgyCapacityPoolKind;
  /** Frozen member carrier for provider-specific attribution (e.g. Kimi CLI vs ACP). */
  carrier?: CatConfig['carrier'];
  /** Frozen CLI config args for provider-specific attribution (e.g. Kimi --model / --config-file). */
  cliConfigArgs?: readonly string[];
  /** Frozen member env overrides for provider-specific attribution. */
  memberEnv?: Readonly<Record<string, unknown>>;
  /** Non-secret frozen Kimi launch path/host keys resolved at execution admission. */
  kimiLaunchEnv?: Readonly<Record<string, string>>;
  /** Frozen native Kimi shareDir captured by KimiAgentService.captureInvocationOptions. */
  frozenKimiShareDir?: string;
  /** Frozen child launch cwd (thread workingDirectory) for resolving relative Kimi paths at C. */
  kimiLaunchBaseDir?: string;
  /** Frozen configuration source (e.g. native_tool) for provider-specific attribution. */
  configurationSource?: CatConfig['configurationSource'];
}

interface ProjectedAccountEntry {
  clientId?: string;
  principalPinned?: boolean;
  bindingRevision?: string;
  capacity: RoutingAccountCapacityV1;
  claude?: Awaited<ReturnType<typeof readClaudeRoutingAccount>>;
  agy?: AgyRoutingAccountReading;
  kimi?: KimiRoutingAccountReading;
}

async function resolveAccountEntry(input: {
  ref: string;
  store: ReturnType<typeof readAccountStoreSnapshot>;
  projectRoot: string;
  observedAt: number;
  budgetMs: number;
  activeFamilies: ReadonlySet<string>;
  claudeRefs: readonly string[];
  agyRefs: readonly string[];
  kimiRefs: readonly string[];
  agyOwnerOptions?: AgyQuotaOwnerOptions;
  kimiOwnerOptions?: KimiRoutingOwnerOptions;
}): Promise<[string, ProjectedAccountEntry] | null> {
  const { ref, store, projectRoot, observedAt, budgetMs } = input;
  try {
    const entry = store.resolve(ref);
    const family = entry.account?.clientId ?? builtinAccountFamilyForRef(ref);
    if (family && !input.activeFamilies.has(family)) return null;
    const claudeProfile =
      family === 'anthropic' || (!entry.account && input.claudeRefs.includes(ref))
        ? resolveByAccountRef(projectRoot, ref)
        : undefined;
    if (claudeProfile?.client === 'anthropic' && claudeProfile.authType === 'oauth' && !claudeProfile.baseUrl) {
      const outcome = await readWithinBudget(
        readClaudeRoutingAccount(claudeProfile, projectRoot, observedAt),
        budgetMs,
      );
      if (outcome.timedOut) {
        return [ref, { clientId: 'anthropic', principalPinned: false, capacity: unknown('source_unavailable') }];
      }
      const claude = outcome.value;
      return [
        ref,
        {
          clientId: 'anthropic',
          principalPinned: !!claude.owner.credentialVersion,
          bindingRevision: claude.capacity.bindingRevision,
          capacity: claude.capacity,
          claude,
        },
      ];
    }
    if (family === 'google' || (!entry.account && input.agyRefs.includes(ref))) {
      const agyOptions: AgyQuotaOwnerOptions = { ...input.agyOwnerOptions, timeoutMs: budgetMs };
      const outcome = await readWithinBudget(
        readAgyRoutingAccount(ref, projectRoot, entry.account?.displayName, agyOptions),
        budgetMs,
      );
      if (outcome.timedOut) {
        return [ref, { clientId: 'google', principalPinned: false, capacity: unknown('source_unavailable') }];
      }
      const agy = outcome.value;
      if (agy) {
        return [
          ref,
          {
            clientId: 'google',
            principalPinned: !!agy.owner.credentialVersion,
            bindingRevision: agy.owner.accountRevision,
            capacity: {
              state: 'unknown',
              reason: 'no_supported_pool',
              windows: [],
              bindingRevision: agy.owner.accountRevision,
            },
            agy,
          },
        ];
      }
      if (entry.account) {
        return [
          ref,
          { clientId: entry.account.clientId, principalPinned: false, capacity: unknown('provider_unverified') },
        ];
      }
      return null;
    }
    if (family === 'kimi' || (!entry.account && input.kimiRefs.includes(ref))) {
      const kimi = readKimiRoutingAccount(
        ref,
        projectRoot,
        observedAt,
        entry.account?.displayName,
        input.kimiOwnerOptions,
      );
      if (kimi) {
        return [
          ref,
          {
            clientId: 'kimi',
            principalPinned: !!kimi.owner.credentialVersion,
            bindingRevision: kimi.capacity.bindingRevision,
            capacity: kimi.capacity,
            kimi,
          },
        ];
      }
      if (entry.account) {
        return [
          ref,
          { clientId: entry.account.clientId, principalPinned: false, capacity: unknown('provider_unverified') },
        ];
      }
      return null;
    }
    if (entry.account) {
      const capacity = projectAccount(ref, entry.account, projectRoot, observedAt);
      return [
        ref,
        {
          clientId: entry.account.clientId,
          principalPinned: Boolean(entry.account.codex?.identity),
          bindingRevision: capacity.bindingRevision,
          capacity,
        },
      ];
    }
    return null;
  } catch {
    // Ref-specific rejection is isolated. No store exception text/private identity enters routing truth.
    return [ref, { capacity: unknown('account_unavailable') }];
  }
}

function projectAgyCatCapacity(input: {
  catId: string;
  config: CatConfig;
  ref: string | undefined;
  bound: ProjectedAccountEntry | undefined;
  execution: RoutingExecutionBindingProof | undefined;
  accounts: Map<string, ProjectedAccountEntry>;
  observedAt: number;
}): Pick<RoutingCandidateBindingV1, 'provenQuotaPools' | 'capacityFacts'> {
  const { catId, config, ref, bound, execution, accounts, observedAt } = input;
  if (!execution && !isAgyRoutingCat(catId, config)) {
    return {
      provenQuotaPools: [],
      capacityFacts: {
        v: 1,
        current: unknown(ref ? 'provider_unverified' : 'binding_unknown'),
        switchRequired: [],
      },
    };
  }
  const targetPool = execution ? resolveAgyExecutionPool(execution) : resolveAgyCatPool(config);
  if (!targetPool) {
    return {
      provenQuotaPools: [],
      capacityFacts: {
        v: 1,
        current: unknown(execution ? 'execution_binding_changed' : 'no_supported_pool'),
        switchRequired: [],
      },
    };
  }
  let current: RoutingAccountCapacityV1 =
    bound?.clientId === 'google' && bound.agy
      ? projectAgyPoolCapacity(bound.agy, targetPool, observedAt)
      : bound?.clientId === 'google'
        ? bound.capacity
        : unknown(ref ? 'account_unavailable' : 'binding_unknown');
  if (
    execution &&
    (current.state !== 'unknown' || current.windows.length > 0) &&
    (!bound?.principalPinned ||
      !execution.accountRevision ||
      current.bindingRevision !== execution.accountRevision ||
      (bound.agy && execution.credentialVersion !== bound.agy.owner.credentialVersion))
  ) {
    current = unknown('execution_binding_changed');
  }
  const boundCredentialVersion = bound?.agy?.owner.credentialVersion;
  const switchRequired: RoutingAccountCapacityV1[] = [];
  for (const [otherRef, account] of accounts.entries()) {
    if (otherRef === ref || account.clientId !== 'google' || !account.agy) continue;
    if (boundCredentialVersion && account.agy.owner.credentialVersion === boundCredentialVersion) continue;
    const projected = projectAgyPoolCapacity(account.agy, targetPool, observedAt);
    if (projected.state !== 'unknown') switchRequired.push(projected);
    if (switchRequired.length >= 8) break;
  }
  return {
    provenQuotaPools: [],
    capacityFacts: { v: 1, current, switchRequired },
  };
}

function collectActiveFamilies(
  configs: Record<string, CatConfig>,
  executionBindings?: readonly RoutingExecutionBindingProof[],
): Set<string> {
  const families = new Set<string>();
  for (const config of Object.values(configs)) {
    families.add(config.clientId);
    const provider = config.provider?.trim();
    if (provider) families.add(provider);
  }
  for (const proof of executionBindings ?? []) {
    if (proof.providerId) families.add(proof.providerId);
  }
  return families;
}

/** One physical account-store snapshot per catalog read; no F293 writer or extra ledger. */
export async function readAccountRoutingCapacity(input: {
  projectRoot: string;
  configs: Record<string, CatConfig>;
  observedAt: number;
  executionBindings?: readonly RoutingExecutionBindingProof[];
  accountReadBudgetMs?: number;
  agyOwnerOptions?: AgyQuotaOwnerOptions;
  kimiOwnerOptions?: KimiRoutingOwnerOptions;
}): Promise<Map<string, Pick<RoutingCandidateBindingV1, 'provenQuotaPools' | 'capacityFacts'>>> {
  const store = readAccountStoreSnapshot(input.projectRoot);
  const budgetMs = input.accountReadBudgetMs ?? ROUTING_ACCOUNT_READ_BUDGET_MS;
  const activeFamilies = collectActiveFamilies(input.configs, input.executionBindings);

  const claudeRefs = Object.entries(input.configs).flatMap(([catId, config]) =>
    config.clientId === 'anthropic'
      ? [resolveBoundAccountRefForCat(input.projectRoot, catId, config)].filter((ref): ref is string => !!ref)
      : [],
  );
  if (activeFamilies.has('anthropic')) claudeRefs.push('claude');

  const agyRefs = Object.entries(input.configs).flatMap(([catId, config]) =>
    isAgyRoutingCat(catId, config)
      ? [resolveBoundAccountRefForCat(input.projectRoot, catId, config)].filter((ref): ref is string => !!ref)
      : [],
  );
  if (Object.entries(input.configs).some(([catId, config]) => isAgyRoutingCat(catId, config))) {
    agyRefs.push(builtinAccountIdForClient('google') ?? 'gemini');
  }

  const kimiRefs = Object.entries(input.configs).flatMap(([catId, config]) =>
    config.clientId === 'kimi'
      ? [resolveBoundAccountRefForCat(input.projectRoot, catId, config)].filter((ref): ref is string => !!ref)
      : [],
  );
  if (activeFamilies.has('kimi')) {
    kimiRefs.push(builtinAccountIdForClient('kimi') ?? 'kimi');
  }

  const sortedRefs = [...new Set([...store.refs, ...claudeRefs, ...agyRefs, ...kimiRefs])].sort();
  const resolvedEntries = await Promise.all(
    sortedRefs.map((ref) =>
      resolveAccountEntry({
        ref,
        store,
        projectRoot: input.projectRoot,
        observedAt: input.observedAt,
        budgetMs,
        activeFamilies,
        claudeRefs,
        agyRefs,
        kimiRefs,
        agyOwnerOptions: input.agyOwnerOptions,
        kimiOwnerOptions: input.kimiOwnerOptions,
      }),
    ),
  );
  const accounts = new Map<string, ProjectedAccountEntry>(
    resolvedEntries.filter((item): item is [string, ProjectedAccountEntry] => item !== null),
  );
  return new Map(
    Object.entries(input.configs).map(([catId, config]) => {
      const configuredRef = usesNativeToolConfiguration(config)
        ? undefined
        : resolveBoundAccountRefForCat(input.projectRoot, catId, config);
      const execution = input.executionBindings?.find((proof) => proof.catId === catId);
      const frozen = execution?.accountRevision
        ? [...accounts.entries()].find(
            ([, entry]) => (entry.bindingRevision ?? entry.capacity.bindingRevision) === execution.accountRevision,
          )
        : undefined;
      const ref = frozen?.[0] ?? configuredRef;
      const bound = ref ? accounts.get(ref) : undefined;
      const providerId = execution?.providerId ?? (config.provider?.trim() || config.clientId);

      if (providerId === 'google') {
        return [
          catId,
          projectAgyCatCapacity({
            catId,
            config,
            ref,
            bound,
            execution,
            accounts,
            observedAt: input.observedAt,
          }),
        ];
      }

      let current =
        bound?.clientId === providerId ? bound.capacity : unknown(ref ? 'account_unavailable' : 'binding_unknown');
      if (bound?.claude && ref && !store.resolve(ref).account?.claude && hasClaudeQuotaAuthOverride(config.env))
        current = unknown('principal_unverified');
      if (
        bound?.kimi &&
        !isKimiManagedQuotaSourceProven({
          sampledShareDir: bound.kimi.shareDir,
          sampledCredentialVersion: bound.kimi.owner.credentialVersion,
          catId,
          carrier: execution ? execution.carrier : config.carrier,
          defaultModel: execution ? execution.model : config.defaultModel,
          model: execution ? execution.model : undefined,
          cliConfigArgs: execution ? execution.cliConfigArgs : config.cliConfigArgs,
          memberEnv: execution ? execution.memberEnv : config.env,
          accountEnv: bound.kimi.accountEnv,
          resolvedLaunchEnv: execution ? execution.kimiLaunchEnv : undefined,
          frozenKimiShareDir: execution ? execution.frozenKimiShareDir : undefined,
          launchBaseDir: execution ? execution.kimiLaunchBaseDir : undefined,
          configurationSource: execution ? execution.configurationSource : config.configurationSource,
          hostEnv: input.kimiOwnerOptions?.hostEnv,
          platform: input.kimiOwnerOptions?.platform,
        })
      ) {
        current = unknown(execution ? 'execution_binding_changed' : 'principal_unverified');
      }
      if (
        execution &&
        (current.state !== 'unknown' || current.windows.length > 0) &&
        // Legacy native launch revisions contain paths, not principal identity. They cannot prove C's quota.
        (!bound?.principalPinned ||
          !execution.accountRevision ||
          current.bindingRevision !== execution.accountRevision ||
          (bound.claude && execution.credentialVersion !== bound.claude.owner.credentialVersion) ||
          (bound.kimi && execution.credentialVersion !== bound.kimi.owner.credentialVersion))
      )
        current = unknown('execution_binding_changed');
      const boundKimiCv = bound?.kimi?.owner.credentialVersion;
      const switchRequired = [...accounts.entries()]
        .filter(
          ([otherRef, account]) =>
            otherRef !== ref &&
            account.clientId === providerId &&
            account.capacity.state !== 'unknown' &&
            !(boundKimiCv && account.kimi?.owner.credentialVersion === boundKimiCv),
        )
        .slice(0, 8)
        .map(([, account]) => account.capacity);
      return [
        catId,
        {
          // Even codex-main is only an account observation. No current producer proves
          // the provider-issued limitId consumed by this exact frozen execution.
          provenQuotaPools: [],
          capacityFacts: { v: 1 as const, current, switchRequired },
        },
      ];
    }),
  );
}
