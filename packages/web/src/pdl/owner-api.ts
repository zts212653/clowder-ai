import { PluginArchiveReplacementOfferSchema } from '@cat-cafe/shared';
import { apiFetch } from '@/utils/api-client';
import { waitForInitialMemory } from '@/utils/memory-startup';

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
/** A bare image request cannot carry the owner API headers. Retry only declared plugin artwork. */
export async function recoverPluginIcon(image: HTMLImageElement) {
  const path = image.getAttribute('src');
  const id = path?.match(/^\/api\/plugin-manager\/plugins\/([a-z0-9][a-z0-9._-]*)\/icon$/i)?.[1];
  if (!id || !path || !image.parentElement?.classList.contains('glyph')) return;
  const response = await apiFetch(path).catch(() => undefined);
  const type = response?.headers.get('content-type')?.split(';')[0];
  const blob =
    response?.ok && (type === 'image/svg+xml' || type === 'image/png')
      ? await response.blob().catch(() => undefined)
      : undefined;
  if (!image.isConnected || image.getAttribute('src') !== path) return;
  if (blob) {
    const url = URL.createObjectURL(blob);
    image.src = url;
    const decoded = await image.decode().then(
      () => true,
      () => false,
    );
    URL.revokeObjectURL(url);
    if (decoded || image.getAttribute('src') !== url) return;
  }
  image.parentElement?.querySelector(':scope > .img-fallback')?.remove();
  image.replaceWith((id.split(/[.-]/).at(-1) || id)[0].toUpperCase());
}

/** Application API boundary shared by VM/action bindings; the copied facade is unchanged. */
export async function request<T = Record<string, unknown>>(
  path: string,
  init?: RequestInit,
  options?: Parameters<typeof apiFetch>[2],
): Promise<T> {
  try {
    const startup = (init?.method ?? 'GET') === 'GET' && waitForInitialMemory(path, init?.signal);
    if (startup) await startup;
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
