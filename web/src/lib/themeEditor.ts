import { downloadBlobFile } from "./desktopDownload.ts";
import { api, type PluginInfo } from "./api.ts";
import { getActivePlugins, syncActivePlugins } from "./activePlugins.ts";
import { tr } from "./i18n.ts";

export type Mode = "light" | "dark";
export type Palette = Record<string, string>;
export interface ThemeValues {
  unlinkAccent?: boolean;
  light: Palette;
  dark: Palette;
  radius: string;
  font: string;
}
export interface Preview {
  manifest: { id: string; name: string; author?: string; version: string; theme: { wallpaper?: boolean } };
  css: string;
  aliases: [string, string];
  assets: Record<string, string>;
  revision: string;
  editable: boolean;
  flattened: boolean;
  conflict: boolean;
  values: ThemeValues;
}
export type ThemeAction =
  { kind: "copy" | "edit" | "new"; id: string; template?: boolean } | { kind: "import"; file: File };
export interface Saved {
  id: string;
  name: string;
  plugins: PluginInfo[];
  revision: number;
}
const base = "/api/v1/themes";
export class ThemeRequestError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}
export async function themeRequest<T>(path: string, init?: RequestInit): Promise<T> {
  const res = await fetch(base + path, { mode: "same-origin", redirect: "error", cache: "no-store", ...init });
  if (!res.ok) {
    const detail = await res.json().catch(() => null);
    throw new ThemeRequestError(
      res.status,
      detail?.error || tr("主题操作失败", "Theme request failed") + " (" + res.status + ")",
    );
  }
  return res.json();
}
export function inspectTheme(action: ThemeAction, signal: AbortSignal) {
  if (action.kind !== "import")
    return themeRequest<Preview>(
      "/" + encodeURIComponent(action.id) + "/editor" + (action.template ? "?template=1" : ""),
      { signal },
    );
  if (action.file.size > 10 * 1024 * 1024) throw new Error(tr("ZIP 不能超过 10 MiB", "ZIP exceeds 10 MiB"));
  const body = new FormData();
  body.set("file", action.file);
  return themeRequest<Preview>("/inspect", { signal, method: "POST", body });
}

export async function writeTheme(
  action: ThemeAction,
  v: Preview,
  values: ThemeValues,
  name: string,
  copy: boolean,
) {
  const previous = getActivePlugins();
  let saved: Saved;
  if (action.kind === "import") {
    const body = new FormData();
    body.set("file", action.file);
    body.set("mode", copy ? "copy" : "create");
    body.set("name", name.trim());
    saved = await themeRequest<Saved>("/import", { method: "POST", body, headers: { "If-Match": v.revision } });
  } else {
    const replace = action.kind === "edit" && !copy && v.editable;
    saved = await themeRequest<Saved>(replace ? "/" + encodeURIComponent(action.id) : "", {
      method: replace ? "PUT" : "POST",
      headers: { "Content-Type": "application/json", ...(replace ? { "If-Match": v.revision } : {}) },
      body: JSON.stringify({
        source: action.id,
        template: !!action.template,
        name: name.trim(),
        revision: v.revision,
        values,
      }),
    });
  }
  // The SSE snapshot may already be newer than this response.
  if (getActivePlugins() === previous) syncActivePlugins(saved.plugins);
  else {
    const current = getActivePlugins();
    try {
      const { plugins } = await api.listPlugins();
      if (getActivePlugins() === current) syncActivePlugins(plugins ?? []);
    } catch {
      /* The write succeeded. The next SSE snapshot will refresh this list. */
    }
  }
  return saved;
}

export async function downloadTheme(id: string) {
  const res = await fetch(base + "/" + encodeURIComponent(id) + "/export", {
    mode: "same-origin",
    redirect: "error",
    cache: "no-store",
  });
  if (!res.ok || !res.headers.get("content-type")?.startsWith("application/zip"))
    throw new Error(tr("无法导出，请检查主题文件", "Cannot export these theme files"));
  return downloadBlobFile(await res.blob(), id + ".zip");
}
