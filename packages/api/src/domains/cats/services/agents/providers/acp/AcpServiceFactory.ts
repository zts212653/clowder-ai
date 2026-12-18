import { basename } from 'node:path';
import type { CatConfig } from '@cat-cafe/shared';
import type { FastifyBaseLogger } from 'fastify';
import {
  type RuntimeProviderProfile,
  resolveBuiltinClientForProvider,
  resolveByAccountRef,
  resolveForClient,
  validateRuntimeProviderBinding,
} from '../../../../../../config/account-resolver.js';
import { AccountStoreVerdictError } from '../../../../../../config/account-store-format.js';
import { resolveBoundAccountRefForCat } from '../../../../../../config/cat-account-binding.js';
import type { AcpVariantConfig } from '../../../../../../config/cat-config-loader.js';
import { resolveContextCapacity } from '../../../../../../config/context-capacity.js';
import { resolveEffectiveOpenCodeModel } from '../../../../../../config/opencode-model.js';
import { saveSpan } from '../../../../../../utils/member-save-diagnostics.js';
import type { AgentRegistrationFailure } from '../../registry/AgentServiceUnavailableError.js';
import { prepareDshSecretPatch, verifyDshSecretPatch } from '../dsh-secret-patch.js';
import { ensureKimiSecretHooks } from '../kimi-secret-hooks.js';
import { prepareOpenCodeAcpSpawnConfig } from '../opencode-acp-spawn-config.js';
import { piBridgeStorageArgs } from '../pi/pi-bridge-launch.js';
import { AcpAgentService } from './AcpAgentService.js';
import { AcpClient } from './AcpClient.js';
import { AcpHttpStreamClient } from './AcpHttpStreamClient.js';
import { AcpProcessPool, DEFAULT_ACP_IDLE_TTL_MS } from './AcpProcessPool.js';
import { resolveAcpBootstrapCwd } from './acp-bootstrap-cwd.js';
// resolveAcpMcpServers + resolveDisabledServerIds moved to AcpAgentService.invoke()
// for invoke-time resolution (#712 P1-1).
import { createAcpPoolSpawnSignature } from './acp-pool-signature.js';
import { skipAcpProfile } from './acp-registration-failure.js';
import { tryPrepareAcpProcessEnv } from './acp-spawn-env.js';
import { denyAgyAcpPermission } from './agy/agy-acp-permission.js';
import { prepareAgyAcpProfile } from './agy/agy-acp-profile.js';
import type { AgyAcpConfig } from './agy/agy-acp-session.js';
import {
  type AcpBootstrapContext,
  resolveAcpBootstrap,
  type VerifiedAcpBootstrapContext,
  verifyAcpBootstrap,
} from './bootstrap/acp-bootstrap-context.js';
import {
  dshOmitsAcpSessionMcp,
  isDshHarnessCommand,
  mintDshCredentialFile,
  prepareDshAcpSpawnForProject,
} from './dsh-acp-bootstrap.js';
import { pendingAcpPoolRetirement, trackAcpPoolRetirement } from './pool/acp-pool-retirement-registry.js';
import {
  type AcpServicePoolLease,
  bindAcpServicePoolLease,
  retainAcpServicePool,
  retireAcpServicePool,
} from './pool/acp-service-pool-lease.js';
import { applyZcodeHarnessSpawn, isZcodeHarnessCommand, zcodeUnreadyMessage } from './zcode/zcode-acp-bootstrap.js';

export type AcpPoolRegistry = Map<string, AcpProcessPool>;

/** Official mcode entry, including the Node pin needed by its native SQLite dependency. */
function isMcodeAcpLaunch(acpConfig: Pick<AcpVariantConfig, 'command' | 'startupArgs'>): boolean {
  const command = basename(acpConfig.command.replaceAll('\\', '/')).replace(/\.(?:cmd|exe)$/i, '');
  if (command === 'mcode') return true;
  const entry = acpConfig.startupArgs?.[0];
  return (
    command === 'node' &&
    typeof entry === 'string' &&
    acpConfig.startupArgs?.[1] === 'acp' &&
    /(?:^|[/\\])node_modules[/\\]@minimax-ai[/\\]code[/\\]cli\.js$/.test(entry)
  );
}

