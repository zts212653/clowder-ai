/** Only the display label is decoded. The original ACP route remains the saved model key. */
export function dshModelLabel(value: unknown, english = false): string {
  if (value == null || value === '') return '';
  const unrecognized = english ? 'Saved model' : '已保存的模型';
  let route = value;
  if (typeof value === 'string') {
    if (value.trimStart().startsWith('{')) return unrecognized;
    if (!value.trimStart().startsWith('[')) return value;
    try {
      route = JSON.parse(value);
    } catch {
      return unrecognized;
    }
  }
  if (
    Array.isArray(route) &&
    route.length === 2 &&
    route.every((part) => typeof part === 'string' && part.trim() && !/^[{\[]/.test(part.trimStart()))
  )
    return `${route[1]} · ${route[0]}`;
  return unrecognized;
}
