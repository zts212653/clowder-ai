/** DSH stores an opaque ACP [provider, model] route; the display label reads `模型 · provider`. */
export function dshModelLabel(value: string) {
  if (!value.startsWith('[')) return value;
  try {
    const route: unknown = JSON.parse(value);
    return Array.isArray(route) && route.length === 2 && route.every((part) => typeof part === 'string' && part)
      ? `${route[1]} · ${route[0]}`
      : value;
  } catch {
    return value;
  }
}
