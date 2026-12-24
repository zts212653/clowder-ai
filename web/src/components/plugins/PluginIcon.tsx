import { useState } from "react";
import type { DiscoveredPlugin, Locale, PluginInfo } from "../../lib/api";
import { tr } from "../../lib/i18n";

export type IconPlugin = PluginInfo | DiscoveredPlugin;

export function PluginIcon({ plugin }: { plugin: IconPlugin }) {
  // A refreshed list supplies fresh records, even when the image URL is unchanged.
  const [failed, setFailed] = useState<IconPlugin | null>(null);
  return <div className="plg-icon-slot">{renderPluginIcon(plugin, failed, setFailed)}</div>;
}

export function renderPluginIcon(
  plugin: IconPlugin,
  failed: IconPlugin | null,
  onFailure: (p: IconPlugin) => void,
) {
  if (!plugin.iconUrl || failed === plugin) {
    return (
      <span className="plg-icon-fallback" style={{ background: plugin.color || "#6b6962" }}>
        {plugin.name.slice(0, 1).toUpperCase()}
      </span>
    );
  }
  return (
    <img
      key={plugin.version}
      src={plugin.iconUrl}
      alt=""
      width={22}
      height={22}
      draggable={false}
      onError={() => onFailure(plugin)}
    />
  );
}

export function compactSourceLabel(p: PluginInfo, locale?: Locale): string {
  if (!p.source) {
    if (p.bundled || p.sourceType === "bundled") return tr("随包预装", "Bundled", locale);
    return p.sourceType === "manual" ? tr("本机目录", "Local folder", locale) : p.sourceType;
  }
  const cleaned = p.source
    .replace(/^https?:\/\//i, "")
    .replace(/^git@([^:]+):/i, "$1/")
    .replace(/\.git$/i, "");
  const suffix = p.commit ? ` @ ${p.commit}` : "";
  return `${cleaned}${p.subpath ? ` / ${p.subpath}` : ""}${suffix}`;
}

export function repoWebURL(p: PluginInfo): string {
  if (p.homepage && /^https?:\/\//i.test(p.homepage)) return p.homepage;
  if (!p.source) return "";
  const cleaned = p.source
    .replace(/^git@([^:]+):/i, "https://$1/")
    .replace(/\.git$/i, "");
  return /^https?:\/\//i.test(cleaned) ? cleaned : "";
}
