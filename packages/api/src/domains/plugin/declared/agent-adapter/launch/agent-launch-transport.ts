import { createHash } from 'node:crypto';
import { lstat, mkdir, open as openFile, readFile, realpath, unlink } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, parse, relative, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { secretRuntimeScript } from '@cat-cafe/mcp-server/dist/secret-runtime.js';
import { catRegistry, deploymentDefaults } from '@cat-cafe/shared';
import type {
  AgentAdapterEntry,
  AgentAdapterFileResource,
  AgentAdapterLaunchPlan,
  AgentAdapterNativeRuntime,
  AgentAdapterOperation,
  AgentAdapterProcess,
} from '@clowder-ai/agent-contract';
import { resolveByAccountRef } from '../../../../../config/account-resolver.js';
import { resolveAcpBootstrap, verifyAcpBootstrap } from '../../../../../config/acp-bootstrap/acp-bootstrap-context.js';
import {
  currentAcpMcpServers,
  materializeSessionMcpServers,
} from '../../../../../config/capabilities/agent-mcp/acp-mcp-materialization.js';
import { writeSessionCredentialFile } from '../../../../../config/capabilities/agent-mcp/mcp-session-credentials.js';
import {
  captureProviderMcpConfig,
  materializeProviderMcpConfig,
} from '../../../../../config/capabilities/agent-mcp/native-mcp-plan.js';
import { resolveInvokeCapabilityRoot } from '../../../../../config/capabilities/invoke-capability-root.js';
import { pluginMcpEnvironment } from '../../../../../config/capabilities/plugin-mcp-environment.js';
import { usesNativeToolConfiguration } from '../../../../../config/cat-account-binding.js';
import { getRegisteredAcpConfig } from '../../../../../config/cat-config-loader.js';
import { readEffectiveMountRules } from '../../../../../config/mount/mount-rules-store.js';
import { createWin32PrivateDirectory } from '../../../../../config/win32-fs-security.js';
import { resolveDefaultMcpServerPath } from '../../../../../mcp/mcp-server-path.js';
import { resolveCatCafeDataRoot } from '../../../../../utils/cli-process-ownership.js';
import { resolveCliCommand } from '../../../../../utils/cli-resolve.js';
import { findGitBashPath, resolveWindowsSpawnPlan } from '../../../../../utils/cli-spawn-win.js';
import { findMonorepoRoot } from '../../../../../utils/monorepo-root.js';
import { isPathUnderRoots, pathsEqual, validateProjectPath } from '../../../../../utils/project-path.js';
import { buildSkillMountTargets } from '../../../../../utils/skill-mount.js';
import { windowsWorkingDirectory } from '../../../../../utils/windows-provider-host.js';
import { captureExecutionEnvironment } from '../../../../cats/services/agents/invocation/execution-environment.js';
import { HostProviderLaunchRejected } from '../../../../cats/services/agents/session-contract/types.js';
import {
  readVerifiedMessageImages,
  writeVerifiedMessageImages,
} from '../../../../cats/services/agents/verified-message-image-input.js';
import type { PluginInstanceRecord } from '../../../host-inventory/types.js';
import type { AgentAdapterV2HostContext } from '../../agent-adapter-session-provider.js';
import { admitNativeHistoryFiles } from '../admit-native-history-files.js';
import { startAgentApprovalBridge } from '../agent-approval-bridge.js';
import { createAgentFilePorts, ensureAgentProfileDirectory } from '../agent-file-resources.js';
import { readAgentOriginalPreferences } from '../agent-original-preferences.js';
import { captureAgentSessionFileAppend } from '../agent-session-file-append.js';
import { acquireNativeProcessLease } from '../native-profile-lease/acquire.js';
import { isPrivateDirectorySecure } from './agent-adapter-platform-process.js';
import { inspectAgentExistingProfile } from './agent-existing-profile-acl.js';
import {
  createAgentLaunchHome,
  createAgentLaunchProcess,
  isAgentReadWorkspaceSeparated,
  openAgentAccountProfile,
  openAgentNativeProfile,
  readAgentAssetPaths,
  releaseAgentLaunchHome,
} from './agent-launch-gatekeeper.js';
import { captureDeclaredWorkspaceMcp, stageDeclaredWorkspaceMcp } from './agent-workspace-config-lease.js';

type Invoke = (
  action: AgentAdapterOperation,
  params: Record<string, unknown>,
  signal: AbortSignal,
  ports?: AgentAdapterNativeRuntime,
  context?: AgentAdapterV2HostContext,
) => Promise<unknown>;
type LaunchAuthority = {
  instance: Pick<PluginInstanceRecord, 'packageDigest' | 'lifecycleRevision'>;
  lifetime: AbortSignal;
};

function readAgentRoleSetting(role: unknown, field: string): unknown {
  return field.split('.').reduce<unknown>((value, segment) => {
    if (value && typeof value === 'object' && Object.hasOwn(value, segment))
      return (value as Record<string, unknown>)[segment];
    return undefined;
  }, role);
}

