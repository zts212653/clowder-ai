import { X } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  findContentProvider,
  getActivePlugins,
  resolveContentProviderSaveCopy,
  slotOf,
  subscribeActivePlugins,
  syncActivePlugins,
  type ActivePluginSlot,
} from "../lib/activePlugins";
import { api, subscribeGlobalEvents } from "../lib/api";
import { tr, useI18n } from "../lib/i18n";
import { handlePluginOpenUrl, handlePluginTopicDraft, watchPageClicks, type PageClick } from "../lib/pluginClickActions";
import { handlePluginCopyText } from "../lib/pluginCopyText";
import { handlePluginState } from "../lib/pluginState";
import { relayClient } from "../lib/relayClient";
import { useUIStyle } from "../lib/uiStyle";
import "./PluginViewFrame.css";
export type { ActivePluginSlot } from "../lib/activePlugins";
interface ContentSource { url: string; name: string; size?: number }
const MAX_BYTES = 32 * 1024 * 1024;
let booted = false;
async function refreshPlugins() {
  if (relayClient.isRemoteMode()) return;
  const previous = getActivePlugins();
  try {
    const { plugins } = await api.listPlugins();
    // A settings change or SSE update may have overtaken the initial request.
    if (previous === getActivePlugins()) syncActivePlugins(plugins ?? []);
  } catch { /* keep last known */ }
}
function subscribePlugins(cb: () => void) {
  const unsubscribe = subscribeActivePlugins(cb);
  if (!booted) {
    booted = true;
    subscribeGlobalEvents({
      // The plugin registry may have changed while the event stream was offline.
      onReady: () => { void refreshPlugins(); },
      onPluginsUpdated: ({ plugins }) => syncActivePlugins(plugins ?? []),
    });
    void refreshPlugins();
  }
  return unsubscribe;
}
const useActivePlugins = () => useSyncExternalStore(subscribePlugins, getActivePlugins, getActivePlugins);
export function usePluginSlots(slot: "composer_toolbar" | "sidebar_nav"): ActivePluginSlot[] {
  const plugins = useActivePlugins();
  if (relayClient.isRemoteMode()) return [];
  return plugins.flatMap((p) => (p.uiSlots ?? []).filter((s) => s?.slot === slot && s.entry?.trim()).map((s) => slotOf(p, s.entry, s.title)));
}
export function useContentProvider(fileName?: string): ActivePluginSlot | null {
  return findContentProvider(useActivePlugins(), fileName);
}
async function digestHex(bytes: ArrayBuffer): Promise<string> {
  if (!crypto?.subtle) throw new Error(tr("当前环境不支持文件校验", "File checksum is unavailable in this environment"));
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, "0")).join("");
}
// Only host-selected topic-file / work-snapshot endpoints are readable; plugin messages never supply URLs.
async function fetchSource(src: ContentSource): Promise<{ bytes: ArrayBuffer; sha256: string }> {
  if (!src.url.startsWith("/api/v1/") || /[\\\s]/.test(src.url)) throw new Error(tr("文件地址无效", "Invalid file URL"));
  const u = new URL(src.url, location.origin);
  const ok = u.origin === location.origin && !u.username && !u.password &&
    ((/^\/api\/v1\/topics\/[^/]+\/file$/.test(u.pathname) && Boolean(u.searchParams.get("path")) && (u.searchParams.get("download") === "1" || u.searchParams.get("raw") === "1")) ||
      (/^\/api\/v1\/works\/[^/]+\/versions\/\d+\/raw$/.test(u.pathname) && (!u.search || u.searchParams.get("download") === "1")));
  if (!ok) throw new Error(tr("文件地址无效", "Invalid file URL"));
  if (typeof src.size === "number" && src.size > MAX_BYTES) throw new Error(tr("文件超过 32 MiB", "File exceeds 32 MiB"));
  let bytes: ArrayBuffer;
  if (relayClient.isRemoteMode()) {
    const res = await relayClient.request(u.pathname + u.search, { method: "GET" });
    if (!res.ok) throw new Error(tr(`无法读取文件 (${res.status})`, `Unable to read file (${res.status})`));
    bytes = res.bytes.slice().buffer;
  } else {
    const res = await fetch(u.pathname + u.search, { cache: "no-store", credentials: "same-origin", redirect: "error" });
    if (!res.ok) throw new Error(tr(`无法读取文件 (${res.status})`, `Unable to read file (${res.status})`));
    if (Number(res.headers.get("content-length") || 0) > MAX_BYTES) throw new Error(tr("文件超过 32 MiB", "File exceeds 32 MiB"));
    bytes = await res.arrayBuffer();
  }
  if (bytes.byteLength > MAX_BYTES) throw new Error(tr("文件超过 32 MiB", "File exceeds 32 MiB"));
  return { bytes, sha256: await digestHex(bytes) };
}
interface PluginViewFrameProps { mode: "composer_toolbar" | "sidebar_nav" | "content_provider"; pluginId: string; entry: string; title: string; className?: string; source?: ContentSource | null; onInsertText?: (text: string) => void; onClose?: () => void; onOpenWork?: (workId: string, version?: number) => void; onStartTopicDraft?: (text: string) => void }
interface PluginFrameLatestProps {
  mode: PluginViewFrameProps["mode"];
  entry: string;
  source: ContentSource | null;
  onInsertText?: (text: string) => void;
  onClose?: () => void;
  onOpenWork?: (workId: string, version?: number) => void;
  onStartTopicDraft?: (text: string) => void;
  title?: string;
  pageKey?: string;
}

