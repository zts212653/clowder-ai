import { createHash } from 'node:crypto';
import type { SharedInvocationContext } from '@cat-cafe/mcp-server/dist/shared-invocation-context.js';
import {
  type CatConfig,
  type CliEffortPreset,
  type ClientId,
  type CodexSpeedValue,
  type ExecutionAccountSnapshot,
  type ExecutionProfile,
  projectMemberProfiles,
  type RoleProfile,
  type SessionRecord,
} from '@cat-cafe/shared';
import type { FrozenL0Input } from '@cat-cafe/shared/l0-input';
import {
  type RuntimeProviderProfile,
  resolveBuiltinClientForProvider,
  resolveByAccountRef,
  validateRuntimeProviderBinding,
} from '../../../../../config/account-resolver.js';
import { AccountStoreVerdictError } from '../../../../../config/account-store-format.js';
import { resolveAgyFileAccountOwner } from '../../../../../config/agy-quota-identity.js';
import {
  resolveBoundAccountRefForCat,
  usesNativeToolConfiguration,
} from '../../../../../config/cat-account-binding.js';
import { getRegisteredAcpConfig } from '../../../../../config/cat-config-loader.js';
import { resolveCatRuntimeAccount } from '../../../../../config/cat-runtime-account.js';
import { nativeClaudeQuotaSourceKnown } from '../../../../../config/claude-quota-source.js';
import { claudeExecutionAccountSnapshot } from '../../../../../config/claude-token-account.js';
import {
  type CodexAccountLaunchDescriptor,
  resolveCodexAccountLaunch,
} from '../../../../../config/codex-account-launch.js';
import { type CodexLaunchPolicy, captureCodexLaunchPolicy } from '../../../../../config/codex-cli.js';
import { codexExecutionAccountSnapshot } from '../../../../../config/codex-execution-account.js';
import { isKimiManagedOAuthDirectory } from '../../../../../config/native-accounts/kimi-managed-oauth.js';
import { resolveActiveProjectRoot } from '../../../../../utils/active-project-root.js';
import {
  agyAdapterRef,
  dshDesktopAdapterRef,
  kimiAdapterRef,
  resolveRuntimeMemberSessionRef,
} from '../../../../plugin/declared/agent-adapter-official-clients.js';
import type { AgentService, AgentServiceOptions } from '../../types.js';
import { sessionImplementationKey } from '../session-contract/implementation-registry.js';
import { resolveSavedAgentProvider } from '../session-contract/plugin-agent-provider.js';
import { captureExecutionEnvironment } from './execution-environment.js';
import type { FrozenExecutionWorkspace } from './execution-workspace.js';
import type { NativeSessionFragment } from './lifecycle/turn-lifecycle-hooks.js';
import {
  captureMemberExecutionPreferences,
  type MemberExecutionPreferences,
} from './native-session/member-execution-preferences.js';

/** A Host-admitted, execution-local choice. It never writes the member catalog. */
export interface ExecutionAccountSelection {
  readonly accountRef: string;
  readonly authType: 'oauth' | 'api_key';
  readonly expectedRevision?: string;
}

export interface FrozenExecutionBinding {
  /** Pure role semantics reference; not the actual client instruction digest or CompatKey. */
  readonly personaDigest?: string;
  readonly hostExecutionBoundary?: Readonly<NonNullable<SessionRecord['hostExecutionBoundary']>>;
  readonly implementation?: ReturnType<NonNullable<AgentService['implementationSnapshot']>>;
  readonly sharedMcpLaunch?: Readonly<{ transport: string; context?: SharedInvocationContext }>;
  readonly accountEnv?: Record<string, string>;
  readonly providerOptions?: Readonly<
    Pick<
      AgentServiceOptions,
      | 'frozenAcpMcpServers'
      | 'frozenAcpMcpIssues'
      | 'frozenAcpMcpCurrentness'
      | 'frozenNativeMcpConfig'
      | 'frozenCodexMcpInput'
      | 'codexOrdinaryNativeProfile'
    >
  >;
  readonly codexLaunchPolicy?: CodexLaunchPolicy;
  readonly threadPreferences?: Readonly<{
    reasoningEffortOverride?: CliEffortPreset;
    speedOverride?: CodexSpeedValue;
    effortReadFailed: boolean;
    speedReadFailed: boolean;
  }>;
  readonly executionPreferences?: MemberExecutionPreferences;
  readonly frozenL0Input?: FrozenL0Input;
  readonly nativeL0Baseline?: FrozenL0Input;
  readonly nativeSessionFragments?: readonly NativeSessionFragment[];
  readonly memberRegistryRevision?: number;
  readonly catConfig?: CatConfig;
  readonly registeredAcpAgentProvider?: CatConfig['agentProvider'];
  readonly registeredAcpLaunch?: AgentServiceOptions['registeredAcpLaunch'];
  readonly roleProfile?: RoleProfile;
  readonly executionProfile?: ExecutionProfile;
  readonly workspace: FrozenExecutionWorkspace;
  readonly projectRoot: string;
  readonly effectiveAccountRef?: string;
  readonly resolvedAccount: RuntimeProviderProfile | null;
  readonly codexAccountLaunch?: CodexAccountLaunchDescriptor;
  readonly executionAccount?: ExecutionAccountSnapshot;
}

