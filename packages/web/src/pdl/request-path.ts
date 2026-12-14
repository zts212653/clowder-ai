/**
 * Joins a request path and its query params without corrupting the separator.
 *
 * Two shapes have to stay exact: an empty param set adds nothing at all (no trailing `?`),
 * and a path that already carries a query is extended with `&` rather than a second `?`.
 * Plugin frame bridges pass the query inside the path, so both cases reach here directly.
 */
export function withQuery(path: string, params?: Record<string, string>): string {
  const search = params ? new URLSearchParams(params).toString() : '';
  if (!search) return path;
  const separator = path.includes('?') ? (/[?&]$/.test(path) ? '' : '&') : '?';
  return `${path}${separator}${search}`;
}
