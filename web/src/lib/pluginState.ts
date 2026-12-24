import { tr } from "./i18n.ts";

const stateError = () => tr("状态数据无效或超过 128 KiB", "State data is invalid or exceeds 128 KiB");

export function handlePluginState(data: Record<string, unknown>, mode: string, pluginId: string, reply: (ok: boolean, result: unknown) => void) {
  if (mode !== "composer_toolbar" && mode !== "sidebar_nav") return reply(false, tr("当前挂点不支持该操作", "This mount point does not support this operation"));
  const key = `clowder.plugin.state.${pluginId}`;
  if (data.intent === "readPluginState") {
    let value: string | null;
    try { value = localStorage.getItem(key); } catch { return reply(false, tr("本地存储不可用", "Local storage is unavailable")); }
    return reply(true, { value });
  }
  const value = data.value;
  if (value !== null && typeof value !== "string") return reply(false, stateError());
  if (typeof value === "string" && (value.length > 128 * 1024 || new TextEncoder().encode(value).byteLength > 128 * 1024)) return reply(false, stateError());
  try {
    if (value === null) localStorage.removeItem(key);
    else localStorage.setItem(key, value);
  } catch { return reply(false, tr("本地存储不可用", "Local storage is unavailable")); }
  return reply(true, null);
}
