import { getActivePlugins, syncActivePlugins } from "./activePlugins.ts";
import { api, type PluginInfo } from "./api.ts";
import { req } from "./api/client.ts";
import { selectAppearance, setAppearanceTryOnSuspended } from "./appearance.ts";
import { tr } from "./i18n.ts";
import { relayClient } from "./relayClient.ts";
import { prepareThemeSheet } from "./themeSheet.ts";
import { toast } from "./toast.ts";

export interface ThemePaletteSwatch {
  paper?: string;
  shell?: string;
  ink?: string;
  blue?: string;
}

export interface ThemeSwatches {
  light: ThemePaletteSwatch;
  dark: ThemePaletteSwatch;
}

export interface ThemeExistingInfo {
  id: string;
  name: string;
  version: string;
  sourceType?: string;
  revision?: string;
}

export interface ThemeSourcePreview {
  manifest: {
    id: string;
    name: string;
    author?: string;
    description?: string;
    version: string;
    theme: { wallpaper?: boolean };
  };
  css: string;
  effectiveCss?: string;
  assets: Record<string, string>;
  swatches?: ThemeSwatches;
  revision: string;
  conflict: boolean;
  conflictKind?: "same_id" | "name" | "reserved" | "";
  existing?: ThemeExistingInfo;
}

export type ThemeSourceOrigin = "work" | "attachment";

export type TryOnActionPlan =
  | { kind: "remote_readonly" }
  | { kind: "create" }
  | { kind: "work_update" }
  | { kind: "external_same_id" }
  | { kind: "rename_copy" };

export function resolveTryOnPlan(
  preview: Pick<ThemeSourcePreview, "conflict" | "conflictKind">,
  origin: ThemeSourceOrigin,
  isRemote: boolean,
): TryOnActionPlan {
  if (isRemote) return { kind: "remote_readonly" };
  const conflictKind = preview.conflictKind || (preview.conflict ? "name" : "");
  if (conflictKind === "") return { kind: "create" };
  if (conflictKind === "same_id") {
    return origin === "work" ? { kind: "work_update" } : { kind: "external_same_id" };
  }
  return { kind: "rename_copy" };
}

interface SavedThemeResponse {
  id: string;
  name: string;
  etag: string;
  plugins: PluginInfo[];
  revision: number;
}

const THEME_ZIP_RE = /\.clowder-theme\.zip$/i;
const TRY_ON_SECONDS = 25;
const MAX_INSPECT_CACHE = 48;

const ASSET_MIME: Record<string, string> = {
  woff2: "font/woff2",
  png: "image/png",
  webp: "image/webp",
  svg: "image/svg+xml",
};

export function isThemePackageFileName(fileName?: string): boolean {
  return THEME_ZIP_RE.test((fileName ?? "").trim());
}

const inspectCache = new Map<string, Promise<ThemeSourcePreview>>();

export function invalidateThemeSourceCache(): void {
  inspectCache.clear();
}

export function inspectThemeSource(
  sourceUrl: string,
  opts?: { fresh?: boolean },
): Promise<ThemeSourcePreview> {
  const key = sourceUrl.trim();
  if (!opts?.fresh) {
    const cached = inspectCache.get(key);
    if (cached) return cached;
  }
  // Never bind a single consumer's AbortSignal to the shared cached request,
  // otherwise one component re-rendering/unmounting would abort and poison other consumers.
  const promise = req<ThemeSourcePreview>("/api/v1/themes/inspect-source", {
    method: "POST",
    body: JSON.stringify({ sourceUrl: key }),
  }).catch((err) => {
    // Only keep explicit validation rejections (422) cached so invalid files don't re-probe on scroll;
    // transient transport/5xx errors evict cleanly so later retries can succeed.
    const status = (err as { status?: number } | null)?.status;
    if (status !== 422 && inspectCache.get(key) === promise) {
      inspectCache.delete(key);
    }
    throw err;
  });
  if (inspectCache.size >= MAX_INSPECT_CACHE) {
    const oldest = inspectCache.keys().next().value;
    if (oldest !== undefined) inspectCache.delete(oldest);
  }
  inspectCache.set(key, promise);
  return promise;
}

