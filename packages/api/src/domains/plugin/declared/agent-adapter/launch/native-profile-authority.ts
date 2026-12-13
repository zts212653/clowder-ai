import type { AgentAdapterEntry, AgentAdapterLaunchPlan } from '@clowder-ai/agent-contract';
import { isVerifiedAgentArchive } from '../verified-agent-archive.js';

/**
 * The Host inventory record for the contribution being launched. It is only a capability when the
 * running admission still matches the bundled manifest identity, the archived package digest and
 * the declared contribution; those checks live in `isVerifiedAgentArchive`.
 */
export type NativeProfileAuthority = {
  instance: Parameters<typeof isVerifiedAgentArchive>[0]['instance'];
  packageRecord?: Parameters<typeof isVerifiedAgentArchive>[0]['packageRecord'];
  entry: AgentAdapterEntry;
};

/**
 * A native-profile helper may receive Host identity and credential-free network keys only when all
 * of the following hold:
 * - the contribution is the verified bundled archive (identity + archive digest + declaration),
 * - the selected plan is a normal `startTurn` helper that carries its own native input,
 * - the helper is not a registered ACP launcher (that path owns its own environment).
 *
 * A plugin name, a non-empty `nativeInput` or a plugin-declared `requiresNativeProfile` never
 * authorizes this projection by itself.
 */
export function admitsNativeProfileHelper(
  authority: NativeProfileAuthority,
  plan: AgentAdapterLaunchPlan,
): boolean {
  if (!authority.packageRecord || typeof authority.packageRecord.version !== 'string') return false;
  if (plan.action !== 'startTurn' || (plan.mode ?? 'normal') !== 'normal') return false;
  if (plan.executable.source !== 'packageNode') return false;
  const nativeInput = plan.executable.nativeInput;
  if (!nativeInput || nativeInput.registeredAcp) return false;
  return isVerifiedAgentArchive(
    { instance: authority.instance, packageRecord: authority.packageRecord },
    authority.entry,
  );
}
