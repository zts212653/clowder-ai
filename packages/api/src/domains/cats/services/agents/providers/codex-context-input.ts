import type { TokenUsage } from '../../types.js';

/** Context fullness is a latest observation, never an accumulator or an older counter fallback. */
export function withCodexContextInput(usage: TokenUsage | undefined, observed: unknown): TokenUsage {
  const next = { ...usage };
  delete next.lastTurnInputTokens;
  if (typeof observed === 'number' && Number.isSafeInteger(observed) && observed >= 0)
    next.lastTurnInputTokens = observed;
  return next;
}
