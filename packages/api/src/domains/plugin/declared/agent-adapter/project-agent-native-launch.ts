import type { OpenSessionInput } from '../../../cats/services/agents/session-contract/types.js';

type HostOptions = NonNullable<OpenSessionInput['hostOptions']>;

export function projectNativeLaunch(
  catId: string,
  options: HostOptions | undefined,
  adapterChecksRequiredTools = false,
  acceptsNativeImages = false,
  acceptsScopedMemberMcp = false,
  ignoresNativeCliConfig = false,
) {
  if (!options) return;
  const clientId = options.executionPreferences?.clientId;
  const images = acceptsNativeImages ? options.contentBlocks?.filter((block) => block.type === 'image') : undefined;
  const mode = options.toolExecutionPolicy?.mode;
  const live = options.liveCompanion
    ? {
        call: options.liveCompanion,
        audit: options.auditContext,
        callbackEnv: options.callbackEnv,
        outcome: options.onLiveInputOutcome,
      }
    : undefined;
  const memoryCuration = options.memoryCuration
    ? { purpose: options.memoryCuration, audit: options.auditContext, callbackEnv: options.callbackEnv }
    : undefined;
  const watcher =
    mode === 'watcher' || mode === 'watcher_panel'
      ? ({
          mode,
          bounded: options.boundedWatcher,
          panel: options.panelWatcher,
          audit: options.auditContext,
          callbackEnv: options.callbackEnv,
        } as const)
      : undefined;
  if (
    !watcher &&
    !live &&
    !memoryCuration &&
    !options.codexAccountLaunch &&
    !options.codexOrdinaryNativeProfile &&
    !images?.length &&
    clientId !== 'anthropic' &&
    clientId !== 'opencode'
  )
    return;
  return {
    catId,
    ...((watcher || live || memoryCuration || options.codexOrdinaryNativeProfile) && {
      requiresDedicatedRuntime: true as const,
    }),
    ...(watcher ? { watcher } : {}),
    ...(live ? { live } : {}),
    ...(memoryCuration ? { memoryCuration } : {}),
    descriptor: options.codexAccountLaunch,
    ...(options.codexLaunchPolicy ? { codexLaunchPolicy: options.codexLaunchPolicy } : {}),
    ...(options.codexOrdinaryNativeProfile
      ? {
          codexOrdinary: {
            profile: options.codexOrdinaryNativeProfile,
            explicitIdeate: options.routeIntent?.intent === 'ideate' && options.routeIntent.explicit,
            mcp: options.frozenCodexMcpInput,
            policy: options.codexLaunchPolicy,
            callbackEnv: options.callbackEnv,
            audit: options.auditContext,
            interactionPort: options.runtimeInteractionPort,
            resolveEntrustedWorkTaskRef: options.resolveEntrustedWorkTaskRef,
          },
        }
      : {}),
    durableSessionId: options.hostSessionId,
    projectRoot: options.executionAccountProjectRoot,
    credentialVersion: options.codexGatewayCredentialVersion,
    ...(options.codexImportedHistory ? { codexImportedHistory: options.codexImportedHistory } : {}),
    ...(options.codexOrdinaryNativeProfile && options.recoveryAnchor ? { recoveryAnchor: options.recoveryAnchor } : {}),
    workingDirectory: options.workingDirectory,
    executionPreferences: options.executionPreferences,
    ...(images?.length
      ? {
          messageImageInput: {
            images,
            uploadDir: options.uploadDir,
            resolveTrustedImagePath: options.resolveTrustedImagePath,
          },
        }
      : {}),
    ...(clientId === 'anthropic' && options.executionPreferences?.nativeAuthentication
      ? {
          claudeNativeProfile: {
            callbackEnv: options.callbackEnv,
            frozenL0Input: options.frozenL0Input,
            frozenNativeMcpConfig: options.frozenNativeMcpConfig,
            systemPrompt: options.systemPrompt,
            compactionPlan: options.compactionLaunchPlan?.ready ? options.compactionLaunchPlan : undefined,
          },
        }
      : {}),
    reasoningEffortOverride: options.reasoningEffortOverride,
    beforeProviderLaunch: options.beforeProviderLaunch,
    ...(options.assertSessionBindingCurrent
      ? { assertSessionBindingCurrent: options.assertSessionBindingCurrent }
      : {}),
    unsupportedFeatures: Boolean(
      (options.pluginNativeLaunch && !acceptsScopedMemberMcp) ||
        (memoryCuration && (mode !== 'read_only' || options.runtimeInteractionPort || options.frozenCodexMcpInput)) ||
        (options.boundedWatcher && mode !== 'watcher') ||
        (options.panelWatcher && mode !== 'watcher_panel') ||
        (live && Boolean(watcher || memoryCuration || mode || options.frozenCodexMcpInput)) ||
        (!adapterChecksRequiredTools && options.requiredTools?.length) ||
        (!ignoresNativeCliConfig && options.cliConfigArgs?.length) ||
        options.contentBlocks?.some(
          (block) => block.type !== 'text' && !(acceptsNativeImages && block.type === 'image'),
        ),
    ),
  };
}