export async function importThemeSource(
  sourceUrl: string,
  revision: string,
  mode: "create" | "update" | "copy",
  opts?: { name?: string; targetRevision?: string },
): Promise<SavedThemeResponse> {
  const previous = getActivePlugins();
  const res = await fetch("/api/v1/themes/import-source", {
    method: "POST",
    mode: "same-origin",
    redirect: "error",
    cache: "no-store",
    headers: {
      "Content-Type": "application/json",
      "If-Match": revision,
    },
    body: JSON.stringify({
      sourceUrl,
      mode,
      ...(opts?.name?.trim() ? { name: opts.name.trim() } : {}),
      ...(opts?.targetRevision?.trim() ? { targetRevision: opts.targetRevision.trim() } : {}),
    }),
  });
  if (!res.ok) {
    const detail = (await res.json().catch(() => null)) as { error?: string } | null;
    throw new Error(detail?.error || tr("安装主题失败", "Failed to install theme") + ` (${res.status})`);
  }
  const saved = (await res.json()) as SavedThemeResponse;
  invalidateThemeSourceCache();
  if (getActivePlugins() === previous) {
    syncActivePlugins(saved.plugins);
  } else {
    const current = getActivePlugins();
    try {
      const { plugins } = await api.listPlugins();
      if (getActivePlugins() === current) syncActivePlugins(plugins ?? []);
    } catch {
      /* Next SSE snapshot will refresh. */
    }
  }
  return saved;
}

interface ActiveTryOnSession {
  sourceUrl: string;
  themeId: string;
  cleanup: (restoreAppearance: boolean) => void;
}

let activeTryOn: ActiveTryOnSession | null = null;
const tryOnListeners = new Set<() => void>();

function notifyTryOnListeners() {
  for (const cb of [...tryOnListeners]) cb();
}

export function getActiveTryOnSourceUrl(): string | null {
  return activeTryOn?.sourceUrl ?? null;
}

export function subscribeThemeTryOn(cb: () => void): () => void {
  tryOnListeners.add(cb);
  return () => {
    tryOnListeners.delete(cb);
  };
}

export function cancelThemeTryOn(): void {
  activeTryOn?.cleanup(true);
}

function decodeThemeAssetBlob(assets: Record<string, string>, name: string): Blob {
  const b64 = assets[name];
  if (!b64) throw new Error(tr("主题资源缺失", "Missing theme asset"));
  const data = Uint8Array.from(atob(b64), (c) => c.charCodeAt(0));
  const ext = name.split(".").pop()?.toLowerCase() ?? "";
  return new Blob([data], { type: ASSET_MIME[ext] ?? "application/octet-stream" });
}