async function handlePluginOpenWorkIntent(
  data: Record<string, unknown>,
  pluginId: string,
  props: PluginFrameLatestProps,
  alive: () => boolean,
  reply: (ok: boolean, result: unknown) => void,
  onOpenWorkLatest: () => ((workId: string, version?: number) => void) | undefined,
) {
  const s = props.source;
  const saveCap = props.mode === "content_provider" && s?.url
    ? resolveContentProviderSaveCopy(getActivePlugins(), pluginId, props.entry, s.name)
    : { allowed: false, ext: "", mimeType: "application/octet-stream" };
  if (!s?.url || !saveCap.allowed) {
    return reply(false, tr("当前文档不支持另存修订副本", "Saving a revised copy is not supported for the current document"));
  }
  const { sha256, bytes } = data;
  if (typeof sha256 !== "string" || !/^[a-f0-9]{64}$/.test(sha256) || !(bytes instanceof ArrayBuffer) || bytes.byteLength === 0 || bytes.byteLength > MAX_BYTES) {
    return reply(false, tr("修订文件无效或超过 32 MiB", "Revised file is invalid or exceeds 32 MiB"));
  }
  if (!alive()) return;
  const current = await fetchSource(s);
  if (!alive()) return;
  if (current.sha256 !== sha256) return reply(false, tr("原件已变化，请重新打开文档", "Original file changed — please reopen the document"));
  if (!window.confirm(tr(`将「${s.name}」的修订副本存入作品库？原文件不会被修改。`, `Save a revised copy of “${s.name}” to Works? The original file will not be modified.`))) {
    return reply(false, tr("已取消", "Cancelled"));
  }
  if (!alive()) return;
  const stem = s.name.replace(/\.[^.]+$/, "") || "document";
  const form = new FormData();
  form.append("file", new Blob([bytes], { type: saveCap.mimeType }), tr(`${stem}-修订${saveCap.ext}`, `${stem}-revised${saveCap.ext}`));
  form.append("slug", `doc-${sha256.slice(0, 12)}-${stem}`);
  form.append("title", tr(`${stem}（修订）`, `${stem} (Revised)`));
  form.append("note", tr("插件导出修订副本", "Revised copy exported by plugin"));
  const res = relayClient.isRemoteMode()
    ? await relayClient.request("/api/v1/works", { method: "POST", body: form })
    : await fetch("/api/v1/works", { method: "POST", body: form });
  if (!res.ok) throw new Error(tr(`保存作品失败 (${res.status})`, `Failed to save work (${res.status})`));
  const out = (await res.json()) as { work?: { id?: string }; version?: { version?: number } };
  const workId = out.work?.id;
  if (typeof workId !== "string" || !workId) throw new Error(tr("没有收到作品编号", "Missing work ID in response"));
  if (!alive()) return;
  reply(true, { workId });
  window.setTimeout(() => { if (alive()) onOpenWorkLatest()?.(workId, out.version?.version); }, 1000);
}

export async function dispatchPluginFrameIntent(
  data: Record<string, unknown>,
  pluginId: string,
  latest: { current: PluginFrameLatestProps },
  alive: () => boolean,
  reply: (ok: boolean, result: unknown) => void,
  click: () => PageClick = () => "no",
) {
  const { intent } = data;
  const props = latest.current;
  const s = props.source;
  if (intent === "insertComposerText") {
    if (props.mode !== "composer_toolbar") return reply(false, tr("当前挂点不支持该操作", "This action isn't supported in this slot"));
    if (typeof data.text !== "string" || !data.text || data.text.length > 8000) return reply(false, tr("文本无效或过长", "Invalid or overly long text"));
    reply(true, null); props.onInsertText?.(data.text); props.onClose?.(); return;
  }
  if (intent === "readPluginState" || intent === "writePluginState") {
    return handlePluginState(data, props.mode, pluginId, reply);
  }
  if (intent === "copyText") return handlePluginCopyText(data, reply);
  if (intent === "openExternalUrl" || intent === "startTopicDraft") {
    if (props.mode !== "sidebar_nav") return reply(false, tr("当前挂点不支持该操作", "This action isn't supported in this slot"));
    if (!props.pageKey || data.key !== props.pageKey) return reply(false, tr("只有插件自己的页面能这么做", "Only the plugin's own page can do this"));
    const title = props.title || pluginId;
    return intent === "openExternalUrl" ? handlePluginOpenUrl(data, reply, title, click) : handlePluginTopicDraft(data, reply, title, click, props.onStartTopicDraft);
  }
  if (intent === "readScopedContext") {
    if (props.mode === "sidebar_nav") {
      const h = await api.getHealth({ timeoutMs: 3000 }).catch(() => ({} as { version?: string; os?: string }));
      if (!alive()) return;
      return reply(true, { hostVersion: String(h.version ?? "").trim().slice(0, 64), os: String(h.os ?? "").trim().slice(0, 32) });
    }
    if (props.mode === "content_provider") {
      if (!s?.url || !s.name) return reply(false, tr("未选择可读取的文件", "No readable file selected"));
      const file = await fetchSource(s);
      if (!alive()) return;
      return reply(true, { file: { name: s.name, sha256: file.sha256, bytes: file.bytes } });
    }
    return reply(false, tr("当前挂点不支持该操作", "This action isn't supported in this slot"));
  }
  if (intent === "openWork") {
    return handlePluginOpenWorkIntent(data, pluginId, props, alive, reply, () => latest.current.onOpenWork);
  }
  reply(false, tr("不支持的操作", "Unsupported action"));
}

