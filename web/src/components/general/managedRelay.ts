import type { RelayStatusView } from "../../lib/api.ts";

const stripScheme = (u: string) => u.trim().replace(/^https?:\/\//i, "").replace(/\/+$/, "");

export function shouldShowManagedRelayRow(st: RelayStatusView | null): boolean {
  return Boolean(st?.remoteDisabled && (st.defaultRelayUrl.trim() || st.usingCustom));
}

export function formatManagedRelayHint(
  st: RelayStatusView,
  err: string,
  L: (zh: string, en: string) => string,
): string {
  if (err) return err;
  const def = stripScheme(st.defaultRelayUrl);
  if (st.usingCustom) {
    const cur = stripScheme(st.customRelayUrl || st.relayUrl);
    return def
      ? L(`当前自定义 ${cur} · 默认 ${def}`, `Custom ${cur} · Default ${def}`)
      : L(`当前自定义 ${cur}`, `Custom ${cur}`);
  }
  if (!def) return L("已按策略关闭中继", "Relay disabled by policy");
  return st.connected
    ? L(`插件默认 · ${def}（已连接）`, `Managed default · ${def} (connected)`)
    : L(`插件默认 · ${def}`, `Managed default · ${def}`);
}