function memberPersonaDigest(profile: RoleProfile): string {
  const semantics = {
    id: profile.id,
    name: profile.name,
    displayName: profile.displayName,
    nickname: profile.nickname,
    roleDescription: profile.roleDescription,
    personality: profile.personality,
    breedId: profile.breedId,
    relationshipKey: profile.relationshipKey,
    variantLabel: profile.variantLabel,
    breedDisplayName: profile.breedDisplayName,
    teamStrengths: profile.teamStrengths,
    caution: profile.caution,
    restrictions: profile.restrictions,
    strengths: profile.strengths,
  };
  return `sha256:${createHash('sha256').update(JSON.stringify(semantics)).digest('hex')}`;
}

export function deepFreeze<T>(value: T): T {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    for (const child of Object.values(value)) deepFreeze(child);
    Object.freeze(value);
  }
  return value;
}

export function providerProfileAccountSnapshot(
  provider: ClientId,
  account: RuntimeProviderProfile,
): ExecutionAccountSnapshot {
  return Object.freeze({
    accountRef: account.id,
    displayName: account.displayName ?? account.id,
    authType: account.authType,
    accountRevision: createHash('sha256').update(JSON.stringify({ provider, account })).digest('hex'),
  });
}

/** In-memory carrier only: never persist credentials in Queue/TurnExecution provenance. */
export function freezeExecutionAccountBinding(input: {
  catId: string;
  catConfig?: CatConfig;
  model?: string;
  workspace: FrozenExecutionWorkspace;
  accountSelection?: ExecutionAccountSelection;
  providerOptions?: FrozenExecutionBinding['providerOptions'];
  /** Trusted native source. Qualified Kimi only annotates the unchanged Host account; generic ACP owns its account. */
  nativeAccount?: RuntimeProviderProfile | null;
}): FrozenExecutionBinding {
  const selection = input.accountSelection ? { ...input.accountSelection } : undefined;
  if (
    selection &&
    (!input.catConfig ||
      typeof selection.accountRef !== 'string' ||
      !selection.accountRef ||
      selection.accountRef.length > 256 ||
      selection.accountRef.trim() !== selection.accountRef ||
      !['oauth', 'api_key'].includes(selection.authType) ||
      (selection.expectedRevision !== undefined && !/^[a-f0-9]{64}$/.test(selection.expectedRevision)))
  )
    throw new Error('invalid execution account selection');
  const catConfig = input.catConfig
    ? deepFreeze({
        ...structuredClone(input.catConfig),
        ...(selection ? { accountRef: selection.accountRef, accountBindingMode: 'override' as const } : {}),
      })
    : undefined;
  const provider = catConfig?.clientId;
  const client = provider ? resolveBuiltinClientForProvider(provider) : null;
  // An unbound native-tool adapter owns its login (the same ready state detect
  // reports). Only a managed binding keeps the legacy account requirement.
  const unboundNativeTool = usesNativeToolConfiguration(catConfig);
  const agyAdapter =
    !unboundNativeTool &&
    provider === 'acp' &&
    catConfig?.carrier === 'acp' &&
    catConfig.agentProvider === agyAdapterRef;
  const projectRoot = resolveActiveProjectRoot(process.cwd());
  const effectiveAccountRef = resolveBoundAccountRefForCat(projectRoot, input.catId, catConfig);
  let account: RuntimeProviderProfile | null = null;
  try {
    if (
      input.nativeAccount &&
      (!provider ||
        input.nativeAccount.syntheticNative ||
        (!client && input.nativeAccount.persistedClientId !== provider))
    )
      throw new Error('native account carrier mismatch');
    const hostAccount = client
      ? resolveCatRuntimeAccount(projectRoot, input.catId, client, catConfig)
      : provider === 'acp' && effectiveAccountRef && !input.nativeAccount
        ? resolveByAccountRef(projectRoot, effectiveAccountRef)
        : null;
    if (input.nativeAccount && client) {
      const { nativeSourceRevision, ...original } = input.nativeAccount;
      if (
        provider !== 'kimi' ||
        !hostAccount ||
        !/^[a-f0-9]{64}$/.test(nativeSourceRevision ?? '') ||
        JSON.stringify(original) !== JSON.stringify(hostAccount)
      )
        throw new Error('native account carrier mismatch');
      account = { ...hostAccount, nativeSourceRevision };
    } else account = input.nativeAccount ?? hostAccount;
    if (input.nativeAccount && effectiveAccountRef && effectiveAccountRef !== input.nativeAccount.id)
      throw new Error('selected native account is unavailable');
    if (effectiveAccountRef && (client || provider === 'acp') && !account)
      throw new Error(`bound account "${effectiveAccountRef}" not found`);
    const error =
      provider && account
        ? validateRuntimeProviderBinding(provider, account, input.model ?? catConfig?.defaultModel)
        : null;
    if (error) throw new Error(error);
  } catch (error) {
    if (
      error instanceof AccountStoreVerdictError ||
      input.nativeAccount ||
      effectiveAccountRef ||
      (error instanceof Error && /bound provider profile|model ".+" is not available/.test(error.message))
    )
      throw error;
  }
  if (selection && (!account || account.syntheticNative || account.authType !== selection.authType))
    throw new Error('selected account authentication is unavailable or changed');
  if (account?.authType === 'api_key' && !account.apiKey)
    throw new Error(
      `account "${account.id}" is configured as api_key but has no API key set — add the key in Hub > account settings`,
    );
  const activeImplementation = catConfig?.clientId === 'kimi' ? resolveRuntimeMemberSessionRef(catConfig) : undefined;
  const nativeKimi =
    activeImplementation !== undefined && sessionImplementationKey(activeImplementation) === kimiAdapterRef;
  if (nativeKimi && account?.syntheticNative && account.authType === 'oauth' && !effectiveAccountRef) account = null;
  const resolvedAccount = account ? deepFreeze(structuredClone(account)) : null;
  const kimiHome = resolvedAccount?.client === 'kimi' ? resolvedAccount.envVars?.KIMI_CODE_HOME : undefined;
  if (kimiHome && isKimiManagedOAuthDirectory(kimiHome) && catConfig?.agentProvider !== kimiAdapterRef && !nativeKimi)
    throw new Error('受管 Kimi OAuth 私有目录只用于独立 Kimi 插件。');
  if (
    agyAdapter &&
    (!resolvedAccount?.agy ||
      resolvedAccount.client !== 'google' ||
      resolvedAccount.authType !== 'oauth' ||
      resolvedAccount.baseUrl)
  )
    throw new Error('AGY 插件需要受管 AGY OAuth 账号。');
  if (
    !agyAdapter &&
    resolvedAccount?.agy &&
    (catConfig?.agyProfile?.carrier !== 'native' || catConfig.carrier === 'acp')
  )
    throw new Error('F320 AGY 文件登录目前用于 Native；ACP 请继续使用其独立官方登录');
  const accountEnv = captureExecutionEnvironment(catConfig, resolvedAccount, input.model);
  const codexAccountLaunch =
    provider === 'openai' && resolvedAccount
      ? resolveCodexAccountLaunch(resolvedAccount, { cwd: input.workspace.workingProjectRoot })
      : undefined;
  let executionAccount =
    resolvedAccount && codexAccountLaunch
      ? codexExecutionAccountSnapshot(resolvedAccount, codexAccountLaunch)
      : provider === 'anthropic' && resolvedAccount
        ? claudeExecutionAccountSnapshot(resolvedAccount)
        : resolvedAccount
          ? providerProfileAccountSnapshot(provider!, resolvedAccount)
          : undefined;
  if (resolvedAccount?.agy && (agyAdapter || (provider === 'google' && catConfig?.carrier === 'cli'))) {
    const owner = resolveAgyFileAccountOwner(resolvedAccount, resolvedAccount.agy.credentialHome);
    if (!owner?.snapshot.credentialVersion) throw new Error('受管 AGY OAuth 账号未登录。');
    executionAccount = owner.snapshot;
  }
  if (
    provider === 'anthropic' &&
    !resolvedAccount?.claude &&
    !nativeClaudeQuotaSourceKnown(
      input.workspace.workingProjectRoot ?? projectRoot,
      catConfig?.cliConfigArgs ?? [],
      accountEnv,
    ) &&
    executionAccount
  )
    executionAccount = Object.freeze({ ...executionAccount, credentialVersion: undefined });
  if (selection?.expectedRevision !== undefined && selection.expectedRevision !== executionAccount?.accountRevision)
    throw new Error('selected execution account revision changed');
  const projectedProfiles = catConfig ? deepFreeze(projectMemberProfiles(catConfig)) : undefined;
  const registeredAcp =
    catConfig?.carrier === 'acp'
      ? getRegisteredAcpConfig(input.catId, projectRoot, { persistMigrations: false })
      : undefined;
  const registeredAcpAgentProvider = catConfig?.agentProvider === undefined ? registeredAcp?.agentProvider : undefined;
  const chosenAcp = resolveSavedAgentProvider(catConfig?.agentProvider, registeredAcpAgentProvider);
  const savedAgyAcp = provider === 'google' && catConfig?.carrier === 'acp' && chosenAcp === agyAdapterRef;
  const agyProfile = catConfig?.agyProfile;
  // The saved ACP profile owns its login, including when the member uses a builtin OAuth reference.
  if (
    savedAgyAcp &&
    !unboundNativeTool &&
    (!registeredAcp ||
      !agyProfile?.enabled ||
      agyProfile.carrier !== 'acp' ||
      resolvedAccount?.client !== 'google' ||
      resolvedAccount.authType !== 'oauth' ||
      resolvedAccount.agy ||
      resolvedAccount.baseUrl ||
      Object.keys(resolvedAccount.envVars ?? {}).length)
  )
    throw new Error('保存的 AGY ACP 成员需要原官方 ACP 配置和个人 OAuth 账号。');
  const scopedKimiAcp = chosenAcp === kimiAdapterRef && input.nativeAccount?.nativeSourceRevision !== undefined;
  const registeredAcpLaunch =
    registeredAcp && (chosenAcp === dshDesktopAdapterRef || savedAgyAcp || scopedKimiAcp)
      ? deepFreeze({
          projectRoot,
          config: structuredClone(registeredAcp),
          environment: catConfig?.env,
          ...(chosenAcp === dshDesktopAdapterRef ? { executionApproval: catConfig?.executionApproval } : {}),
          ...(savedAgyAcp ? { agyProfile, executionApproval: catConfig?.executionApproval } : {}),
        })
      : undefined;
  return Object.freeze({
    catConfig,
    ...(registeredAcpAgentProvider === undefined ? {} : { registeredAcpAgentProvider }),
    ...(registeredAcpLaunch === undefined ? {} : { registeredAcpLaunch }),
    ...(input.providerOptions ? { providerOptions: deepFreeze(input.providerOptions) } : {}),
    ...(provider === 'openai' ? { codexLaunchPolicy: captureCodexLaunchPolicy() } : {}),
    ...(catConfig
      ? { executionPreferences: captureMemberExecutionPreferences(input.catId, catConfig, input.model) }
      : {}),
    ...(projectedProfiles
      ? { ...projectedProfiles, personaDigest: memberPersonaDigest(projectedProfiles.roleProfile) }
      : {}),
    workspace: input.workspace,
    projectRoot,
    effectiveAccountRef,
    resolvedAccount,
    ...(Object.keys(accountEnv).length > 0 ? { accountEnv: deepFreeze(accountEnv) } : {}),
    ...(codexAccountLaunch ? { codexAccountLaunch } : {}),
    ...(executionAccount ? { executionAccount } : {}),
  });
}