export function PluginViewFrame({ mode, pluginId, entry, title, className, source = null, onInsertText, onClose, onOpenWork, onStartTopicDraft }: PluginViewFrameProps) {
  const { L } = useI18n();
  const { uiStyle } = useUIStyle();
  const [theme, setTheme] = useState<"light" | "dark">(() => (document.documentElement.dataset.theme === "dark" ? "dark" : "light"));
  useEffect(() => {
    const obs = new MutationObserver(() => setTheme(document.documentElement.dataset.theme === "dark" ? "dark" : "light"));
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme"] });
    return () => obs.disconnect();
  }, []);
  const frameRef = useRef<HTMLIFrameElement>(null);
  // The sandbox lets a link in the page load another site into this same frame. Only the page we opened knows the key.
  const [pageKey] = useState(() => Array.from(crypto.getRandomValues(new Uint8Array(16)), (byte) => byte.toString(16).padStart(2, "0")).join(""));
  const latest = useRef<PluginFrameLatestProps>({ mode, entry, source, onInsertText, onClose, onOpenWork, onStartTopicDraft, title, pageKey });
  latest.current = { mode, entry, source, onInsertText, onClose, onOpenWork, onStartTopicDraft, title, pageKey };
  const entryPath = entry.split("/").filter((seg) => seg && seg !== "." && seg !== "..").map(encodeURIComponent).join("/");
  const src = entryPath ? `/api/v1/plugins/${encodeURIComponent(pluginId)}/view/${entryPath}?theme=${theme}&uiStyle=${encodeURIComponent(uiStyle)}${mode === "sidebar_nav" ? `&key=${pageKey}` : ""}` : "";
  useEffect(() => {
    if (!src) return;
    const clicks = watchPageClicks();
    const onMessage = (event: MessageEvent) => {
      const frame = frameRef.current, win = frame?.contentWindow;
      if (!frame || !win || event.source !== win || event.origin !== "null") return;
      const data = event.data;
      if (!data || typeof data !== "object" || Array.isArray(data)) return;
      const { requestId } = data as Record<string, unknown>;
      if (typeof requestId !== "string" || !requestId || requestId.length > 128 || /\s/.test(requestId)) return;
      const alive = () => frameRef.current === frame && frame.isConnected && frame.contentWindow === win;
      const reply = (ok: boolean, result: unknown) => { if (alive()) win.postMessage({ requestId, ok, result }, "*"); };
      void dispatchPluginFrameIntent(data as Record<string, unknown>, pluginId, latest, alive, reply, () => clicks.take(event, frame))
        .catch((err) => reply(false, err instanceof Error ? err.message : tr("操作失败，请稍后重试", "Action failed. Please try again.")));
    };
    window.addEventListener("message", onMessage);
    return () => { clicks.stop(); window.removeEventListener("message", onMessage); };
  }, [src, pluginId]);
  if (!src) return null;
  const contentProvider = mode === "content_provider";
  const frame = (
    <iframe
      ref={frameRef}
      key={`${src}|${source?.url ?? ""}|${source?.name ?? ""}`}
      src={src}
      title={title}
      sandbox="allow-scripts"
      allowFullScreen={contentProvider}
      allow={contentProvider ? "fullscreen *" : undefined}
      className={className ?? (mode === "sidebar_nav" ? "plugin-panel-frame" : undefined)}
    />
  );
  if (mode !== "sidebar_nav") return frame;
  return (
    <section className="plugin-panel"><header className="plugin-panel-head"><span className="plugin-panel-title">{title}</span><button type="button" className="plugin-panel-close" aria-label={L("关闭面板", "Close panel")} title={L("关闭面板", "Close panel")} onClick={onClose}><X size={14} /></button></header>{frame}</section>
  );
}
