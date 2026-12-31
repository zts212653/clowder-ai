export interface DesktopDroppedPathItem {
  path: string;
  name: string;
  isDir: boolean;
  size?: number;
  readToken?: string;
  /** Agents cannot open this path (macOS screenshot thumbnail); upload the bytes instead. */
  transient?: boolean;
}

export interface DesktopFilesDroppedEvent {
  items: DesktopDroppedPathItem[];
  targetId?: string;
  target?: string;
}

interface PendingWindowsDrop {
  target: string;
  targetId?: string;
  fallback: () => void;
  timer: ReturnType<typeof setTimeout>;
}

interface WailsDropWindow {
  _wails?: {
    handleDragEnter?: () => void;
    handleDragOver?: (x: number, y: number) => void;
    handleDragLeave?: () => void;
    handlePlatformFileDrop?: (filenames: unknown, x: number, y: number) => void;
    setResizable?: (resizable: boolean) => void;
  };
  chrome?: {
    webview?: { postMessageWithAdditionalObjects?: (message: string, objects: unknown[]) => void };
  };
}

const DROP_TARGET_ATTR = "data-file-drop-target";
const DROP_TARGET_ACTIVE_CLASS = "file-drop-target-active";
const WINDOWS_DROP_FALLBACK_MS = 500;

let pendingWindowsDrop: PendingWindowsDrop | null = null;
let activeDropTarget: Element | null = null;
let nativeDragActive = false;

function takePendingWindowsDrop(): PendingWindowsDrop | null {
  const prev = pendingWindowsDrop;
  if (!prev) return null;
  clearTimeout(prev.timer);
  pendingWindowsDrop = null;
  return prev;
}

function clearActiveDropTarget(): void {
  nativeDragActive = false;
  activeDropTarget?.classList.remove(DROP_TARGET_ACTIVE_CLASS);
  activeDropTarget = null;
}

function findDropTargetAtPoint(x: number, y: number): Element | null {
  if (typeof document === "undefined" || typeof document.elementFromPoint !== "function") return null;
  return document.elementFromPoint(x, y)?.closest(`[${DROP_TARGET_ATTR}]`) ?? null;
}

export function normalizeFilesDroppedEvent(
  parsed: Partial<DesktopFilesDroppedEvent> | null | undefined,
): DesktopFilesDroppedEvent | null {
  if (!parsed || !Array.isArray(parsed.items)) return null;
  const items: DesktopDroppedPathItem[] = parsed.items
    .filter((item): item is DesktopDroppedPathItem =>
      Boolean(item && typeof item === "object" && typeof item.path === "string" && item.path.trim() !== ""),
    )
    .map((item) => ({
      path: item.path,
      name: typeof item.name === "string" ? item.name : "",
      isDir: Boolean(item.isDir),
      size: typeof item.size === "number" ? item.size : undefined,
      readToken: typeof item.readToken === "string" && item.readToken ? item.readToken : undefined,
      transient: item.transient === true ? true : undefined,
    }));
  if (items.length === 0) return null;
  return {
    items,
    targetId: typeof parsed.targetId === "string" ? parsed.targetId : undefined,
    target: typeof parsed.target === "string" ? parsed.target : undefined,
  };
}

export function canUseWindowsWebViewFileDrop(): boolean {
  if (typeof window === "undefined") return false;
  return typeof (window as unknown as WailsDropWindow).chrome?.webview?.postMessageWithAdditionalObjects === "function";
}

export function dispatchWindowsWebViewFileDrop(opts: {
  rawFiles: readonly File[];
  clientX: number;
  clientY: number;
  target: string;
  targetId?: string;
  fallback: () => void;
}): boolean {
  const webview = typeof window !== "undefined" ? (window as unknown as WailsDropWindow).chrome?.webview : undefined;
  if (opts.rawFiles.length === 0 || typeof webview?.postMessageWithAdditionalObjects !== "function") return false;

  takePendingWindowsDrop();
  const pending: PendingWindowsDrop = {
    target: opts.target,
    targetId: opts.targetId?.trim() || undefined,
    fallback: opts.fallback,
    timer: setTimeout(() => {
      if (pendingWindowsDrop !== pending) return;
      pendingWindowsDrop = null;
      pending.fallback();
    }, WINDOWS_DROP_FALLBACK_MS),
  };
  pendingWindowsDrop = pending;
  try {
    webview.postMessageWithAdditionalObjects(
      `file:drop:${Math.round(opts.clientX)}:${Math.round(opts.clientY)}`,
      Array.from(opts.rawFiles),
    );
    return true;
  } catch {
    if (pendingWindowsDrop === pending) takePendingWindowsDrop();
    return false;
  }
}

