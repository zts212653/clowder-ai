import type { DesktopWindowContribution, PluginManifest } from '@clowder-ai/plugin-contract';
import type { CompanionCommand } from '@clowder-ai/plugin-contract-beta21';
import { companionContractModules } from './companion-contract-modules.js';
import { type CompanionContract, isCompanionContract } from './published-companion-v2.js';

// The trusted CJS desktop kernel imports this compiled ESM Host boundary. Package
// resolution stays in the API installation and uses the contract's import export.
export function validateCompanionCommand(value: unknown): value is CompanionCommand {
  return companionContractModules['0.1.0-beta.21']().validateCompanionCommand(value);
}

// The kernel reads capabilities from the same table the Host admitted the archive with.
export { companionContractHas } from './published-companion-v2.js';

export function companionCommandValidator(contract: CompanionContract = '0.1.0-beta.21'): (value: unknown) => boolean {
  if (!isCompanionContract(contract)) throw new Error('Unsupported companion contract');
  return companionContractModules[contract]().validateCompanionCommand;
}

/** The complete reply the desktop session assembles (base + `appAssist`, and `desk` from 0.3.3). */
export function appAssistReplyValidator(contract: CompanionContract): (value: unknown) => boolean {
  if (contract !== '0.1.0-beta.29' && contract !== '0.3.3-candidate.0') {
    throw new Error('Unsupported app-assist contract');
  }
  return companionContractModules[contract]().validateCompanionReply;
}

/** This Host consumer admits one declarative companion body. Package code never
 * runs in the Host or Electron main process; media is separately user-admitted.
 */
export function desktopWindowContribution(manifest: PluginManifest): DesktopWindowContribution | undefined {
  const contributions = manifest.contributions ?? [];
  const feature = manifest.features[0];
  const contribution = contributions[0];
  if (
    manifest.runtime?.transport !== 'builtin' ||
    manifest.runtime.entrypoint !== undefined ||
    (manifest.data?.length ?? 0) !== 0 ||
    manifest.signals !== undefined ||
    contributions.length !== 1 ||
    contribution?.type !== 'desktop-window' ||
    manifest.features.length !== 1 ||
    !feature ||
    feature.resources.length !== 0 ||
    feature.contributions?.length !== 1 ||
    feature.contributions[0].type !== contribution.type ||
    feature.contributions[0].id !== contribution.id
  )
    return undefined;
  return contribution;
}
