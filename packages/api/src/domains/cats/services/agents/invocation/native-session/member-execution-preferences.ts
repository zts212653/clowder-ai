import { type CatConfig, getDefaultCliEffortForProvider } from '@cat-cafe/shared';
import { usesNativeToolConfiguration } from '../../../../../../config/cat-account-binding.js';
import { getCatModel } from '../../../../../../config/cat-models.js';

/** Admission-owned choices. Empty native preferences preserve the CLI's own defaults. */
export function captureMemberExecutionPreferences(catId: string, config: CatConfig, model?: string) {
  const resolvedModel =
    model ??
    (config.configurationSource === 'native_tool' ? config.defaultModel : getCatModel(catId, config.defaultModel));
  const explicitEffort = config.cli?.effort?.trim();
  const defaultEffort = getDefaultCliEffortForProvider(config.clientId, resolvedModel);
  return Object.freeze({
    clientId: config.clientId,
    carrier: config.carrier,
    configurationSource: config.configurationSource,
    model: resolvedModel,
    effort: explicitEffort || (config.configurationSource === 'native_tool' ? '' : (defaultEffort ?? 'high')),
    ...(defaultEffort ? { effortSource: explicitEffort ? ('member' as const) : ('platform_default' as const) } : {}),
    nativeAuthentication: usesNativeToolConfiguration(config),
    ...(config.executionApproval === 'ask_user' && config.agentProvider
      ? { workspaceWriteApproval: 'ask_user' as const }
      : {}),
  });
}

export type MemberExecutionPreferences = ReturnType<typeof captureMemberExecutionPreferences>;