export function installWailsFileDropBridge(opts: {
  resolveDroppedFiles: (paths: string[], target: string, targetId: string) => Promise<DesktopFilesDroppedEvent | null>;
  onFilesDropped: (ev: DesktopFilesDroppedEvent) => void;
  postNativeMessage: (message: string) => boolean;
}): () => void {
  if (typeof window === "undefined") return () => {};
  const w = window as unknown as WailsDropWindow;
  const wails = (w._wails = w._wails || {});

  const handleDragEnter = () => { nativeDragActive = true; };
  const handleDragLeave = () => { clearActiveDropTarget(); };
  const handleDragOver = (x: number, y: number) => {
    if (!nativeDragActive) return;
    const hit = findDropTargetAtPoint(x, y);
    if (activeDropTarget && activeDropTarget !== hit) activeDropTarget.classList.remove(DROP_TARGET_ACTIVE_CLASS);
    hit?.classList.add(DROP_TARGET_ACTIVE_CLASS);
    activeDropTarget = hit;
  };

  const handlePlatformFileDrop = (filenames: unknown, x: number, y: number) => {
    clearActiveDropTarget();
    const pending = takePendingWindowsDrop();
    const paths = Array.isArray(filenames)
      ? filenames.filter((p): p is string => typeof p === "string" && p.trim() !== "")
      : [];
    if (paths.length === 0) {
      pending?.fallback();
      return;
    }
    const hit = findDropTargetAtPoint(x, y);
    const target = hit?.getAttribute(DROP_TARGET_ATTR)?.trim() || pending?.target || "";
    const targetId = hit?.id?.trim() || pending?.targetId || "";
    if (!hit && !pending?.target) return;

    const deliverFallback = () => {
      if (pending) {
        pending.fallback();
        return;
      }
      opts.onFilesDropped({
        items: paths.map((p) => ({
          path: p,
          name: p.replace(/[\\/]+$/, "").split(/[\\/]/).pop() || p,
          isDir: false,
        })),
        target: target || undefined,
        targetId: targetId || undefined,
      });
    };

    void opts
      .resolveDroppedFiles(paths, target, targetId)
      .then((resolved) => {
        const ev = normalizeFilesDroppedEvent(resolved);
        if (ev) {
          opts.onFilesDropped({
            ...ev,
            target: ev.target || target || undefined,
            targetId: ev.targetId || targetId || undefined,
          });
        } else {
          deliverFallback();
        }
      })
      .catch(deliverFallback);
  };

  Object.assign(wails, { handleDragEnter, handleDragOver, handleDragLeave, handlePlatformFileDrop });
  // Wails Windows calls window._wails.setResizable(...) unconditionally upon wails:runtime:ready;
  // external backend URLs do not load @wailsio/runtime, so provide a no-op fallback if absent.
  const hadSetResizable = typeof wails.setResizable === "function";
  const noopSetResizable = () => {};
  if (!hadSetResizable) {
    wails.setResizable = noopSetResizable;
  }

  // Prevent WebView2 from navigating away to file:/// when files are dropped outside a drop target.
  const preventUnhandledFileNav = (e: Event) => {
    const de = e as DragEvent;
    if (de.defaultPrevented || !de.dataTransfer?.types || !Array.from(de.dataTransfer.types).includes("Files")) return;
    de.preventDefault();
    if (de.type === "dragover") de.dataTransfer.dropEffect = "none";
  };
  const hasEvents = typeof window.addEventListener === "function";
  if (hasEvents) {
    window.addEventListener("dragover", preventUnhandledFileNav, false);
    window.addEventListener("drop", preventUnhandledFileNav, false);
  }
  // Tell Wails that window._wails.handlePlatformFileDrop is registered so Go flushes native drops.
  opts.postNativeMessage("wails:runtime:ready");

  return () => {
    takePendingWindowsDrop();
    clearActiveDropTarget();
    if (hasEvents) {
      window.removeEventListener("dragover", preventUnhandledFileNav, false);
      window.removeEventListener("drop", preventUnhandledFileNav, false);
    }
    if (wails.handleDragEnter === handleDragEnter) delete wails.handleDragEnter;
    if (wails.handleDragOver === handleDragOver) delete wails.handleDragOver;
    if (wails.handleDragLeave === handleDragLeave) delete wails.handleDragLeave;
    if (wails.handlePlatformFileDrop === handlePlatformFileDrop) delete wails.handlePlatformFileDrop;
    if (!hadSetResizable && wails.setResizable === noopSetResizable) delete wails.setResizable;
  };
}
