import { PluginArchiveReplacementOfferSchema } from '@cat-cafe/shared';
import { apiFetch } from '@/utils/api-client';
import { apiSessionIdentity } from '@/utils/api-session-identity';

/** Mark a failed owner read; presentation stays at ProjectDataBinding's model boundary. */
export function failRead(error: unknown): never {
  if (error instanceof Error && ['PdlReadError', 'AbortError'].includes(error.name)) throw error;
  const failure = Object.assign(
    new Error(error instanceof Error ? error.message : String(error), { cause: error }),
    error instanceof Error ? error : {},
  );
  failure.name = 'PdlReadError';
  throw failure;
}
/** Application API boundary shared by VM/action bindings; the copied facade is unchanged. */
export async function request<T = Record<string, unknown>>(
  path: string,
  init?: RequestInit,
  options?: Parameters<typeof apiFetch>[2],
): Promise<T> {
  try {
    const response = await apiFetch(path, init, options);
    if (response.status === 204 && response.ok) return undefined as T;
    // A plugin route may answer with its own page (text/html); everything else is JSON.
    const body = (response.headers.get('content-type') ?? '').startsWith('text/html')
      ? await response.text()
      : await response.json();
    const errorEnvelope =
      body &&
      typeof body === 'object' &&
      'error' in body &&
      Object.keys(body).every((key) => ['error', 'details', 'message', 'code', 'statusCode'].includes(key));
    if (!response.ok || errorEnvelope) {
      const detail = body && typeof body === 'object' ? body : {},
        error = detail.error;
      const message = typeof error === 'string' ? error : (error?.message ?? error?.code);
      const replacement =
        path === '/api/plugin-manager/plugins/install' &&
        response.status === 409 &&
        detail.code === 'ARCHIVE_REPLACEMENT_CONFIRMATION_REQUIRED'
          ? PluginArchiveReplacementOfferSchema.safeParse(detail.replacement)
          : undefined;
      throw Object.assign(new Error(message ?? `请求失败 (${response.status})`), {
        status: response.status,
        ...(replacement?.success ? { replacement: replacement.data } : {}),
        code: detail.code ?? (error && typeof error === 'object' ? error.code : undefined),
      });
    }
    return body as T;
  } catch (error) {
    if ((init?.method ?? 'GET') !== 'GET' || init?.signal?.aborted) throw error;
    failRead(error);
  }
}
export const write = <T = Record<string, unknown>>(path: string, body: unknown, method = 'POST') =>
  request<T>(path, { method, headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });

// A failed baseline POST can be the only interruption that needs an HTTP recovery event.
export const publishThemeBaseline = (baseline: Record<string, unknown>) =>
  request(
    '/api/config/console-themes/baseline',
    { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ baseline }) },
    { sessionIdentity: apiSessionIdentity.getSnapshot() },
  );