export function createAgentLaunchTransport({
  activation,
  packageDigest,
  packageRoot,
  plans,
  fileResources,
  nativeAssets,
  managedProfile,
  protectedNativeReadRoots,
  originalPreferenceDirectory,
  readAuthority,
  assertMember,
  invoke,
}: {
  activation: AbortSignal;
  packageDigest: string;
  packageRoot?: string;
  plans: readonly AgentAdapterLaunchPlan[];
  fileResources?: readonly AgentAdapterFileResource[];
  nativeAssets?: readonly { id: string; path: string }[];
  managedProfile?: {
    scope: 'session' | 'member';
    implementation: string;
    instanceId?: string;
    legacy?: Extract<AgentAdapterEntry, { clientId: string }>['legacyProfile'];
    legacyAccount?: Extract<AgentAdapterEntry, { clientId: string }>['legacyAccountProfiles'];
  };
  protectedNativeReadRoots?: readonly string[];
  originalPreferenceDirectory?: string;
  readAuthority: () => Promise<LaunchAuthority | undefined>;
  assertMember: (context?: AgentAdapterV2HostContext) => void;
  invoke: Invoke;
}) {
  const processes = new Map<string, Set<AgentAdapterProcess>>();
  const profiles = new Map<string, Promise<string>>();
  const isolatedProfiles = new Set<string>();
  const hasProfile = managedProfile || fileResources?.some(({ root }) => root === 'profile');
  const useFrozenAccount = plans.some(
    ({ executable }) => executable.source === 'packageNode' && executable.nativeInput?.useFrozenAccountProfile,
  );

  async function retireSession(sessionId: string, release: boolean) {
    await Promise.all([...(processes.get(sessionId) ?? [])].map((child) => child.terminate()));
    const profile = release ? profiles.get(sessionId) : undefined;
    if (profile) {
      if (!managedProfile || isolatedProfiles.has(sessionId)) await releaseAgentLaunchHome(await profile);
      profiles.delete(sessionId);
      isolatedProfiles.delete(sessionId);
    }
  }

  activation.addEventListener(
    'abort',
    () => {
      const sessions = new Set([...processes.keys(), ...profiles.keys()]);
      void Promise.allSettled([...sessions].map((sessionId) => retireSession(sessionId, true)));
    },
    { once: true },
  );

  async function currentRevision() {
    const authority = await readAuthority();
    activation.throwIfAborted();
    if (authority?.lifetime !== activation || authority.instance.packageDigest !== packageDigest)
      throw new HostProviderLaunchRejected('Agent launch activation changed');
    return authority.instance.lifecycleRevision;
  }

  return async (
    action: AgentAdapterOperation,
    params: Record<string, unknown>,
    signal: AbortSignal,
    context?: AgentAdapterV2HostContext,
  ) => {
    const { sessionId } = params;
    const control = (action === 'fork' || action === 'compact') && context?.action === action;
    const history =
      (action === 'listLocalSessions' || action === 'inspectLocalSession') &&
      context?.action === action &&
      plans.some((plan) => plan.action === action);
    if (action !== 'openSession' && action !== 'startTurn' && !control && !history) {
      try {
        return await invoke(action, params, signal, undefined, context);
      } finally {
        if ((action === 'cancel' || action === 'release') && typeof sessionId === 'string')
          await retireSession(sessionId, action === 'release');
      }
    }

    assertMember(context);
    const mode =
      context?.toolExecutionPolicy?.mode === 'read_only' || (control && context.controlReadOnly)
        ? 'read_only'
        : 'normal';
    const actionPlans = plans.filter((plan) => plan.action === action);
    const scopedMember = context?.toolExecutionPolicy?.mode === 'plugin_native';
    const scopedPlans = actionPlans.filter(
      ({ mode: planMode, executable }) =>
        (planMode ?? 'normal') === mode &&
        Boolean(executable.source === 'packageNode' && executable.nativeInput?.scopedMemberMcp) === scopedMember,
    );
    if (actionPlans.length && scopedPlans.length === 0)
      throw new HostProviderLaunchRejected('Agent launch policy has no admitted plan');
    const imageInput = context?.nativeLaunch?.messageImageInput;
    if (
      context?.hasNonTextContent &&
      scopedPlans.some(
        ({ executable }) =>
          executable.source === 'packageNode' &&
          executable.nativeInput &&
          ((action === 'startTurn' && !executable.nativeInput.messageImages) ||
            !imageInput?.images.length ||
            context.nativeLaunch?.unsupportedFeatures),
      )
    )
      throw new HostProviderLaunchRejected('The admitted native input format does not accept these attachments');
    const canLaunch = scopedPlans.length > 0;
    if (!canLaunch && !hasProfile && !fileResources?.length) return invoke(action, params, signal);
    if (context?.action !== action || !context.cwd || typeof sessionId !== 'string')
      throw new HostProviderLaunchRejected('Agent launch session scope is unavailable');
    const revision = await currentRevision();
    const workspace = await validateProjectPath(context.cwd);
    if (!workspace || !pathsEqual(context.cwd, workspace))
      throw new HostProviderLaunchRejected('Agent launch workspace is outside its admitted scope');
    const scopedMemberLaunch = scopedMember ? context.scopedMemberLaunch : undefined;
    const scopedExecutable = scopedPlans[0]?.executable;
    const launchInput = scopedExecutable?.source === 'packageNode' ? scopedExecutable.nativeInput : undefined;
    const isolatedProfile = launchInput?.isolatedProfile === true;
    const scopedAuth = context.executionAccount?.authType;
    const scopedOAuth = scopedMember && scopedAuth === 'oauth';
    const scopedAccountAllowed =
      launchInput?.scopedMemberMcp === 'selected-account'
        ? scopedAuth === 'oauth' || scopedAuth === 'api_key'
        : scopedAuth === (launchInput?.scopedMemberMcp === 'oauth' ? 'oauth' : 'api_key');
    if (
      scopedMember &&
      (!scopedMemberLaunch ||
        !pathsEqual(scopedMemberLaunch.sandbox.workspaceRoot, workspace) ||
        !scopedAccountAllowed ||
        (isolatedProfile && !isPrivateDirectorySecure([workspace])) ||
        context.nativePreferences?.requiredTools?.length ||
        (context.action === 'openSession' && context.requestedNativeSessionId) ||
        (context.action === 'startTurn' && context.nativeSessionId))
    )
      throw new HostProviderLaunchRejected('Agent scoped member launch is unavailable');
    const role = managedProfile && context.roleId ? catRegistry.tryGet(context.roleId)?.config : undefined;
    const configured = scopedPlans[0]?.executable;
    const configuredProfile =
      configured?.source === 'packageNode' ? configured.nativeInput?.configuredProfile : undefined;
    async function assertCurrent() {
      if ((await currentRevision()) !== revision)
        throw new HostProviderLaunchRejected('Agent launch activation changed');
      assertMember(context);
      if (useFrozenAccount) context?.nativeAccountHome?.assertCurrent?.();
      await scopedMemberLaunch?.assertCurrent();
      await context?.assertSessionBindingCurrent?.();
    }
    if (useFrozenAccount) context.nativeAccountHome?.assertCurrent?.();
    const { executionAccount, profileProjectRoot, profileOwner, roleId, registeredAcpLaunch } = context;
    const registeredAcp = configured?.source === 'packageNode' ? configured.nativeInput?.registeredAcp : undefined;
    const savedAcp =
      registeredAcp &&
      (await (async () => {
        if (
          !registeredAcpLaunch ||
          !roleId ||
          registeredAcpLaunch.config.transport === 'httpstream' ||
          registeredAcpLaunch.config.protocolAdapter ||
          !isDeepStrictEqual(
            registeredAcpLaunch.config,
            getRegisteredAcpConfig(roleId, registeredAcpLaunch.projectRoot, { persistMigrations: false }),
          )
        )
          throw new HostProviderLaunchRejected('The registered ACP launcher is unavailable');
        const { config, environment, projectRoot, executionApproval } = registeredAcpLaunch;
        const boot = resolveAcpBootstrap(projectRoot, roleId, config, context.model ?? '');
        const command = resolveCliCommand(boot.command);
        if (!command || !isAbsolute(command))
          throw new HostProviderLaunchRejected('The registered ACP CLI is unavailable');
        const launch =
          process.platform === 'win32'
            ? resolveWindowsSpawnPlan(command, boot.args)
            : { command, args: boot.args, shell: undefined, env: undefined };
        if (launch.shell || !isAbsolute(launch.command))
          throw new HostProviderLaunchRejected('The registered ACP CLI is not direct');
        const homeKey = registeredAcp.homeEnvironment;
        const home = homeKey && environment?.[homeKey];
        if (
          home &&
          (!isAbsolute(home) ||
            !pathsEqual(home, await realpath(home)) ||
            !(await lstat(home)).isDirectory() ||
            !isPrivateDirectorySecure([home]))
        )
          throw new HostProviderLaunchRejected('The registered ACP profile is unsafe');
        const safeEnvironment = { ...launch.env, ...(home && homeKey ? { [homeKey]: home } : {}) };
        const startupEnv = {
          ...safeEnvironment,
          SystemRoot: process.env.SystemRoot,
          WINDIR: process.env.WINDIR,
          PATH: process.env.PATH,
        };
        const selected = await realpath(launch.command);
        const verified = verifyAcpBootstrap(
          boot,
          roleId,
          config.bootstrapRoot,
          undefined,
          config.bootstrapRoot !== undefined,
          {
            command: selected,
            args: launch.args,
            env: startupEnv,
          },
        );
        return {
          command: selected,
          args: launch.args,
          cwd: verified.cwd,
          environment: safeEnvironment,
          executionApproval,
          permissionPolicy: config.permissionPolicy,
        };
      })());
    const accountRef = 'controlAccountRef' in context ? context.controlAccountRef : executionAccount?.accountRef;
    const usesSavedAccount =
      useFrozenAccount ||
      managedProfile?.legacyAccount ||
      scopedPlans.some(
        ({ executable }) => executable.source === 'packageNode' && executable.nativeInput?.accountModels,
      );
    const savedAccount =
      usesSavedAccount &&
      accountRef &&
      profileProjectRoot &&
      (useFrozenAccount || scopedMember || !context.nativePreferences?.executionPreferences?.nativeAuthentication)
        ? resolveByAccountRef(profileProjectRoot, accountRef)
        : undefined;
    if (
      (managedProfile?.legacyAccount || useFrozenAccount) &&
      executionAccount &&
      !savedAccount &&
      (scopedMember || !context.nativePreferences?.executionPreferences?.nativeAuthentication)
    )
      throw new HostProviderLaunchRejected('Agent launch account is unavailable');
    const accountMode = savedAccount && !savedAccount.syntheticNative ? savedAccount.authType : 'native';
    const model = context.nativePreferences?.executionPreferences
      ? context.model
      : context.model || role?.defaultModel || (typeof params.model === 'string' ? params.model : undefined);
    if (
      accountMode === 'api_key' &&
      !model?.trim() &&
      scopedPlans.some(
        ({ carrier, executable }) =>
          carrier === 'acp' &&
          executable.source === 'packageNode' &&
          executable.nativeInput?.accountModels &&
          executable.nativeInput.accountSlots?.apiKey,
      )
    )
      throw new HostProviderLaunchRejected('Agent ACP API key requires an explicit frozen model');
    const operation = scopedPlans[0]?.executable;
    const configuration = operation?.source === 'packageNode' ? operation.nativeInput?.nativeConfiguration : undefined;
    let nativeConfigurationHome: string | undefined;
    let nativeConfigurationRevision: string | undefined;
    if (configuration && (accountMode === 'native' || scopedOAuth)) {
      const scopedHome = scopedOAuth && savedAccount?.envVars?.[configuration.overrideEnvironment];
      const path =
        scopedHome || process.env[configuration.overrideEnvironment] || join(homedir(), configuration.defaultDirectory);
      if (!isAbsolute(path))
        throw new HostProviderLaunchRejected('Agent native configuration is outside its declared scope');
      const home = await realpath(path);
      const file = join(home, configuration.identityFile);
      const stat = await lstat(file, { bigint: true });
      if (!pathsEqual(path, home) || !stat.isFile() || !pathsEqual(file, await realpath(file)))
        throw new HostProviderLaunchRejected('Agent native configuration is linked');
      nativeConfigurationHome = home;
      nativeConfigurationRevision = createHash('sha256')
        .update(
          JSON.stringify([
            home,
            context.model?.trim() ?? '',
            String(stat.ino),
            String(stat.size),
            String(stat.mtimeNs),
          ]),
        )
        .digest('hex');
    }
    let profile = profiles.get(sessionId);
    if (
      hasProfile &&
      !profile &&
      (!history || scopedPlans.some(({ requiresNativeProfile }) => requiresNativeProfile))
    ) {
      const layout = managedProfile?.legacy;
      const accountLayout = managedProfile?.legacyAccount?.[accountMode];
      if (isolatedProfile) {
        profile = createAgentLaunchHome();
        isolatedProfiles.add(sessionId);
      } else if (useFrozenAccount) {
        if (!context.nativeAccountHome) throw new HostProviderLaunchRejected('Agent account profile is unavailable');
        profile = openAgentAccountProfile(context.nativeAccountHome);
      } else if (configuredProfile && roleId) {
        const { rootField, rootEnvironment, defaultRoot, nameField, directory } = configuredProfile;
        const baseHome = await realpath(homedir());
        const selectedRoot = readAgentRoleSetting(role, rootField);
        const rootInput =
          (typeof selectedRoot === 'string' ? selectedRoot : undefined) ??
          (rootEnvironment ? process.env[rootEnvironment] : undefined) ??
          join(baseHome, defaultRoot);
        const root = resolve(/^~[/\\]/.test(rootInput) ? join(baseHome, rootInput.slice(2)) : rootInput);
        const suffix = readAgentRoleSetting(role, nameField);
        const name = (typeof suffix === 'string' ? suffix : roleId)
          .trim()
          .replace(/[^A-Za-z0-9._-]/g, '-')
          .replace(/^-+|-+$/g, '');
        const candidate = join(root, name, directory);
        if (
          !name ||
          name === '.' ||
          name.includes('..') ||
          pathsEqual(root, baseHome) ||
          pathsEqual(root, parse(root).root) ||
          isPathUnderRoots(candidate, [workspace]) ||
          isPathUnderRoots(workspace, [candidate])
        )
          throw new HostProviderLaunchRejected('Configured agent profile is outside its admitted scope');
        profile = (async () => {
          const physical = await realpath(root).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== 'ENOENT') throw error;
            return undefined;
          });
          if (physical && !pathsEqual(root, physical))
            throw new HostProviderLaunchRejected('Configured agent profile root is linked');
          if (history && !physical) throw new HostProviderLaunchRejected('Configured agent history is unavailable');
          if (!physical) {
            const volume = parse(root).root;
            await ensureAgentProfileDirectory(volume, relative(volume, root).split(/[/\\]/).join('/'));
          }
          const present = await lstat(candidate).catch((error: NodeJS.ErrnoException) => {
            if (error.code !== 'ENOENT') throw error;
            return undefined;
          });
          if (history && !present) throw new HostProviderLaunchRejected('Configured agent history is unavailable');
          await ensureAgentProfileDirectory(root, [name, ...directory.split('/').slice(0, -1)].join('/'));
          if (!present) {
            if (process.platform === 'win32') createWin32PrivateDirectory(candidate);
            else await mkdir(candidate, { mode: 0o700 });
          }
          if (!pathsEqual(candidate, await realpath(candidate)) || !isPrivateDirectorySecure([candidate]))
            throw new HostProviderLaunchRejected('Configured agent profile is not private');
          return candidate;
        })();
      } else if (accountLayout) {
        const identity = {
          role: roleId,
          project: profileProjectRoot,
          workspace,
          accountRevision: nativeConfigurationRevision ?? executionAccount?.accountRevision ?? 'native',
          accountEndpoint: savedAccount?.baseUrl ?? '',
          durableSession: context.nativeLaunch?.durableSessionId ?? sessionId,
        };
        profile = openAgentNativeProfile(
          accountLayout.key.map((field) => identity[field]),
          accountLayout,
        );
      } else if (layout && roleId) {
        const selected = layout.profileNameField ? readAgentRoleSetting(role, layout.profileNameField) : undefined;
        const profileName =
          typeof selected === 'string'
            ? selected
                .trim()
                .replace(/[^A-Za-z0-9._-]/g, '-')
                .replace(/^-+|-+$/g, '')
            : roleId;
        const identity = {
          instance: managedProfile?.instanceId,
          role: roleId,
          project: profileProjectRoot,
          workspace,
          operator: profileOwner?.userId,
          thread: profileOwner?.threadId ?? sessionId,
          accountRevision: executionAccount?.accountRevision ?? layout.unidentifiedAccount,
          credentialVersion: executionAccount?.credentialVersion ?? layout.unidentifiedAccount,
        };
        profile = openAgentNativeProfile(
          layout.key.map((field) => identity[field]),
          { ...layout, role: profileName },
        );
      } else if (managedProfile && !layout) {
        profile = openAgentNativeProfile([
          managedProfile.implementation,
          roleId,
          profileProjectRoot,
          workspace,
          profileOwner?.userId,
          managedProfile.scope === 'session' ? (profileOwner?.threadId ?? sessionId) : undefined,
          accountRef,
        ]);
      } else if (!managedProfile) {
        profile = createAgentLaunchHome();
      } else {
        throw new HostProviderLaunchRejected('Agent launch legacy profile role is unavailable');
      }
      profiles.set(sessionId, profile);
      void profile.catch(() => {
        profiles.delete(sessionId);
        isolatedProfiles.delete(sessionId);
      });
    }
    const sessionHome = await profile;
    const filePorts =
      fileResources &&
      createAgentFilePorts(
        fileResources,
        { workspace, profile: sessionHome, configuration: sessionHome, history: sessionHome },
        assertCurrent,
        context.roleId,
      );
    const stage = filePorts?.stageProfileFile;
    if (stage && filePorts)
      filePorts.stageProfileFile = (input, requested) => {
        if (processes.get(sessionId)?.size)
          throw new HostProviderLaunchRejected('Agent profile is in use by an admitted process');
        return stage(input, requested);
      };
    const coordinates =
      (filePorts || managedProfile) &&
      ({
        ...filePorts,
        async prepare({ hostSessionId }, requested) {
          if (hostSessionId !== sessionId) throw new HostProviderLaunchRejected('Agent profile session is unavailable');
          requested.throwIfAborted();
          const assetPaths = nativeAssets && (await readAgentAssetPaths(nativeAssets, packageRoot));
          const workspaceRead =
            protectedNativeReadRoots &&
            profileProjectRoot &&
            mode === 'normal' &&
            role?.executionApproval === 'auto' &&
            role.mcpSupport === false &&
            scopedPlans.some(
              ({ executable }) => executable.source === 'packageNode' && executable.nativeInput?.scopedWorkspaceRead,
            ) &&
            (await isAgentReadWorkspaceSeparated(workspace, profileProjectRoot, protectedNativeReadRoots).catch(
              () => false,
            ));
          await assertCurrent();
          requested.throwIfAborted();
          return {
            cwd: workspace,
            profileHome: sessionHome,
            ...(scopedMemberLaunch
              ? { scopedMember: true as const, scopedMcpServer: scopedMemberLaunch.server.name }
              : {}),
            ...(assetPaths ? { nativeAssets: assetPaths } : {}),
            ...(workspaceRead ? { workspaceRead: true as const } : {}),
            ...(scopedPlans.some(
              ({ executable }) => executable.source === 'packageNode' && executable.nativeInput?.existingProfile,
            )
              ? { existingProfile: true as const }
              : {}),
            roleId: context.roleId,
            model: context.model,
            ...(managedProfile ? { readOnly: mode === 'read_only' } : {}),
            ...(scopedPlans[0]?.carrier ? { carrier: scopedPlans[0].carrier } : {}),
            nativeSessionId:
              context.action === 'openSession'
                ? context.requestedNativeSessionId
                : 'nativeSessionId' in context
                  ? context.nativeSessionId
                  : undefined,
          };
        },
      } satisfies AgentAdapterNativeRuntime);
    if (!canLaunch) return invoke(action, params, signal, coordinates);
    const needsRecord = scopedPlans.some(
      ({ executable }) => executable.source === 'packageNode' && executable.nativeInput?.recordPreparedInput,
    );
    const record = context.action === 'startTurn' ? context.recordPreparedWorkerTurn : undefined;
    if (needsRecord && !record) throw new HostProviderLaunchRejected('Agent native input recorder is unavailable');
    let startedRecording = false;
    let recorded = false;
    let child: AgentAdapterProcess | undefined;
    let retired = false;
    let nativeBinding = context.action === 'startTurn' ? context.nativeSessionId : undefined;
    let readAppend: Awaited<ReturnType<typeof captureAgentSessionFileAppend>>;
    const capturesHistory =
      action === 'startTurn' &&
      scopedPlans.some(
        ({ executable }) => executable.source === 'packageNode' && executable.nativeInput?.historyAppend,
      );
    if (capturesHistory && context.action === 'startTurn') {
      context.onNativeBound?.(async (nativeSessionId) => {
        nativeBinding = nativeSessionId;
      });
    }
    const accountLaunch = useFrozenAccount ? context.nativeAccountHome?.prepareEnvironment?.() : undefined;
    const diagnostics = capturesHistory
      ? context.nativeAccountHome?.observeDiagnostics?.(workspace, mode === 'read_only')
      : undefined;
    const open = createAgentLaunchProcess({
      plans: scopedPlans,
      action,
      packageRoot,
      workspace,
      sessionId,
      invocationId: context.invocationId,
      resumeSessionId:
        context.action === 'openSession'
          ? context.requestedNativeSessionId
          : 'nativeSessionId' in context
            ? context.nativeSessionId
            : undefined,
      model,
      role: context.roleId,
      prompt: action === 'startTurn' && typeof params.prompt === 'string' ? params.prompt : undefined,
      instructions: context.instructions ?? (typeof params.instructions === 'string' ? params.instructions : undefined),
      sessionHome,
      accountEnv: managedProfile ? (accountLaunch?.env ?? context.accountEnv) : undefined,
      accountSlots:
        savedAccount?.authType === 'api_key'
          ? { apiKey: savedAccount.apiKey, endpoint: savedAccount.baseUrl }
          : undefined,
      registeredAcpLaunch: savedAcp || undefined,
      callbackToken: managedProfile ? context.nativeMcp?.callbackEnv?.CAT_CAFE_CALLBACK_TOKEN : undefined,
      diagnosticEnv: diagnostics?.env,
      observeStderr: diagnostics,
      onFailure: context.action === 'startTurn' ? context.recordNativeExitDetail : undefined,
      parentSpan: context.action === 'startTurn' ? context.parentSpan : undefined,
      liveness:
        useFrozenAccount && context.action === 'startTurn'
          ? { livenessProbe: context.livenessProbe, onLivenessWarning: context.onLivenessWarning }
          : undefined,
      prepareHelperInput: managedProfile
        ? async (
            {
              fileAccount,
              accountModels,
              mcpConfiguration,
              acpMcpConfiguration,
              legacyStorageRoots,
              resumeBinding,
              workspaceMcpFile,
              profileFields,
              messageImages,
              workspaceInstructions: workspaceInstructionsFile,
              secretHookAsset,
              nativePathEnvironment,
              nativeFileEnvironment,
              effectGuard,
              skillMount,
              approvalBridge,
              profileLease,
              runDirectory,
              nativeSettings,
              compactionHook,
              existingProfile,
              accountStorage,
              historyAppend,
            },
            runHome,
            profileHome,
            processSignal,
          ) => {
            const directory = fileAccount ? context.nativeFileAccount?.credentialHome : undefined;
            const accountHome =
              accountStorage && accountMode === 'oauth'
                ? savedAccount?.envVars?.[accountStorage.homeEnvironment]
                : undefined;
            if (
              accountStorage &&
              accountMode === 'oauth' &&
              (!accountHome ||
                !isAbsolute(accountHome) ||
                !pathsEqual(accountHome, await realpath(accountHome)) ||
                !(await lstat(accountHome)).isDirectory() ||
                !isPrivateDirectorySecure([accountHome]))
            )
              throw new HostProviderLaunchRejected('Agent account storage is outside its admitted scope');
            if (historyAppend && capturesHistory) {
              readAppend = await captureAgentSessionFileAppend({
                root: join(profileHome, historyAppend.directory),
                resumedId: nativeBinding,
                suffix: historyAppend.suffix,
                signal: AbortSignal.any([signal, activation]),
              });
            }
            if (
              directory &&
              (!(await lstat(directory)).isDirectory() ||
                !pathsEqual(directory, await realpath(directory)) ||
                !isPrivateDirectorySecure([directory]))
            )
              throw new HostProviderLaunchRejected('Agent file account directory is unsafe');
            const { callbackEnv } = context.nativeMcp ?? {};
            const recordCompactionCarrier =
              context.action === 'startTurn' && mode !== 'read_only' ? context.recordCompactionCarrier : undefined;
            const hook =
              recordCompactionCarrier && compactionHook && callbackEnv?.CAT_CAFE_API_URL
                ? {
                    ...(await readAgentAssetPaths([{ id: 'script', path: compactionHook.script }], packageRoot)),
                    identity: compactionHook.identity,
                    apiUrl: callbackEnv.CAT_CAFE_API_URL,
                    productName: deploymentDefaults.brand.name,
                  }
                : undefined;
            const frozenNativeMcpConfig =
              context.nativeMcp?.frozenNativeMcpConfig ??
              (workspaceMcpFile && configuration && callbackEnv
                ? await captureDeclaredWorkspaceMcp(
                    {
                      callbackEnv: { ...callbackEnv, ...context.accountEnv },
                      workingDirectory: workspace,
                      mcpServerPath: process.env.CAT_CAFE_MCP_SERVER_PATH ?? resolveDefaultMcpServerPath(),
                      mcpSupport: role?.mcpSupport,
                      provider: typeof mcpConfiguration === 'string' ? mcpConfiguration : undefined,
                    },
                    { ...configuration, workspaceFile: workspaceMcpFile },
                    processSignal,
                  )
                : undefined);
            let servers: Readonly<Record<string, Record<string, unknown>>> | undefined;
            let credentialFile: string | undefined;
            const workspaceMcp = frozenNativeMcpConfig?.workspace;
            const workspaceMcpStaged = Boolean(workspaceMcpFile && workspaceMcp?.enabled !== false);
            let suppressedServers: Record<string, { url?: string }> | undefined;
            let fileBackedCallback: Record<string, string> | undefined;
            if (
              ((mcpConfiguration && (!workspaceMcpFile || workspaceMcpStaged)) ||
                acpMcpConfiguration ||
                scopedMember ||
                hook) &&
              callbackEnv
            ) {
              credentialFile = callbackEnv.CAT_CAFE_CREDENTIAL_FILE;
              if (!credentialFile) {
                credentialFile = join(runHome, 'credential.json');
                if (!(await writeSessionCredentialFile(callbackEnv, credentialFile)))
                  throw new HostProviderLaunchRejected('Agent MCP credential is unavailable');
              }
              const { CAT_CAFE_CALLBACK_TOKEN: _token, ...rest } = callbackEnv;
              fileBackedCallback = { ...rest, CAT_CAFE_CREDENTIAL_FILE: credentialFile };
            }
            if (mcpConfiguration && fileBackedCallback) {
              let plan = frozenNativeMcpConfig;
              if (!plan) {
                const mcpServerPath = process.env.CAT_CAFE_MCP_SERVER_PATH?.trim() || resolveDefaultMcpServerPath();
                if (!mcpServerPath) throw new HostProviderLaunchRejected('Agent MCP runtime is unavailable');
                plan = await captureProviderMcpConfig({
                  mcpServerPath,
                  callbackEnv: fileBackedCallback,
                  credentialFile,
                  workingDirectory: workspace,
                  projectMcpRoot: context.profileProjectRoot,
                  reserveConfiguredNames: Boolean(workspaceMcpFile),
                  provider: typeof mcpConfiguration === 'string' ? mcpConfiguration : undefined,
                });
              }
              ({ servers } = await materializeProviderMcpConfig(plan, {
                callbackEnv: fileBackedCallback,
                credentialFile,
              }));
              suppressedServers = plan.suppressed;
            }
            const acpMcpServers =
              acpMcpConfiguration && context.nativeMcp
                ? await materializeSessionMcpServers(currentAcpMcpServers(context.nativeMcp) ?? [], fileBackedCallback)
                : undefined;
            let legacyHistoryDirectory: string | undefined;
            if (resumeBinding && context.nativeHistory) {
              const { authority, hostSessionId } = context.nativeHistory;
              const prior = context.nativePreferences?.nativeSessionBinding;
              const identity = context.profileOwner;
              const record = hostSessionId ? await authority.store.get(hostSessionId) : undefined;
              if (
                !identity ||
                record?.status !== 'active' ||
                record.userId !== identity.userId ||
                record.threadId !== identity.threadId ||
                record.catId !== context.roleId ||
                record.cliSessionId !== prior?.cliSessionId ||
                !isDeepStrictEqual(record.nativeSessionBinding, prior)
              )
                throw new HostProviderLaunchRejected('Agent history is outside its admitted session');
              const source = authority.legacyDataRoot;
              legacyHistoryDirectory = await realpath(source).catch((error: NodeJS.ErrnoException) => {
                if (error.code !== 'ENOENT') throw error;
                return undefined;
              });
              if (
                legacyHistoryDirectory &&
                (!pathsEqual(source, legacyHistoryDirectory) || !(await lstat(source)).isDirectory())
              )
                throw new HostProviderLaunchRejected('Agent history directory is unsafe');
            }
            const scopedServer = scopedMemberLaunch?.server;
            const scopedServerEnv = scopedServer
              ? pluginMcpEnvironment({ source: 'plugin', env: { ...scopedServer.env } }, fileBackedCallback ?? {})
              : undefined;
            if (scopedServer && (!fileBackedCallback || !scopedServerEnv?.CLOWDER_PLUGIN_ACTION_TOKEN))
              throw new HostProviderLaunchRejected('Agent scoped transport credential is unavailable');
            const hostHome = homedir();
            const hostRuntimeRoot = findMonorepoRoot();
            const mountRules = skillMount
              ? await readEffectiveMountRules(workspace, await resolveInvokeCapabilityRoot(hostRuntimeRoot))
              : undefined;
            const messageImagePaths =
              messageImages && imageInput?.images.length
                ? await writeVerifiedMessageImages(
                    runHome,
                    await readVerifiedMessageImages(
                      imageInput.images,
                      processSignal,
                      imageInput.uploadDir,
                      imageInput.resolveTrustedImagePath,
                    ),
                    processSignal,
                  )
                : undefined;
            const localRead = 'localSession' in context ? context.localSession : undefined;
            const nativeHistory =
              localRead && role
                ? localRead.forImport || localRead.account?.syntheticNative || usesNativeToolConfiguration(role)
                : undefined;
            const historyEnvironment =
              localRead && role && !localRead.forImport
                ? captureExecutionEnvironment(role, localRead.account ?? null)
                : undefined;
            const nativeEnvironment =
              nativePathEnvironment &&
              Object.fromEntries(
                (
                  await Promise.all(
                    nativePathEnvironment.map(async (name) => {
                      const value = localRead
                        ? (historyEnvironment?.[name] ?? (nativeHistory ? process.env[name] : undefined))
                        : process.env[name];
                      if (!value || !isAbsolute(value)) return [];
                      const physical = await realpath(value).catch((error: NodeJS.ErrnoException) => {
                        if (error.code !== 'ENOENT') throw error;
                      });
                      return physical && pathsEqual(value, physical) && (await lstat(physical)).isDirectory()
                        ? [[name, physical]]
                        : [];
                    }),
                  )
                ).flat(),
              );
            const readHistoryEnvironment = (name: string) =>
              historyEnvironment?.[name] ?? (nativeHistory ? process.env[name] : undefined);
            const historyEnvironmentProjection =
              localRead && nativeFileEnvironment
                ? {
                    ...Object.fromEntries(
                      (nativePathEnvironment ?? [])
                        .filter((name) => readHistoryEnvironment(name) !== undefined)
                        .map((name) => [name, null]),
                    ),
                    ...nativeEnvironment,
                    ...Object.fromEntries(
                      await admitNativeHistoryFiles(
                        nativeFileEnvironment,
                        nativeEnvironment ?? {},
                        readHistoryEnvironment,
                        nativeHistory ? hostHome : profileHome,
                      ),
                    ),
                  }
                : undefined;
            const workspaceInstructions =
              workspaceInstructionsFile &&
              (await (async () => {
                const root = context.profileProjectRoot ?? workspace;
                const path = join(root, workspaceInstructionsFile);
                try {
                  const stat = await lstat(path);
                  if (!stat.isFile() || !pathsEqual(path, await realpath(path)))
                    throw new HostProviderLaunchRejected('Agent instruction file is linked');
                  return await readFile(path, 'utf8');
                } catch (error) {
                  if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
                }
              })());
            let existingProfileScope;
            if (existingProfile) {
              if (
                accountMode !== 'native' ||
                !profileProjectRoot ||
                !profileOwner?.userId ||
                !profileOwner.threadId ||
                !roleId
              )
                throw new HostProviderLaunchRejected('Agent existing profile has no local owner');
              const selected =
                context.accountEnv?.[existingProfile.homeEnvironment] ??
                process.env[existingProfile.homeEnvironment] ??
                join(hostHome, existingProfile.homeDirectory);
              const project = await validateProjectPath(profileProjectRoot);
              if (
                !project ||
                !pathsEqual(project, profileProjectRoot) ||
                !isAbsolute(selected) ||
                !(await lstat(selected)).isDirectory() ||
                !pathsEqual(selected, await realpath(selected))
              )
                throw new HostProviderLaunchRejected('Agent existing profile is outside the physical scope');
              const policy = await inspectAgentExistingProfile(
                {
                  profile: selected,
                  profileFiles: [
                    ...existingProfile.profileFiles.map((path) => join(selected, path)),
                    ...existingProfile.userFiles.map((path) => join(hostHome, path)),
                  ],
                  cwd: workspace,
                  workspaceConfigDirectory: existingProfile.workspaceConfigDirectory,
                  workspaceFiles: existingProfile.workspaceFiles,
                  allowLocalReader: existingProfile.allowLocalReader === true,
                },
                processSignal,
              );
              if (policy !== 'user,project,local' && policy !== 'user' && policy !== 'user_locked')
                throw new HostProviderLaunchRejected(`Agent existing profile inspection rejected launch (${policy})`);
              const stateRoot = await realpath(resolveCatCafeDataRoot());
              const ownership = join(stateRoot, existingProfile.stateDirectory);
              if (process.platform === 'win32') createWin32PrivateDirectory(ownership);
              else await mkdir(ownership, { recursive: true, mode: 0o700 });
              if (!pathsEqual(ownership, await realpath(ownership)) || !isPrivateDirectorySecure([ownership]))
                throw new HostProviderLaunchRejected('Agent existing profile ownership directory is unsafe');
              const lockedWorkspace = policy === 'user_locked' ? windowsWorkingDirectory(workspace) : undefined;
              const lockedProject =
                lockedWorkspace && !pathsEqual(project, workspace) ? windowsWorkingDirectory(project) : undefined;
              existingProfileScope = {
                path: selected,
                policy,
                ownership,
                owner: profileOwner.userId,
                thread: profileOwner.threadId,
                project,
                durableSession:
                  context.nativeLaunch?.durableSessionId ??
                  (control ? context.controlSourceSession : undefined) ??
                  sessionId,
                ...(control && { target: context.controlTarget }),
                lockedWorkspace,
                lockedProject,
              };
            }
            const legacyStorage =
              legacyStorageRoots &&
              Object.fromEntries(
                await Promise.all(
                  legacyStorageRoots.map(async (name) => {
                    const path = join(await realpath(resolveCatCafeDataRoot()), name);
                    const present = await lstat(path).catch((error: NodeJS.ErrnoException) => {
                      if (error.code !== 'ENOENT') throw error;
                      return undefined;
                    });
                    if (!present) return [name, undefined];
                    if (!present.isDirectory() || !pathsEqual(path, await realpath(path)))
                      throw new HostProviderLaunchRejected('Agent legacy storage root is linked');
                    return [name, path];
                  }),
                ),
              );
            const metadata = {
              messageImagePaths,
              nativeEnvironment: historyEnvironmentProjection ?? nativeEnvironment,
              workspaceInstructions,
              ...(secretHookAsset &&
                (await readAgentAssetPaths(
                  [{ id: 'secretHook', path: secretHookAsset }],
                  dirname(secretRuntimeScript(secretHookAsset)),
                ))),
              readOnly: mode === 'read_only',
              invocationId: context.invocationId,
              ...(registeredAcp && profileOwner && { profileOwner }),
              executionPreferences: context.nativePreferences?.executionPreferences,
              ...('localSession' in context && {
                localSession:
                  'limit' in context.localSession
                    ? { limit: context.localSession.limit }
                    : { sessionId: context.localSession.sessionId },
                useNativeHistoryHome: nativeHistory === true,
              }),
              ...(originalPreferenceDirectory &&
                context.action === 'startTurn' &&
                context.nativeSessionId &&
                roleId &&
                profileOwner?.userId && {
                  originalPreferences: await readAgentOriginalPreferences(
                    join(resolveCatCafeDataRoot(), originalPreferenceDirectory),
                    [roleId, roleId, workspace, profileOwner.userId, accountRef, context.nativeSessionId],
                    processSignal,
                  ),
                }),
              reasoningEffortOverride: context.nativePreferences?.reasoningEffortOverride,
              ...((resumeBinding || history) && { acpRegistration: context.nativeAcpRegistration }),
              ...(resumeBinding
                ? {
                    nativeSessionBinding: context.nativePreferences?.nativeSessionBinding,
                    requiredTools: context.nativePreferences?.requiredTools,
                    legacyHistoryDirectory,
                  }
                : {}),
              brand: { name: deploymentDefaults.brand.name, displayName: deploymentDefaults.brand.displayName },
              hostHome,
              hostRuntimeRoot,
              ...((managedProfile?.legacyAccount || useFrozenAccount) && { accountMode }),
              accountDatabasePath: isolatedProfile ? undefined : accountLaunch?.databasePath,
              ...(isolatedProfile &&
                launchInput?.accountCredentialFile &&
                accountMode === 'oauth' && {
                  accountCredentialFile: (
                    await readAgentAssetPaths(
                      [{ id: 'credential', path: launchInput.accountCredentialFile }],
                      context.nativeAccountHome?.path,
                    )
                  ).credential,
                }),
              ...(existingProfileScope && { existingProfile: existingProfileScope }),
              ...(accountModels &&
                savedAccount &&
                !savedAccount.syntheticNative && {
                  accountModels: {
                    authType: savedAccount.authType,
                    models: savedAccount.models,
                    aliases: savedAccount.modelAliases,
                  },
                }),
              nativeConfigurationHome,
              accountHome,
              workspaceMcpStaged,
              ...(scopedServer && {
                scopedMemberMcp: {
                  name: scopedServer.name,
                  command: scopedServer.command,
                  args: scopedServer.args,
                  cwd: scopedServer.workingDirectory,
                  env: scopedServerEnv,
                },
              }),
              ...(legacyStorage && {
                legacyStorage,
                profileOwner,
                profileProjectRoot,
                accountRevision: nativeConfigurationRevision ?? executionAccount?.accountRevision,
                hostSessionId: sessionId,
                requiredTools: context.nativePreferences?.requiredTools,
              }),
              ...(nativeSettings && { ...context.nativeSettings, gitBashPath: findGitBashPath() }),
              ...(nativeAssets && { nativeAssets: await readAgentAssetPaths(nativeAssets, packageRoot) }),
              ...(skillMount && {
                skillMounts:
                  buildSkillMountTargets(workspace, hostHome, mountRules).find(({ id }) => id === skillMount)
                    ?.candidates ?? [],
              }),
              ...(profileFields && {
                profileSettings: Object.fromEntries(
                  profileFields.flatMap((field) => {
                    const value = readAgentRoleSetting(role, field);
                    return typeof value === 'string' ||
                      typeof value === 'boolean' ||
                      typeof value === 'number' ||
                      (Array.isArray(value) && value.every((part) => typeof part === 'string'))
                      ? [[field, value]]
                      : [];
                  }),
                ),
              }),
              ...(effectGuard &&
                (await readAgentAssetPaths(
                  [{ id: 'effectGuard', path: 'native-effect-target-guard.mjs' }],
                  dirname(secretRuntimeScript('native-effect-target-guard.mjs')),
                ))),
              ...(directory && {
                fileAccount: {
                  directory,
                  accountRevision: context.executionAccount?.accountRevision,
                  credentialVersion: context.executionAccount?.credentialVersion,
                },
              }),
              ...(servers && { mcpConfiguration: { mcpServers: servers, suppressedServers }, credentialFile }),
              ...(hook && { compactionHook: hook, credentialFile }),
              ...(acpMcpConfiguration && {
                acpMcpServers,
                ...(credentialFile && { credentialFile }),
                systemPrompt: context.nativeSettings?.systemPrompt,
              }),
            };
            const lease =
              profileLease && runDirectory
                ? await acquireNativeProcessLease({
                    home: profileHome,
                    runHome,
                    accountHome: directory,
                    conversationId:
                      profileLease.scope !== 'profile' && context.action === 'startTurn'
                        ? context.nativeSessionId
                        : undefined,
                    invocationId: context.invocationId,
                    signal: processSignal,
                    layout: {
                      runDirectory,
                      runMarker: profileLease.runMarker,
                      orphanCredentialDirectory: profileLease.orphanCredentialDirectory.split('/'),
                    },
                  })
                : undefined;
            const { auditContext, runtimeInteractionPort } = context.nativeInteraction ?? {};
            let releaseAccount: (() => Promise<void>) | undefined;
            let releaseWorkspace: (() => Promise<void>) | undefined;
            try {
              if (accountHome && accountStorage?.lockFile && context.action === 'startTurn') {
                const lockPath = join(accountHome, accountStorage.lockFile);
                const lock = await openFile(lockPath, 'wx', 0o600);
                releaseAccount = async () => {
                  await lock.close();
                  await unlink(lockPath);
                };
              }
              if (workspaceMcpFile && workspaceMcpStaged && context.action === 'startTurn') {
                releaseWorkspace = await stageDeclaredWorkspaceMcp(
                  workspace,
                  workspaceMcpFile,
                  workspaceMcp,
                  servers ?? {},
                  processSignal,
                );
              }
              const approval =
                approvalBridge && mode === 'normal' && auditContext && runtimeInteractionPort
                  ? await startAgentApprovalBridge({
                      ...approvalBridge,
                      bridgeFile: join(runHome, 'approval.json'),
                      auditContext,
                      runtimeInteractionPort,
                      signal: processSignal,
                    })
                  : undefined;
              if (lease && profileLease?.scope !== 'profile' && context.action === 'startTurn')
                context.onNativeBound?.(lease.bindConversation);
              if (hook && recordCompactionCarrier) await recordCompactionCarrier(hook.identity);
              return {
                metadata: { ...metadata, ...(approval && { approvalBridgeFile: approval.bridgeFile }) },
                ...((servers || scopedServerEnv) && {
                  credentials: [
                    ...Object.values(servers ?? {}),
                    ...(scopedServerEnv ? [{ env: scopedServerEnv, headers: undefined }] : []),
                  ].flatMap(({ env, headers }) => [
                    ...(headers && typeof headers === 'object'
                      ? Object.values(headers).flatMap((value) =>
                          typeof value === 'string' && value
                            ? [value, ...(value.startsWith('Bearer ') && value.length > 7 ? [value.slice(7)] : [])]
                            : [],
                        )
                      : []),
                    ...(env && typeof env === 'object'
                      ? Object.entries(env).flatMap(([key, value]) =>
                          /(?:TOKEN|SECRET|PASSWORD|API_KEY|AUTHORIZATION)/i.test(key) &&
                          typeof value === 'string' &&
                          value
                            ? [value]
                            : [],
                        )
                      : []),
                  ]),
                }),
                bindWindowsJob: lease?.bindWindowsJob,
                async dispose() {
                  try {
                    await approval?.dispose();
                  } finally {
                    try {
                      await releaseWorkspace?.();
                    } finally {
                      try {
                        await lease?.close();
                      } finally {
                        await releaseAccount?.();
                      }
                    }
                  }
                },
              };
            } catch (error) {
              try {
                await releaseWorkspace?.();
              } finally {
                try {
                  await lease?.close();
                } finally {
                  await releaseAccount?.();
                }
              }
              throw error;
            }
          }
        : undefined,
      activation,
      assertCurrent,
      onRetired() {
        retired = true;
        const active = processes.get(sessionId);
        if (!active || !child) return;
        active.delete(child);
        if (active.size === 0) processes.delete(sessionId);
      },
    });
    const executionPreferences = context.nativePreferences?.executionPreferences;
    const configuresSavedAcp =
      context.action === 'startTurn' &&
      savedAcp &&
      executionPreferences &&
      scopedPlans.some(
        ({ frozenStdin }) =>
          frozenStdin?.controlMethods?.includes('readConfiguration') &&
          frozenStdin.controlMethods.includes('setConfiguration'),
      );
    try {
      return await invoke(
        action,
        configuresSavedAcp
          ? {
              ...params,
              preferences: {
                model: executionPreferences.model,
                effort: context.nativeSettings?.nativeReasoningEffort,
              },
            }
          : params,
        signal,
        {
          ...coordinates,
          ...(control && 'publishCompaction' in context && { publishCompaction: context.publishCompaction }),
          ...(capturesHistory && {
            async readSessionFileAppend(requested) {
              requested.throwIfAborted();
              if (!retired || !nativeBinding) return;
              const nativeSessionId = nativeBinding;
              nativeBinding = undefined;
              if (context.action === 'startTurn') {
                const facts = diagnostics?.result(nativeSessionId);
                if (facts) context.recordNativeServedModel?.(facts);
              }
              const append = await readAppend?.(nativeSessionId, Date.now());
              return append && { kind: 'session_file_append' as const, nativeSessionId, ...append };
            },
          }),
          ...(needsRecord &&
            record && {
              async recordPreparedInput({ nativeInstructions, ...facts }, requested) {
                if (!child || startedRecording)
                  throw new HostProviderLaunchRejected('Agent native input is outside its admitted recording action');
                if (nativeInstructions === undefined && (context.action !== 'startTurn' || !context.nativeSessionId))
                  throw new HostProviderLaunchRejected('A fresh native session must record its admitted instructions');
                startedRecording = true;
                requested.throwIfAborted();
                await assertCurrent();
                await record(nativeInstructions, facts);
                await assertCurrent();
                requested.throwIfAborted();
                recorded = true;
              },
            }),
          async openProcess(input, requested) {
            child = await open(input, requested);
            const active = processes.get(sessionId) ?? new Set<AgentAdapterProcess>();
            active.add(child);
            processes.set(sessionId, active);
            if (!needsRecord) return child;
            const writeFrozenInput = child.writeFrozenInput;
            if (!writeFrozenInput) {
              const process = child;
              return {
                ...process,
                async write(chunk) {
                  if (!recorded) throw new HostProviderLaunchRejected('Agent prepared native input is not recorded');
                  await process.write(chunk);
                },
              };
            }
            return {
              ...child,
              async writeFrozenInput() {
                if (!recorded) throw new HostProviderLaunchRejected('Agent prepared native input is not recorded');
                await writeFrozenInput();
              },
            };
          },
        },
        context,
      );
    } catch (error) {
      await child?.terminate();
      throw error;
    } finally {
      if (history || control) await retireSession(sessionId, true);
    }
  };
}
