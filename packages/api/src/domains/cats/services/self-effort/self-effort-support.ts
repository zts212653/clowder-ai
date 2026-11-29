import { catRegistry, getSelfEffortOptionsForProvider, type SelfEffortChoice } from '@cat-cafe/shared';
import { isCatAvailable } from '../../../../config/cat-config-loader.js';
import { getCatModel } from '../../../../config/cat-models.js';

export interface SelfEffortSupport {
  provider: string;
  model: string | null;
  /** What the cat may pick for itself on this model (never max). */
  options: readonly SelfEffortChoice[];
}

/**
 * F262 Phase C: may this cat set its own next-turn effort? Uses the same effective-model lookup as the
 * thread effort panel, so the switch, the tool and the panel always agree. null = not on the trial list.
 */
export function getSelfEffortSupport(catId: string): SelfEffortSupport | null {
  const config = catRegistry.tryGet(catId)?.config;
  if (!config || !isCatAvailable(catId)) return null;
  const model = getCatModel(catId);
  const options = getSelfEffortOptionsForProvider(config.clientId, model);
  return options ? { provider: config.clientId, model, options } : null;
}