/**
 * DSH background turns and ZCode native warm sessions outlive a Hub lease.
 * Their attempt-scoped authority requires a fresh carrier. Catalog config
 * cannot opt either provider back into multiplexing.
 */
export function resolveEffectiveAcpSupportsMultiplexing(
  acpConfig: Pick<AcpVariantConfig, 'command' | 'supportsMultiplexing'>,
): boolean {
  if (isDshHarnessCommand(acpConfig.command) || isZcodeHarnessCommand(acpConfig.command)) return false;
  return acpConfig.supportsMultiplexing === true;
}

export interface CreateAcpServiceForConfigInput {
  projectRoot: string;
  profileId: string;
  config: CatConfig;
  /** Effective model resolved once by registry construction (env override included). */
  effectiveModel: string;
  acpConfig: AcpVariantConfig;
  poolRegistry: AcpPoolRegistry;
  log: Pick<FastifyBaseLogger, 'info' | 'warn'>;
  /** Tests supply an owned throwaway root; production uses the platform default. */
  bootstrapRoot?: string;
  /** Carry a safe registration failure to the router while leaving this service absent. */
  onUnavailable?: (reason: AgentRegistrationFailure) => void;
}

interface AcpAccountContext {
  accountRef?: string;
  account: RuntimeProviderProfile | null;
}

interface AcpSpawnContext {
  antigravity?: AgyAcpConfig;
  env?: Record<string, string>;
  sessionModel?: string;
  openCodeRuntimeConfig: unknown;
  contextPolicy: AcpContextPolicy | null;
}

interface AcpContextPolicy {
  windowTokens: number | null;
  inputCeilingTokens: number | null;
  source: string;
}

const CONTEXT_POLICY_ACP_CLIENTS = new Set(['opencode', 'google', 'kimi']);

function resolveAcpContextPolicy(config: CatConfig, effectiveModel: string): AcpContextPolicy | null {
  if (!CONTEXT_POLICY_ACP_CLIENTS.has(config.clientId)) return null;
  const legacyCap = (config.cli as { contextWindow?: number } | undefined)?.contextWindow;
  const capacity = resolveContextCapacity({
    catId: config.id,
    memberWindowTokens: config.contextWindow ?? (legacyCap && legacyCap > 0 ? legacyCap : undefined),
    model: effectiveModel,
  });
  const resolved = capacity.source !== 'unresolved';
  return {
    windowTokens: resolved ? capacity.windowTokens : null,
    inputCeilingTokens: resolved ? capacity.inputCeilingTokens : null,
    source: capacity.source,
  };
}

function resolveAcpAccount(projectRoot: string, config: CatConfig): AcpAccountContext {
  if (config.configurationSource === 'native_tool' && !config.accountRef) return { account: null };
  const catId = config.id;
  const accountRef = resolveBoundAccountRefForCat(projectRoot, catId, config);
  const builtinClient = resolveBuiltinClientForProvider(config.clientId);
  const account = builtinClient
    ? resolveForClient(projectRoot, builtinClient, accountRef)
    : accountRef
      ? resolveByAccountRef(projectRoot, accountRef)
      : null;
  return { accountRef, account };
}

