// host-agent-id-exception: #2286 expires 2027-03-31
import { projectLegacyNativeLaunch } from '../../../../../config/native-accounts/codex-ordinary-launch.js';
import type { OpenSessionInput } from '../../../../cats/services/agents/session-contract/types.js';

type HostOptions = NonNullable<OpenSessionInput['hostOptions']>;

export function projectNativeLaunch(
  catId: string,
  options: HostOptions | undefined,
  adapterChecksRequiredTools = false,
  acceptsNativeImages = false,
  acceptsScopedMemberMcp = false,
  ignoresNativeCliConfig = false,
  hasNativeLaunchPlan = false,
) {
  if (!options) return;
  const legacy = projectLegacyNativeLaunch(options);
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
  const unsupportedFeatures = Boolean(
    (options.pluginNativeLaunch && !acceptsScopedMemberMcp) ||
      (memoryCuration && (mode !== 'read_only' || options.runtimeInteractionPort || legacy.hasFrozenMcp)) ||
      (options.boundedWatcher && mode !== 'watcher') ||
      (options.panelWatcher && mode !== 'watcher_panel') ||
      (live && Boolean(watcher || memoryCuration || mode || legacy.hasFrozenMcp)) ||
      (!adapterChecksRequiredTools && options.requiredTools?.length) ||
      (!ignoresNativeCliConfig && options.cliConfigArgs?.length) ||
      options.contentBlocks?.some((block) => block.type !== 'text' && !(acceptsNativeImages && block.type === 'image')),
  );
  if (
    !unsupportedFeatures &&
    !watcher &&
    !live &&
    !memoryCuration &&
    !legacy.present &&
    !images?.length &&
    !hasNativeLaunchPlan
  )
    return;
  return {
    catId,
    ...((watcher || live || memoryCuration || legacy.dedicated) && {
      requiresDedicatedRuntime: true as const,
    }),
    ...(watcher ? { watcher } : {}),
    ...(live ? { live } : {}),
    ...(memoryCuration ? { memoryCuration } : {}),
    ...legacy.input,
    durableSessionId: options.hostSessionId,
    projectRoot: options.executionAccountProjectRoot,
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
    reasoningEffortOverride: options.reasoningEffortOverride,
    beforeProviderLaunch: options.beforeProviderLaunch,
    ...(options.assertSessionBindingCurrent
      ? { assertSessionBindingCurrent: options.assertSessionBindingCurrent }
      : {}),
    unsupportedFeatures,
  };
}