function buildShadowBarCSS(): string {
  // Encapsulated inside Closed Shadow DOM with hardcoded high-contrast colors
  // so no theme CSS can hide, obscure, recolor, or reposition the rollback bar.
  return `
    :host {
      all: initial !important;
      position: fixed !important;
      inset: auto 0 20px 0 !important;
      display: flex !important;
      justify-content: center !important;
      pointer-events: none !important;
      z-index: 2147483647 !important;
      margin: 0 !important;
      padding: 0 16px !important;
      border: 0 !important;
      background: transparent !important;
      overflow: visible !important;
      width: auto !important;
      height: auto !important;
    }
    .bar {
      pointer-events: auto;
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 10px;
      max-width: min(760px, calc(100vw - 32px));
      padding: 10px 14px;
      border-radius: 12px;
      background: #171716;
      color: #f4f3ef;
      border: 1px solid rgba(255, 255, 255, 0.16);
      box-shadow: 0 14px 36px rgba(0, 0, 0, 0.36);
      font-family: -apple-system, BlinkMacSystemFont, "PingFang SC", "Noto Sans SC", system-ui, sans-serif;
      font-size: 13px;
      line-height: 1.4;
    }
    .meta {
      display: flex;
      align-items: center;
      gap: 8px;
      min-width: 0;
    }
    .title {
      font-weight: 600;
      color: #ffffff;
      max-width: 200px;
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
    }
    .timer {
      font-variant-numeric: tabular-nums;
      font-size: 12px;
      color: #c7c4bc;
      white-space: nowrap;
    }
    .warn {
      font-size: 12px;
      color: #f6c478;
      white-space: nowrap;
    }
    .err {
      width: 100%;
      font-size: 12px;
      color: #ff9c9c;
    }
    .controls {
      display: flex;
      flex-wrap: wrap;
      align-items: center;
      gap: 8px;
      margin-left: auto;
    }
    .input {
      height: 28px;
      padding: 0 8px;
      border-radius: 6px;
      border: 1px solid rgba(255, 255, 255, 0.24);
      background: #242422;
      color: #ffffff;
      font-size: 12px;
      width: 148px;
      outline: none;
    }
    .input:focus {
      border-color: #60a5fa;
    }
    button {
      height: 28px;
      padding: 0 10px;
      border-radius: 6px;
      border: 1px solid rgba(255, 255, 255, 0.18);
      background: #2a2a28;
      color: #f4f3ef;
      font-size: 12px;
      font-weight: 500;
      cursor: pointer;
      white-space: nowrap;
    }
    button:hover:not(:disabled) {
      background: #383835;
    }
    button:disabled {
      opacity: 0.55;
      cursor: not-allowed;
    }
    button.primary {
      background: #2383e2;
      border-color: #2383e2;
      color: #ffffff;
    }
    button.primary:hover:not(:disabled) {
      background: #1a6ec4;
    }
    button.danger {
      border-color: rgba(248, 113, 113, 0.45);
      color: #fca5a5;
    }
  `;
}

