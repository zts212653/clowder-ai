export interface PromptHookDiagnostic {
  readonly reason:
    | 'unauthorized_section'
    | 'over_budget'
    | 'deadline'
    | 'dispatch_budget'
    | 'invalid_result'
    | 'action_failed';
  readonly observedAt: number;
}

// Keep the last failure for the live contribution only; never persist prompt or session data.
const latest = new WeakMap<object, { readonly ownerUserId: string; readonly diagnostic: PromptHookDiagnostic }>();

export function recordPromptHookDiagnostic(
  binding: object,
  reason: PromptHookDiagnostic['reason'],
  ownerUserId: string,
): void {
  latest.set(binding, { ownerUserId, diagnostic: { reason, observedAt: Date.now() } });
}

export function latestPromptHookDiagnostic(binding: object, ownerUserId: string): PromptHookDiagnostic | undefined {
  const entry = latest.get(binding);
  return entry?.ownerUserId === ownerUserId ? entry.diagnostic : undefined;
}