async function prepareAcpSpawnContext(
  input: CreateAcpServiceForConfigInput,
  bootstrap: AcpBootstrapContext,
  accountContext: AcpAccountContext,
  extraEnv?: Record<string, string>,
): Promise<AcpSpawnContext | null> {
  const { config, profileId } = input;
  const catId = config.id;
  if (config.agyProfile?.carrier === 'acp') {
    try {
      if (
        config.clientId !== 'google' ||
        input.acpConfig.transport === 'httpstream' ||
        (accountContext.account &&
          (accountContext.account.authType !== 'oauth' || Object.keys(accountContext.account.envVars ?? {}).length))
      ) {
        throw new Error('AGY official ACP requires Google personal OAuth over stdio without account overrides');
      }
      const prepared = await prepareAgyAcpProfile({
        catId,
        model: input.effectiveModel,
        projectRoot: bootstrap.projectRoot,
        profile: config.agyProfile,
      });
      return { ...prepared, sessionModel: input.effectiveModel, openCodeRuntimeConfig: null, contextPolicy: null };
    } catch (err) {
      return skipAcpProfile(
        input,
        'invalid-spawn-env',
        { err, catId, profileId, accountRef: accountContext.accountRef },
        'ACP registry sync skipped member due to invalid AGY profile',
      );
    }
  }
  const acpEnvResult = tryPrepareAcpProcessEnv({
    clientId: config.clientId,
    provider: config.provider,
    command: input.acpConfig.command,
    baseModel: bootstrap.model,
    account: accountContext.account,
  });
  if (!acpEnvResult.ok) {
    return skipAcpProfile(
      input,
      'invalid-spawn-env',
      { err: acpEnvResult.error, catId, profileId, accountRef: accountContext.accountRef },
      'ACP registry sync skipped member due to invalid spawn env',
    );
  }
  let acpSpawnEnv: Record<string, string> | undefined = acpEnvResult.env;
  if (extraEnv) acpSpawnEnv = { ...(acpSpawnEnv ?? {}), ...extraEnv };
  if (config.clientId === 'kimi') await ensureKimiSecretHooks(acpSpawnEnv ?? {});

  let openCodeAcpSpawnConfig: Awaited<ReturnType<typeof prepareOpenCodeAcpSpawnConfig>>;
  const contextPolicy = resolveAcpContextPolicy(config, input.effectiveModel);
  if (config.clientId === 'kimi' && contextPolicy?.windowTokens) {
    // kimi-code's ACP server creates sessions through the same KimiCLI.create()
    // path as the CLI. KIMI_MODEL_MAX_CONTEXT_SIZE is its supported model-window
    // override, so keep the member policy process-scoped instead of mutating the
    // user's shared ~/.kimi-code/config.toml.
    acpSpawnEnv = {
      ...(acpSpawnEnv ?? {}),
      KIMI_MODEL_MAX_CONTEXT_SIZE: String(contextPolicy.windowTokens),
    };
  }
  try {
    openCodeAcpSpawnConfig = await prepareOpenCodeAcpSpawnConfig({
      projectRoot: bootstrap.projectRoot,
      profileId,
      clientId: config.clientId,
      providerName: config.provider,
      defaultModel: input.effectiveModel,
      account: accountContext.account,
    });
  } catch (err) {
    return skipAcpProfile(
      input,
      'invalid-opencode-spawn-config',
      { err, catId, profileId, accountRef: accountContext.accountRef },
      'ACP registry sync skipped member due to invalid OpenCode spawn config',
    );
  }

  let sessionModel = bootstrap.model;
  if (openCodeAcpSpawnConfig) {
    sessionModel = openCodeAcpSpawnConfig.runtimeConfigSummary.model ?? sessionModel;
    acpSpawnEnv = { ...(acpSpawnEnv ?? {}), ...openCodeAcpSpawnConfig.env };
    input.log.info(
      {
        catId,
        profileId,
        configPath: openCodeAcpSpawnConfig.configPath,
        runtimeConfigSummary: openCodeAcpSpawnConfig.runtimeConfigSummary,
      },
      'ACP OpenCode: prepared spawn runtime config',
    );
  }

  return {
    env: acpSpawnEnv,
    sessionModel,
    openCodeRuntimeConfig: openCodeAcpSpawnConfig?.runtimeConfigSummary ?? null,
    contextPolicy,
  };
}

