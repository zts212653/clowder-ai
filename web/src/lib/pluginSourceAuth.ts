import { ApiError } from "./api/client.ts";
import type { PluginSourceAuthHint } from "./api/systemTypes.ts";
import {
  captureDesktopPluginSourceAuth,
  supportsDesktopPluginAuth,
  type DesktopPluginAuthResult,
} from "./desktopBridge.ts";

export type PluginSourceAuthCaptureFn = (pluginId: string, sourceId: string) => Promise<DesktopPluginAuthResult>;

export interface PluginSourceAuthCoordinator {
  authenticate: (pluginId: string, sourceId: string) => Promise<DesktopPluginAuthResult>;
  authenticateHints: (
    items: readonly PluginSourceAuthHint[],
    opts?: { onAuthRecovered?: (sourceId: string) => void },
  ) => Promise<Set<string>>;
  runWithRetry: <T>(
    fn: () => Promise<T>,
    opts?: { onAuthRecovered?: (sourceId: string) => void },
  ) => Promise<T>;
}

/**
 * Coordinates interactive browser auth capture per plugin source:
 * 1. Deduplicates concurrent login prompts for the same source (single-flight).
 * 2. Reuses credentials captured while an older request was already in flight,
 *    avoiding duplicate login prompts after sign-in succeeds.
 */
export function createPluginSourceAuthCoordinator(
  captureAuth: PluginSourceAuthCaptureFn = captureDesktopPluginSourceAuth,
  canBrowserAuth: () => boolean = supportsDesktopPluginAuth,
  now: () => number = Date.now,
): PluginSourceAuthCoordinator {
  const inFlight = new Map<string, Promise<DesktopPluginAuthResult>>();
  const lastSuccessAt = new Map<string, number>();

  const authenticate = (pluginId: string, sourceId: string): Promise<DesktopPluginAuthResult> => {
    const key = `${pluginId}:${sourceId}`;
    const existing = inFlight.get(key);
    if (existing) return existing;

    const task = captureAuth(pluginId, sourceId)
      .then((res) => {
        if (res.ok) lastSuccessAt.set(key, now());
        return res;
      })
      .finally(() => {
        if (inFlight.get(key) === task) inFlight.delete(key);
      });
    inFlight.set(key, task);
    return task;
  };

  const runWithRetry = async <T>(
    fn: () => Promise<T>,
    opts?: { onAuthRecovered?: (sourceId: string) => void },
  ): Promise<T> => {
    const startedAt = now();
    try {
      return await fn();
    } catch (err) {
      if (!(err instanceof ApiError) || err.data?.authRequired !== true) throw err;
      if (err.data.canBrowserAuth !== true || !canBrowserAuth()) throw err;
      const pluginId = typeof err.data.pluginId === "string" ? err.data.pluginId : "";
      const sourceId = typeof err.data.sourceId === "string" ? err.data.sourceId : "";
      if (!sourceId) throw err;

      const key = `${pluginId}:${sourceId}`;
      const succeededAt = lastSuccessAt.get(key) ?? 0;
      if (succeededAt >= startedAt) {
        return await fn();
      }

      const authRes = await authenticate(pluginId, sourceId);
      if (authRes.ok) {
        opts?.onAuthRecovered?.(sourceId);
        return await fn();
      }
      throw err;
    }
  };

  const authenticateHints = async (
    items: readonly PluginSourceAuthHint[],
    opts?: { onAuthRecovered?: (sourceId: string) => void },
  ): Promise<Set<string>> => {
    const recovered = new Set<string>();
    if (!canBrowserAuth()) return recovered;
    const seen = new Set<string>();
    for (const item of items) {
      if (!item.authRequired || !item.canBrowserAuth || !item.authSourceId) continue;
      const key = `${item.authPluginId ?? ""}:${item.authSourceId}`;
      if (seen.has(key)) continue;
      seen.add(key);
      try {
        const res = await authenticate(item.authPluginId ?? "", item.authSourceId);
        if (res.ok) {
          recovered.add(item.authSourceId);
          opts?.onAuthRecovered?.(item.authSourceId);
        }
      } catch {
        // Keep the inline auth hint on the item so the user can retry manually.
      }
    }
    return recovered;
  };

  return { authenticate, authenticateHints, runWithRetry };
}

export const pluginSourceAuth = createPluginSourceAuthCoordinator();
