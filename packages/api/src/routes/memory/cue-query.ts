/** Match the existing 100-invocation history window and bound JSON parsing work. */
export function parseCueInvocationBatch(raw: unknown): string[] | null {
  if (typeof raw !== 'string' || raw.length > 16_384) return null;
  try {
    const ids: unknown = JSON.parse(raw);
    if (
      !Array.isArray(ids) ||
      !ids.length ||
      ids.length > 100 ||
      ids.some((id) => typeof id !== 'string' || !id.length || id.length > 500)
    )
      return null;
    return [...new Set(ids as string[])];
  } catch {
    return null;
  }
}
