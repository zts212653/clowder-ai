/** A context measurement is complete only when every native input component is known. */
export function sumVerifiedInputTokens(components: readonly unknown[]): number | undefined {
  let total = 0;
  for (const value of components) {
    if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) return undefined;
    total += value;
    if (!Number.isSafeInteger(total)) return undefined;
  }
  return total;
}
