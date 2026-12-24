import type { PluginInfo } from "./api.ts";

export interface ActivePluginSlot { key: string; pluginId: string; entry: string; title: string }

export interface ResolvedSaveCopyCapability {
  allowed: boolean;
  ext: string;
  mimeType: string;
}

const VALID_EXT_RE = /^\.[a-z0-9]+$/;
const VALID_MIME_RE = /^[a-z0-9][a-z0-9!#$&^_.+-]{0,63}\/[a-z0-9][a-z0-9!#$&^_.+-]{0,127}$/;
const DEFAULT_BINARY_MIME = "application/octet-stream";

let activePlugins: PluginInfo[] = [];
const listeners = new Set<() => void>();

export function syncActivePlugins(list: PluginInfo[]) {
  activePlugins = list.filter((p) => p.enabled && p.status === "active" && p.kind === "extension");
  for (const cb of [...listeners]) cb();
}

export const getActivePlugins = () => activePlugins;

export function subscribeActivePlugins(cb: () => void) {
  listeners.add(cb);
  return () => { listeners.delete(cb); };
}

export function slotOf(p: PluginInfo, entry: string, title?: string): ActivePluginSlot {
  return { key: p.id + ":" + entry, pluginId: p.id, entry, title: title?.trim() || p.name };
}

function normalizeExt(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim().toLowerCase();
  if (!trimmed) return "";
  const ext = trimmed.startsWith(".") ? trimmed : "." + trimmed;
  return VALID_EXT_RE.test(ext) ? ext : "";
}

function extractFileExt(fileName?: string): string {
  if (!fileName) return "";
  const base = fileName.split(/[\\/]/).pop() ?? "";
  const dot = base.lastIndexOf(".");
  if (dot <= 0) return "";
  return normalizeExt(base.slice(dot));
}

export function findContentProvider(plugins: PluginInfo[], fileName?: string): ActivePluginSlot | null {
  const lower = fileName?.toLowerCase();
  if (!lower) return null;
  for (const p of plugins) {
    for (const cp of p.contentProviders ?? []) {
      if (!cp?.entry?.trim() || !Array.isArray(cp.extensions)) continue;
      const matches = cp.extensions.some((raw) => {
        if (typeof raw !== "string" || raw.trim().length <= 1) return false;
        return lower.endsWith((raw.startsWith(".") ? raw : "." + raw).toLowerCase());
      });
      if (matches) return slotOf(p, cp.entry, cp.title);
    }
  }
  return null;
}

/**
 * Resolves whether an active content provider is permitted to save a revised copy
 * of `fileName` to Works, along with the validated extension and MIME type.
 *
 * Fail-closed by default: a content provider must carry an explicit `saveCopy`
 * capability with `enabled: true` (legacy v2 manifests are normalized on the backend).
 */
export function resolveContentProviderSaveCopy(
  plugins: PluginInfo[],
  pluginId: string,
  entry: string,
  fileName?: string,
): ResolvedSaveCopyCapability {
  const denied: ResolvedSaveCopyCapability = { allowed: false, ext: "", mimeType: DEFAULT_BINARY_MIME };
  const ext = extractFileExt(fileName);
  if (!ext) return denied;

  const plugin = plugins.find((p) => p.id === pluginId);
  const provider = plugin?.contentProviders?.find((cp) => cp?.entry === entry);
  if (!provider || !Array.isArray(provider.extensions)) return denied;

  const providerExts = new Set(provider.extensions.map(normalizeExt).filter(Boolean));
  if (!providerExts.has(ext)) return denied;

  const sc = provider.saveCopy;
  if (!sc || !sc.enabled) return denied;

  const allowedExts = Array.isArray(sc.extensions) && sc.extensions.length > 0
    ? new Set(sc.extensions.map(normalizeExt).filter((e) => e && providerExts.has(e)))
    : providerExts;
  if (!allowedExts.has(ext)) return denied;

  const rawMime = sc.mimeTypes?.[ext];
  const normalizedMime = typeof rawMime === "string" ? rawMime.trim().toLowerCase() : "";
  const mimeType = VALID_MIME_RE.test(normalizedMime) ? normalizedMime : DEFAULT_BINARY_MIME;
  return { allowed: true, ext, mimeType };
}
