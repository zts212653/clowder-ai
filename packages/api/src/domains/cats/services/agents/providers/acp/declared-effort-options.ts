import { type CliEffortPreset, normalizeModelSlug } from '@cat-cafe/shared';
import { isMcodeAcpLaunch } from './mcode-native-compaction.js';

// MiniMax Code's ACP server advertises a "Thinking effort" session option only for models whose
// mcode config declares thinking.effortOptions — 0.8.8 ships five tiers plus its own `default`
// sentinel for exactly these two models. Other ACP clients (Trae, CodeBuddy, …) run the same models
// without that option, so a member has the tiers only when it launches MiniMax Code itself. The
// agent stays the authority: a tier the live session does not advertise is never written to it.
const MCODE_EFFORT_TIERS: readonly CliEffortPreset[] = ['low', 'medium', 'high', 'xhigh', 'max'];
const MCODE_EFFORT_MODELS = new Set(['minimax-m4', 'minimax-m3.1-flash']);

function getMcodeEffortTiers(model: string | null | undefined): readonly CliEffortPreset[] | null {
  // A `#variant` suffix (e.g. `MiniMax-M3#none-thinking`) selects a thinking mode, not another model.
  const modelId = normalizeModelSlug(model)?.split('#')[0];
  return modelId && MCODE_EFFORT_MODELS.has(modelId) ? MCODE_EFFORT_TIERS : null;
}

/**
 * The tiers an ACP member's own client declares for this model, judged from the launch the Host
 * will really use — the declarative seam for provider-specific effort capability. A launch that
 * is not MiniMax Code's ACP server, or a model whose config declares no tiers, declares nothing.
 */
export function declaredAcpEffortOptions(
  launch: Parameters<typeof isMcodeAcpLaunch>[0],
  model?: string | null,
): readonly CliEffortPreset[] | null {
  return isMcodeAcpLaunch(launch) ? getMcodeEffortTiers(model) : null;
}