function mountTryOnBar(opts: {
  preview: ThemeSourcePreview;
  plan: TryOnActionPlan;
  initialMode: "light" | "dark";
  onToggleMode: () => "light" | "dark";
  onInstall: (mode: "create" | "update" | "copy", copyName?: string) => Promise<void>;
  onCancel: () => void;
}) {
  const { preview, plan } = opts;
  const isRemote = plan.kind === "remote_readonly";
  const isExternalSameID = plan.kind === "external_same_id";
  const isWorkSameID = plan.kind === "work_update";
  const needsCopyName = plan.kind === "rename_copy" || isExternalSameID;

  const host = document.createElement("div");
  host.setAttribute("popover", "manual");
  host.setAttribute("role", "dialog");
  host.setAttribute("aria-label", tr("主题试穿确认条", "Theme try-on confirmation bar"));
  const shadow = host.attachShadow({ mode: "closed" });

  const styleEl = document.createElement("style");
  styleEl.textContent = buildShadowBarCSS();
  shadow.appendChild(styleEl);

  const bar = document.createElement("div");
  bar.className = "bar";
  shadow.appendChild(bar);

  const meta = document.createElement("div");
  meta.className = "meta";
  const titleEl = document.createElement("span");
  titleEl.className = "title";
  titleEl.textContent = tr(`试穿「${preview.manifest.name}」`, `Trying “${preview.manifest.name}”`);
  const timerEl = document.createElement("span");
  timerEl.className = "timer";
  meta.append(titleEl, timerEl);

  if (isExternalSameID && preview.existing) {
    const warnEl = document.createElement("span");
    warnEl.className = "warn";
    warnEl.textContent = tr(
      `与本机「${preview.existing.name}」同 ID`,
      `Same ID as local “${preview.existing.name}”`,
    );
    meta.appendChild(warnEl);
  } else if (isRemote) {
    const warnEl = document.createElement("span");
    warnEl.className = "warn";
    warnEl.textContent = tr("远程仅内存试穿，请在本机应用", "Remote try-on only; install on local host");
    meta.appendChild(warnEl);
  }
  bar.appendChild(meta);

  const controls = document.createElement("div");
  controls.className = "controls";
  bar.appendChild(controls);

  const errEl = document.createElement("div");
  errEl.className = "err";
  errEl.hidden = true;
  bar.appendChild(errEl);

  const modeBtn = document.createElement("button");
  modeBtn.type = "button";
  const setModeLabel = (m: "light" | "dark") => {
    modeBtn.textContent = m === "dark" ? tr("切浅色", "Light") : tr("切深色", "Dark");
  };
  setModeLabel(opts.initialMode);
  modeBtn.addEventListener("click", () => setModeLabel(opts.onToggleMode()));
  controls.appendChild(modeBtn);

  let nameInput: HTMLInputElement | null = null;
  if (!isRemote && needsCopyName) {
    nameInput = document.createElement("input");
    nameInput.type = "text";
    nameInput.className = "input";
    nameInput.maxLength = 64;
    nameInput.value = isExternalSameID
      ? `${preview.manifest.name} (${tr("好友", "Friend")})`.slice(0, 64)
      : `${preview.manifest.name} (${tr("副本", "Copy")})`.slice(0, 64);
    nameInput.placeholder = tr("输入新主题名", "New theme name");
    controls.appendChild(nameInput);
  }

  const setBusy = (next: boolean) => {
    for (const btn of controls.querySelectorAll("button")) {
      btn.disabled = next;
    }
    if (nameInput) nameInput.disabled = next;
  };

  const triggerInstall = (installMode: "create" | "update" | "copy", copyName?: string) => {
    errEl.hidden = true;
    setBusy(true);
    void opts.onInstall(installMode, copyName).catch((err) => {
      errEl.textContent = err instanceof Error ? err.message : tr("应用主题失败", "Failed to apply theme");
      errEl.hidden = false;
      setBusy(false);
    });
  };

  if (!isRemote) {
    if (plan.kind === "create") {
      const applyBtn = document.createElement("button");
      applyBtn.type = "button";
      applyBtn.className = "primary";
      applyBtn.textContent = tr("确认应用", "Apply theme");
      applyBtn.addEventListener("click", () => triggerInstall("create"));
      controls.appendChild(applyBtn);
    } else if (isWorkSameID) {
      const updateBtn = document.createElement("button");
      updateBtn.type = "button";
      updateBtn.className = "primary";
      updateBtn.textContent = tr("更新并应用", "Update & apply");
      updateBtn.addEventListener("click", () => triggerInstall("update"));
      const copyBtn = document.createElement("button");
      copyBtn.type = "button";
      copyBtn.textContent = tr("另存副本", "Save as copy");
      copyBtn.addEventListener("click", () =>
        triggerInstall("copy", `${preview.manifest.name} (${tr("副本", "Copy")})`.slice(0, 64)),
      );
      controls.append(updateBtn, copyBtn);
    } else if (isExternalSameID) {
      const copyBtn = document.createElement("button");
      copyBtn.type = "button";
      copyBtn.className = "primary";
      copyBtn.textContent = tr("另存副本并应用", "Save copy & apply");
      copyBtn.addEventListener("click", () => triggerInstall("copy", nameInput?.value));
      const overwriteBtn = document.createElement("button");
      overwriteBtn.type = "button";
      overwriteBtn.className = "danger";
      overwriteBtn.textContent = tr("覆盖原主题", "Overwrite local");
      overwriteBtn.addEventListener("click", () => triggerInstall("update"));
      controls.append(copyBtn, overwriteBtn);
    } else {
      const copyBtn = document.createElement("button");
      copyBtn.type = "button";
      copyBtn.className = "primary";
      copyBtn.textContent = tr("改名并应用", "Rename & apply");
      copyBtn.addEventListener("click", () => triggerInstall("copy", nameInput?.value));
      controls.appendChild(copyBtn);
    }
  }

  const cancelBtn = document.createElement("button");
  cancelBtn.type = "button";
  cancelBtn.textContent = isRemote ? tr("结束试穿", "Done") : tr("取消还原 (Esc)", "Restore (Esc)");
  cancelBtn.addEventListener("click", opts.onCancel);
  controls.appendChild(cancelBtn);

  document.body.appendChild(host);
  try {
    (host as HTMLElement & { showPopover?: () => void }).showPopover?.();
  } catch {
    /* Fallback fixed positioning with max z-index still holds inside Closed Shadow DOM. */
  }

  return {
    setRemaining(seconds: number) {
      timerEl.textContent = tr(`${seconds}s 后自动还原`, `Auto-restore in ${seconds}s`);
    },
    destroy() {
      try {
        (host as HTMLElement & { hidePopover?: () => void }).hidePopover?.();
      } catch {
        /* ignore */
      }
      host.remove();
    },
  };
}

