import type { PluginManagerListItem } from '@cat-cafe/shared';
import { request } from './owner-api';

/**
 * Installed package artwork is read in one batch and inlined, so rows never fall back to one
 * `/icon` request per plugin. The protocol only accepts PNG/SVG data URLs and at most 32 ids.
 */
const MAX_ICON_BATCH = 32;
const DATA_ICON_SRC = /^data:image\/(?:png|svg\+xml);base64,[A-Za-z0-9+/]+={0,2}$/;
/** Host's per-package artwork route; uninstalled candidates cannot be read from the batch. */
const HOST_ICON_SRC = /^\/api\/plugin-manager\/plugins\/[^/?#]+\/icon$/;

interface IconOwner {
  pluginId: string;
  artifact: PluginManagerListItem['artifact'];
  packageDigest: string | null;
  icon?: PluginManagerListItem['icon'];
}

interface PluginIconTarget {
  pluginId: string;
  packageDigest: string | null;
  key: string;
}

/** Icons are reused by package digest, so an upgraded package asks for its own artwork. */
const resolvedIcons = new Map<string, string>();
/** A successful response without this icon is final for the digest; the row keeps its placeholder. */
const absentIcons = new Set<string>();
const pendingIcons = new Map<string, Promise<void>>();
/** Package artwork replaced by the built-in placeholder: keyed by digest so an upgrade cannot inherit it. */
const placeholderTypes = new Map<string, 'svg' | 'png'>();

function iconKey(pluginId: string, packageDigest: string | null): string {
  return pluginId + '\u0000' + (packageDigest ?? '');
}

function isInlineIcon(src: unknown): src is string {
  return typeof src === 'string' && DATA_ICON_SRC.test(src);
}

function isHostIconSrc(icon: IconOwner['icon']): boolean {
  const src = typeof icon === 'string' ? icon : icon?.src;
  return typeof src === 'string' && HOST_ICON_SRC.test(src);
}

function isPlaceholder(plugin: IconOwner): boolean {
  return (
    plugin.artifact === 'installed' &&
    placeholderTypes.has(iconKey(plugin.pluginId, plugin.packageDigest)) &&
    (plugin.icon === 'puzzle' || plugin.icon === undefined)
  );
}

function needsIcon(plugin: IconOwner): boolean {
  if (plugin.artifact !== 'installed') return false;
  if (plugin.icon && typeof plugin.icon === 'object') return !isInlineIcon(plugin.icon.src);
  return isPlaceholder(plugin);
}

/**
 * Keep the list usable while artwork is still being read: an installed object icon becomes the
 * built-in plugin placeholder until its data URL is known. Uninstalled rows cannot use the installed
 * batch, so artwork still pointing at the Host's per-package `/icon` route becomes the same
 * placeholder instead of triggering a browser request per row. Custom artwork, data URLs, string
 * icons and every other uninstalled value keep their existing behavior.
 */
export function withInstalledPluginIcons<T extends IconOwner>(plugins: T[]): T[] {
  let changed = false;
  const next = plugins.map((plugin) => {
    if (plugin.artifact !== 'installed') {
      if (!isHostIconSrc(plugin.icon)) return plugin;
      changed = true;
      return { ...plugin, icon: 'puzzle' };
    }
    const key = iconKey(plugin.pluginId, plugin.packageDigest);
    if (plugin.icon && typeof plugin.icon === 'object' && !isInlineIcon(plugin.icon.src)) {
      placeholderTypes.set(key, plugin.icon.type);
      changed = true;
      const src = resolvedIcons.get(key);
      return { ...plugin, icon: src ? { ...plugin.icon, src } : 'puzzle' };
    }
    if (!isPlaceholder(plugin)) return plugin;
    const src = resolvedIcons.get(key);
    if (!src) return plugin;
    changed = true;
    return { ...plugin, icon: { type: placeholderTypes.get(key) ?? 'svg', src } };
  });
  return changed ? next : plugins;
}

function iconEntry(
  icons: unknown[],
  pluginId: string,
): { pluginId: string; packageDigest: string; src: string } | undefined {
  for (const candidate of icons) {
    if (!candidate || typeof candidate !== 'object') continue;
    const entry = candidate as Record<string, unknown>;
    if (entry.pluginId !== pluginId) continue;
    return {
      pluginId,
      packageDigest: typeof entry.packageDigest === 'string' ? entry.packageDigest : '',
      src: typeof entry.src === 'string' ? entry.src : '',
    };
  }
}

// Two list reads in the same tick (theme start + PDL phase) ask for the same batch. Join the
// in-flight request instead of issuing a duplicate one.
const batchReads = new Map<string, Promise<void>>();

function startIconRead(targets: PluginIconTarget[]): Promise<void> {
  const ids = targets.map((target) => encodeURIComponent(target.pluginId)).join(',');
  // The digest is part of a row's key: an upgrade asks for the same ids under a new digest and must
  // not join the previous artwork read.
  const batchKey = ids + '|' + targets.map((target) => target.key).join(',');
  const pendingBatch = batchReads.get(batchKey);
  if (pendingBatch) return pendingBatch;
  const read = request<{ icons?: unknown }>('/api/plugin-manager/plugins/_local/icons?ids=' + ids, undefined, {
    notifyFailure: false,
  })
    .then(
      (body) => {
        // An unreadable batch is a transport failure, not a final "icon absent": an explicit list read
        // may ask again, and the row keeps its placeholder in the meantime.
        if (!Array.isArray(body?.icons)) return;
        for (const target of targets) {
          const entry = iconEntry(body.icons, target.pluginId);
          if (!entry) {
            absentIcons.add(target.key);
            continue;
          }
          // A list row read before an upgrade can still carry the older digest; leave it pending so
          // the next list read asks again instead of pinning the wrong artwork to this row.
          if (target.packageDigest && entry.packageDigest !== target.packageDigest) continue;
          if (!isInlineIcon(entry.src)) {
            absentIcons.add(target.key);
            continue;
          }
          resolvedIcons.set(target.key, entry.src);
          if (entry.packageDigest) resolvedIcons.set(iconKey(target.pluginId, entry.packageDigest), entry.src);
        }
      },
      () => undefined,
    )
    .finally(() => {
      if (batchReads.get(batchKey) === read) batchReads.delete(batchKey);
    });
  batchReads.set(batchKey, read);
  for (const target of targets) pendingIcons.set(target.key, read);
  void read.finally(() => {
    for (const target of targets) if (pendingIcons.get(target.key) === read) pendingIcons.delete(target.key);
  });
  return read;
}

/**
 * Start (or join) the batch read for the installed package icons these rows still need. Resolves
 * once those reads settle; a transport failure leaves the keys unmarked so an explicit list read
 * can try again, while an entry missing from a successful response is never retried.
 */
export function readInstalledPluginIcons(plugins: readonly IconOwner[]): Promise<void> {
  const next: PluginIconTarget[] = [];
  const waiting = new Set<Promise<void>>();
  const seen = new Set<string>();
  for (const plugin of plugins) {
    if (!needsIcon(plugin)) continue;
    const key = iconKey(plugin.pluginId, plugin.packageDigest);
    if (resolvedIcons.has(key) || absentIcons.has(key) || seen.has(key)) continue;
    seen.add(key);
    const pending = pendingIcons.get(key);
    if (pending) {
      waiting.add(pending);
      continue;
    }
    next.push({ pluginId: plugin.pluginId, packageDigest: plugin.packageDigest, key });
  }
  for (let start = 0; start < next.length; start += MAX_ICON_BATCH) {
    waiting.add(startIconRead(next.slice(start, start + MAX_ICON_BATCH)));
  }
  return Promise.all([...waiting]).then(() => undefined);
}