async function ensureAcpPool(
  input: CreateAcpServiceForConfigInput,
  bootstrap: VerifiedAcpBootstrapContext,
  spawn: AcpSpawnContext,
): Promise<{ pool: AcpProcessPool; lease: AcpServicePoolLease }> {
  const { profileId, acpConfig, poolRegistry } = input;
  const spawnSignature = createAcpPoolSpawnSignature({
    command: bootstrap.command,
    args: bootstrap.args,
    cwd: bootstrap.cwd,
    bootstrapIsolation: bootstrap.isolation,
    env: spawn.env ?? null,
    openCodeRuntimeConfig: spawn.openCodeRuntimeConfig,
    contextPolicy: spawn.contextPolicy,
    maxLiveProcesses: acpConfig.pool?.maxLiveProcesses ?? 3,
    idleTtlMs: acpConfig.pool?.idleTtlMs ?? DEFAULT_ACP_IDLE_TTL_MS,
    transport: acpConfig.transport ?? 'stdio',
    supportsMultiplexing: resolveEffectiveAcpSupportsMultiplexing(acpConfig),
    protocolAdapter: acpConfig.protocolAdapter,
    ...(spawn.antigravity ? { sessionPolicy: { provider: 'antigravity', profile: spawn.antigravity.profile } } : {}),
  });

  const existingPool = poolRegistry.get(profileId);
  if (existingPool && existingPool.spawnSignature !== spawnSignature) {
    const retirement = retireAcpServicePool(existingPool, () => existingPool.retireWhenIdle());
    trackAcpPoolRetirement(poolRegistry, profileId, retirement.completion);
    poolRegistry.delete(profileId);
  }

  const activePool = poolRegistry.get(profileId);
  if (activePool) return { pool: activePool, lease: retainAcpServicePool(poolRegistry, profileId, activePool, false) };

  const pool = new AcpProcessPool(
    {
      maxLiveProcesses: acpConfig.pool?.maxLiveProcesses ?? 3,
      idleTtlMs: acpConfig.pool?.idleTtlMs ?? DEFAULT_ACP_IDLE_TTL_MS,
      healthCheckIntervalMs: 30_000,
    },
    spawn.antigravity
      ? {
          ...acpConfig,
          supportsMultiplexing: false,
          rejectActiveSessionLease: true,
        }
      : {
          ...acpConfig,
          ...(isMcodeAcpLaunch(acpConfig) ? { rejectActiveSessionLease: true } : {}),
          // DSH background turns and ZCode native warm sessions outlive a Hub
          // lease; catalog config cannot opt them back into multiplexing.
          supportsMultiplexing: resolveEffectiveAcpSupportsMultiplexing(acpConfig),
        },
    () => {
      const dsh = isDshHarnessCommand(acpConfig.command);
      const retireAfterLease = dsh || isZcodeHarnessCommand(acpConfig.command);
      const env = { ...(spawn.env ?? {}) };
      if (dsh) {
        env.CAT_CAFE_CREDENTIAL_FILE = mintDshCredentialFile(input.projectRoot, input.config.id);
      }
      const clientCfg = {
        command: bootstrap.command,
        args: bootstrap.args,
        // Cold starts must recreate a lost cwd and revalidate its permissions.
        // Existing live processes keep their cwd and drain under pool policy.
        cwd: bootstrap.verifyCwd(),
        ...(process.platform === 'win32' ? { verifyBootstrapCwd: bootstrap.verifyCwd } : {}),
        ...(Object.keys(env).length > 0 ? { env } : {}),
        // DSH/ZCode attempts must never be warm-reused after a lease release.
        ...(retireAfterLease ? { retireAfterLease: true } : {}),
        // iCode fail-closed policy: flagged native effects must never be
        // auto-approved by the generic default (allow) path.
        ...(acpConfig.protocolAdapter === 'icode' ? { defaultPermissionDecision: 'reject' as const } : {}),
        ...(spawn.antigravity
          ? { inheritParentEnv: false, permissionHandler: denyAgyAcpPermission, antigravityDiagnostics: true }
          : {}),
      };
      return acpConfig.transport === 'httpstream' ? new AcpHttpStreamClient(clientCfg) : new AcpClient(clientCfg);
    },
    spawnSignature,
    pendingAcpPoolRetirement(poolRegistry, profileId),
  );
  poolRegistry.set(profileId, pool);
  return { pool, lease: retainAcpServicePool(poolRegistry, profileId, pool, true) };
}