export async function startThemeTryOn(opts: {
  sourceUrl: string;
  preview?: ThemeSourcePreview;
  origin: ThemeSourceOrigin;
  onApplied?: (savedId: string, name: string) => void;
}): Promise<void> {
  const preview = opts.preview ?? (await inspectThemeSource(opts.sourceUrl, { fresh: true }));
  const freshPreview = opts.preview
    ? await inspectThemeSource(opts.sourceUrl, { fresh: true }).catch(() => opts.preview!)
    : preview;

  activeTryOn?.cleanup(true);

  const cssText = freshPreview.effectiveCss || freshPreview.css;
  const prepared = await prepareThemeSheet(cssText, freshPreview.manifest.id, (name) =>
    decodeThemeAssetBlob(freshPreview.assets ?? {}, name),
  );

  const prevThemeMode = document.documentElement.dataset.theme;
  let mode: "light" | "dark" = prevThemeMode === "dark" ? "dark" : "light";

  setAppearanceTryOnSuspended(true);
  document.adoptedStyleSheets = [...document.adoptedStyleSheets, prepared.sheet];
  document.documentElement.dataset.airTheme = freshPreview.manifest.id;

  let closed = false;
  let busy = false;
  let remaining = TRY_ON_SECONDS;
  let intervalId = 0;

  const cleanup = (restoreAppearance: boolean) => {
    if (closed) return;
    closed = true;
    window.clearInterval(intervalId);
    window.removeEventListener("keydown", onKeyDown, true);
    document.adoptedStyleSheets = document.adoptedStyleSheets.filter((s) => s !== prepared.sheet);
    prepared.dispose();
    if (restoreAppearance) {
      if (prevThemeMode !== undefined) {
        document.documentElement.dataset.theme = prevThemeMode;
      } else {
        delete document.documentElement.dataset.theme;
      }
    }
    // Single source of truth: reconciles against current activePlugins & saved preference.
    setAppearanceTryOnSuspended(false);
    barHandle.destroy();
    if (activeTryOn?.sourceUrl === opts.sourceUrl) {
      activeTryOn = null;
    }
    notifyTryOnListeners();
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      cleanup(true);
    }
  };
  window.addEventListener("keydown", onKeyDown, true);

  const plan = resolveTryOnPlan(freshPreview, opts.origin, relayClient.isRemoteMode());
  const barHandle = mountTryOnBar({
    preview: freshPreview,
    plan,
    initialMode: mode,
    onToggleMode: () => {
      mode = mode === "dark" ? "light" : "dark";
      document.documentElement.dataset.theme = mode;
      return mode;
    },
    onInstall: async (installMode, copyName) => {
      if (busy || closed) return;
      busy = true;
      try {
        const saved = await importThemeSource(opts.sourceUrl, freshPreview.revision, installMode, {
          name: copyName,
          targetRevision: installMode === "update" ? freshPreview.existing?.revision : undefined,
        });
        cleanup(false);
        if (prevThemeMode !== undefined) {
          document.documentElement.dataset.theme = prevThemeMode;
        }
        await selectAppearance(saved.id);
        toast.success(tr(`已应用主题「${saved.name}」`, `Applied theme “${saved.name}”`));
        opts.onApplied?.(saved.id, saved.name);
      } catch (err) {
        busy = false;
        throw err;
      }
    },
    onCancel: () => cleanup(true),
  });

  barHandle.setRemaining(remaining);
  intervalId = window.setInterval(() => {
    if (busy) return;
    remaining -= 1;
    if (remaining <= 0) {
      cleanup(true);
      toast.info(tr("试穿已超时，已自动还原原外观", "Try-on timed out; previous appearance restored"));
      return;
    }
    barHandle.setRemaining(remaining);
  }, 1000);

  activeTryOn = { sourceUrl: opts.sourceUrl, themeId: freshPreview.manifest.id, cleanup };
  notifyTryOnListeners();
}
