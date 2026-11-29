import { asCodexAppServerRecord } from './CodexAppServerEventMapper.js';

const COUNTERS = [
  ['inputTokens', 'input_tokens'],
  ['outputTokens', 'output_tokens'],
  ['cachedInputTokens', 'cached_input_tokens'],
] as const;
type Counter = { baseline?: number; total?: number; lower?: number; pending: number; gap: boolean; at?: number };
const valid = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
type PartialField = 'inputTokens' | 'outputTokens' | 'cacheReadTokens';
export function codexUsagePartialFields(value: unknown): PartialField[] {
  return Array.isArray(value)
    ? value.filter(
        (field): field is PartialField =>
          field === 'inputTokens' || field === 'outputTokens' || field === 'cacheReadTokens',
      )
    : [];
}

/** Keep lifetime anchors and reported lower bounds separately, including gaps in individual fields. */
export class WatcherTokenUsage {
  private readonly fields = new Map<string, Counter>();
  private snapshot: string | undefined;
  private observations = 0;
  private reset = false;
  private paired = false;
  private partial: PartialField[] = [];
  observe(value: unknown): Record<string, number> | undefined {
    if (this.reset) return;
    const usage = asCodexAppServerRecord(value);
    const last = asCodexAppServerRecord(usage?.last);
    const total = asCodexAppServerRecord(usage?.total);
    if (!last && !total) return;
    const snapshot = JSON.stringify(COUNTERS.map(([name]) => [last?.[name], total?.[name]]));
    if (snapshot === this.snapshot) return;
    this.snapshot = snapshot;
    this.partial = [];
    const index = ++this.observations;
    if (
      COUNTERS.some(([native, field]) => {
        const totalValue = total?.[native];
        const state = this.fields.get(field);
        return (
          valid(totalValue) &&
          ((state?.total !== undefined && totalValue < state.total + state.pending) ||
            (index === 1 && valid(last?.[native]) && totalValue < last[native]))
        );
      })
    ) {
      this.reset = true;
      this.paired = false;
      this.partial = this.aggregatePartialFields();
      return {};
    }
    const priorInput = this.fields.get('input_tokens');
    const newRequest =
      priorInput?.total !== undefined &&
      !priorInput.gap &&
      priorInput.pending === 0 &&
      valid(total?.inputTokens) &&
      valid(last?.inputTokens) &&
      last.inputTokens > 0 &&
      total.inputTokens - priorInput.total >= last.inputTokens;
    const delta: Record<string, number> = {};
    const spans: Record<string, number | undefined> = {};
    for (const [native, field] of COUNTERS) {
      const state = this.fields.get(field) ?? { pending: 0, gap: false };
      this.fields.set(field, state);
      const recent = last?.[native],
        cumulative = total?.[native];
      const fullInterval =
        valid(cumulative) && ((state.total !== undefined && !state.gap) || (index === 1 && valid(recent)));
      if (!fullInterval) this.partial.push(native === 'cachedInputTokens' ? 'cacheReadTokens' : native);
      spans[field] = state.gap ? undefined : state.at;
      if (valid(cumulative)) {
        if (state.total !== undefined) {
          const increase = cumulative - state.total - state.pending;
          // Recovered amounts span an unknown interval. Only the current last is attributable now.
          if (state.gap) {
            if (valid(recent)) delta[field] = Math.min(increase, recent);
          } else delta[field] = increase;
        } else if (valid(recent)) {
          if (index === 1 && cumulative >= recent) state.baseline = cumulative - recent;
          delta[field] = Math.max(0, recent - (state.lower ?? 0));
        }
        state.total = cumulative;
        state.pending = 0;
        state.gap = false;
        state.at = index;
      } else {
        if (valid(recent)) {
          // No cumulative identity: identical/amended last snapshots cannot prove new calls.
          delta[field] = newRequest ? recent : Math.max(0, recent - (state.lower ?? 0));
          state.pending += delta[field];
        }
        state.gap = true;
      }
      if (delta[field] !== undefined) state.lower = (state.lower ?? 0) + delta[field];
    }
    const sameLast = delta.input_tokens === last?.inputTokens && delta.cached_input_tokens === last?.cachedInputTokens;
    const sameSpan = spans.input_tokens !== undefined && spans.input_tokens === spans.cached_input_tokens;
    this.paired = delta.input_tokens !== undefined && delta.cached_input_tokens !== undefined && (sameLast || sameSpan);
    return delta;
  }
  value(): Record<string, number> | undefined {
    if (this.reset) return;
    const values = Object.fromEntries(
      [...this.fields].flatMap(([name, state]) =>
        state.baseline === undefined || state.total === undefined || state.gap
          ? []
          : [[name, state.total - state.baseline + state.pending]],
      ),
    );
    return Object.keys(values).length ? values : undefined;
  }
  knownValue(): Record<string, number> | undefined {
    const values = Object.fromEntries(
      [...this.fields].flatMap(([name, state]) => (state.lower === undefined ? [] : [[name, state.lower]])),
    );
    return Object.keys(values).length ? values : undefined;
  }
  partialFields(): PartialField[] {
    // Recovery does not prove which side of a day boundary consumed the missing interval.
    return this.partial;
  }
  aggregatePartialFields(): PartialField[] {
    const value = this.value();
    return COUNTERS.flatMap(([name, field]) =>
      value?.[field] === undefined ? [name === 'cachedInputTokens' ? 'cacheReadTokens' : name] : [],
    );
  }
  ratioEligible(): boolean {
    return this.paired;
  }
  count(): number {
    return this.observations;
  }
}