export async function createAcpServiceForConfig(
  input: CreateAcpServiceForConfigInput,
): Promise<(AcpAgentService & { disposeHostService(): Promise<void> }) | null> {
  const { projectRoot, profileId, config, acpConfig } = input;
  const catId = config.id;
  const effectiveModel =
    config.clientId === 'opencode'
      ? (resolveEffectiveOpenCodeModel(config.provider, input.effectiveModel)?.model ?? input.effectiveModel)
      : input.effectiveModel;
  const effectiveInput = effectiveModel === input.effectiveModel ? input : { ...input, effectiveModel };

  if (acpConfig.transport === 'httpstream' && acpConfig.experimental !== true) {
    return skipAcpProfile(
      input,
      'httpstream-missing-experimental-opt-in',
      { catId, profileId },
      'ACP registry sync skipped member because httpstream transport requires experimental opt-in',
    );
  }

  if (acpConfig.protocolAdapter === 'icode' && acpConfig.transport === 'httpstream') {
    return skipAcpProfile(
      input,
      'icode-requires-stdio',
      { catId, profileId, transport: acpConfig.transport },
      'ACP registry sync skipped iCode member because the icode adapter requires stdio transport',
    );
  }

  const icodeModelProfileId = acpConfig.protocolAdapter === 'icode' ? acpConfig.modelProfileId?.trim() : undefined;
  if (acpConfig.protocolAdapter === 'icode' && !icodeModelProfileId) {
    // Display model (defaultModel/effectiveModel) is not an iCode model profile
    // id. Falling back to it would either fail on session/set_model or leave the
    // provider on its own default while the thread shows a different model.
    return skipAcpProfile(
      input,
      'icode-missing-model-profile',
      { catId, profileId },
      'ACP registry sync skipped iCode member because modelProfileId is required',
    );
  }

  let dshExtraEnv: Record<string, string> | undefined;
  let bootstrap = resolveAcpBootstrap(projectRoot, profileId, acpConfig, effectiveModel);
  if (isDshHarnessCommand(acpConfig.command)) {
    const dshPrepared = await prepareDshAcpSpawnForProject({
      command: acpConfig.command,
      args: acpConfig.startupArgs,
      model: effectiveModel,
      projectRoot: bootstrap.projectRoot,
      bootstrapCwd: resolveAcpBootstrapCwd(bootstrap.projectRoot, profileId),
      mcpWhitelist: acpConfig.mcpWhitelist ?? [],
      mcpSupport: config.mcpSupport !== false,
      catId,
    });
    if (!dshPrepared.ok) {
      return skipAcpProfile(
        input,
        'dsh-acp-unavailable',
        { err: dshPrepared.error, catId, profileId },
        dshPrepared.error.message,
      );
    }
    // DSH env additions ride the spawn env via prepareAcpSpawnContext; the
    // spawn cwd stays owned by the upstream verified-bootstrap model (the dsh
    // composition dir is already absolute inside its command/args).
    dshExtraEnv = dshPrepared.env;
    bootstrap = {
      ...bootstrap,
      command: dshPrepared.command,
      args: dshPrepared.args,
    };
  }
  const zcodePrepared = applyZcodeHarnessSpawn(bootstrap, acpConfig.command);
  if (!zcodePrepared.ok) {
    return skipAcpProfile(
      input,
      'zcode-acp-unavailable',
      { err: zcodePrepared.error, catId, profileId },
      zcodePrepared.error.message,
    );
  }
  bootstrap = zcodePrepared.bootstrap;
  // Harness-prepared env (dsh spawn env + zcode ZCODE_MODEL) must reach both the
  // unready probe and the final spawn env, or a prepared member reports
  // zcode-provider-unready with the model it already resolved.
  const bootstrapExtraEnv: Record<string, string> = {
    ...dshExtraEnv,
    ...(bootstrap as { extraEnv?: Record<string, string> }).extraEnv,
  };
  let accountContext: AcpAccountContext;
  try {
    accountContext = resolveAcpAccount(bootstrap.projectRoot, config);
  } catch (error) {
    if (!(error instanceof AccountStoreVerdictError)) throw error;
    return skipAcpProfile(
      input,
      'rejected-account-binding',
      { catId, profileId, reason: error.message },
      'ACP registry sync skipped member because its account could not be adjudicated',
      error.message,
    );
  }
  if (accountContext.accountRef && !accountContext.account) {
    return skipAcpProfile(
      input,
      'missing-account-binding',
      { catId, profileId, accountRef: accountContext.accountRef },
      'ACP registry sync skipped member because bound accountRef could not be resolved',
    );
  }
  if (accountContext.account) {
    const error = validateRuntimeProviderBinding(config.clientId, accountContext.account, effectiveModel);
    if (error) {
      return skipAcpProfile(
        input,
        'incompatible-account-binding',
        { catId, profileId, accountRef: accountContext.accountRef, error },
        'ACP registry sync skipped member because account identity is incompatible with its destination',
      );
    }
  }
  const spawn = await saveSpan('acp.prepare', () =>
    prepareAcpSpawnContext(effectiveInput, bootstrap, accountContext, bootstrapExtraEnv),
  );
  if (!spawn) return null;
  const zcodeUnready = zcodeUnreadyMessage(acpConfig.command, {
    ...process.env,
    ...bootstrapExtraEnv,
    ...spawn.env,
  });
  if (zcodeUnready) {
    return skipAcpProfile(
      input,
      'zcode-provider-unready',
      { catId, profileId, accountRef: accountContext.accountRef },
      zcodeUnready,
    );
  }
  bootstrap.args = piBridgeStorageArgs(
    bootstrap.command,
    bootstrap.args,
    [bootstrap.projectRoot, catId, profileId, accountContext.accountRef ?? 'native-profile'],
    { ...process.env, ...spawn.env },
  );
  const originalArgs = bootstrap.args;
  bootstrap.args = await prepareDshSecretPatch(bootstrap.command, originalArgs, bootstrap.projectRoot);
  const root = input.bootstrapRoot ?? acpConfig.bootstrapRoot;
  const verified = verifyAcpBootstrap(bootstrap, profileId, root, spawn.env, acpConfig.bootstrapRoot !== undefined);
  if (bootstrap.args !== originalArgs) {
    const patch = bootstrap.args.at(-1);
    if (!patch) throw new Error('secret_dsh_patch_unavailable');
    const verifyCwd = verified.verifyCwd;
    verified.verifyCwd = (...args) => {
      if (!verifyDshSecretPatch(patch)) throw new Error('secret_dsh_patch_changed');
      return verifyCwd(...args);
    };
  }
  const { pool, lease } = await saveSpan('acp.pool', () => ensureAcpPool(effectiveInput, verified, spawn));

  // #712 P1-1: pass whitelist — MCP resolution happens at invoke time in
  // AcpAgentService so capability toggles take effect without registry rebuild.
  return bindAcpServicePoolLease(
    new AcpAgentService({
      ...(isMcodeAcpLaunch(acpConfig) ? { nativeCompaction: 'minimax_code' as const } : {}),
      ...(spawn.antigravity ? { antigravity: spawn.antigravity, agentBusyRetryDelaysMs: [] } : {}),
      catId,
      pool,
      poolKey: bootstrap.poolKey,
      projectRoot: bootstrap.projectRoot,
      mcpWhitelist: acpConfig.mcpWhitelist ?? [],
      providerName: config.clientId === 'acp' ? 'acp' : config.clientId,
      modelName: spawn.sessionModel ?? config.defaultModel ?? 'acp',
      // iCode: modelProfileId is the session/set_model target (iCode model
      // configuration id), distinct from defaultModel (display/audit model name).
      // The factory rejects iCode members without it, so this is always defined.
      sessionModel: acpConfig.protocolAdapter === 'icode' ? icodeModelProfileId : spawn.sessionModel,
      protocolAdapter: acpConfig.protocolAdapter,
      contextBinding: {
        model: effectiveModel,
        ...((config.clientId === 'opencode' || config.clientId === 'kimi') && spawn.contextPolicy?.windowTokens
          ? { windowTokens: spawn.contextPolicy.windowTokens }
          : {}),
        source: 'service_spawn',
      },
      mcpSupport: config.mcpSupport,
      // ZCode is an ordinary member (2026-12-12 parity): session MCP carries
      // the same family servers every other ACP cat receives.
      omitSessionMcpServers: dshOmitsAcpSessionMcp(acpConfig.command),
      // #1186: Thread the member's configured idle TTL to AcpAgentService so
      // promptStream uses it as the authoritative no-event termination threshold.
      idleTtlMs: acpConfig.pool?.idleTtlMs ?? DEFAULT_ACP_IDLE_TTL_MS,
    }),
    lease,
  );
}
