import {
  type CliEffortPreset,
  catRegistry,
  getCliEffortOptionsForProvider,
  resolveCliEffortOverride,
} from '@cat-cafe/shared';
import { getCatEffort } from '../../../../../config/cat-config-loader.js';
import type { AgentServiceOptions } from '../../../../cats/services/types.js';

/**
 * Resolve the invocation effort once for every Kimi carrier.
 * Passed to kimi-code via the KIMI_MODEL_THINKING_EFFORT env override (the
 * CLI's operational effort channel; bypasses support_efforts but cannot
 * re-enable thinking the user turned off).
 *
 * Declared model tiers take precedence over legacy name-based compatibility.
 * Null means no tier control; undefined leaves the native configuration alone.
 */
export function resolveKimiEffortLevel(
  catId: string,
  effectiveModel: string | null | undefined,
  override: CliEffortPreset | null | undefined,
  preferences?: AgentServiceOptions['executionPreferences'],
  declaredEfforts?: readonly string[] | null,
): string | null | undefined {
  if (declaredEfforts !== undefined) {
    if (!declaredEfforts?.length) return null;
    // Frozen platform defaults are not a member choice. With declared tiers,
    // leave their resolution to the CLI instead of validating a synthesized high.
    const memberEffort = preferences ? preferences.effort : catRegistry.tryGet(catId)?.config.cli?.effort?.trim();
    const inherited = preferences?.effortSource === 'platform_default' ? undefined : memberEffort;
    const selected = override && declaredEfforts.includes(override) ? override : inherited;
    if (!selected) return undefined;
    if (!declaredEfforts.includes(selected)) throw new Error(`kimi_effort_unsupported:${selected}`);
    return selected;
  }
  if (!getCliEffortOptionsForProvider('kimi', effectiveModel)) return null;
  const inherited = preferences?.effort ?? getCatEffort(catId, undefined, 'kimi', effectiveModel);
  return resolveCliEffortOverride('kimi', effectiveModel, inherited, override).effective;
}
