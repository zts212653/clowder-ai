import React, {
  Suspense,
  createContext,
  lazy,
  useCallback,
  useContext,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
} from "react";
import { createPortal } from "react-dom";
import type { Locale, Project } from "../lib/api";
import {
  detectFallbackHostOS,
  formatFileActionError,
  getRevealActionLabel,
  matchProjectRelativePath,
  normalizeHostOS,
  parseLocalFileRef,
  type HostOSKind,
} from "../lib/fileRef";
import { tr, useI18n } from "../lib/i18n";
import {
  notifyExternalContextMenuOpened,
  subscribeExternalContextMenuClose,
} from "../lib/contextMenu";
import { toast as globalToast } from "../lib/toast";
import { openExternalLink, openTarget } from "../lib/openRouter";

const ActionContextMenuView = lazy(() =>
  import("./FileContextMenuViews").then((m) => ({ default: m.ActionContextMenuView })),
);
const FileContextMenuView = lazy(() =>
  import("./FileContextMenuViews").then((m) => ({ default: m.FileContextMenuView })),
);
const LinkContextMenuView = lazy(() =>
  import("./FileContextMenuViews").then((m) => ({ default: m.LinkContextMenuView })),
);

export type MenuGroup = (close: () => void) => React.ReactNode;

export interface FileContextTarget {
  extraGroup?: MenuGroup;
  fileRef: string;
  label?: string;
  isDir?: boolean;
  imageSrc?: string;
  downloadUrl?: string;
  quoteRef?: string;
  hideOpenInTab?: boolean;
  onOpenLightbox?: () => void;
}

export interface LinkContextTarget {
  url: string;
  label?: string;
  imageSrc?: string;
  onOpenLightbox?: () => void;
}

type MenuState =
  | { kind: "actions"; x: number; y: number; group: MenuGroup }
  | { kind: "file"; x: number; y: number; target: FileContextTarget }
  | { kind: "link"; x: number; y: number; target: LinkContextTarget };

export interface FileActionsContextValue {
  topicId: string;
  hostOS: HostOSKind;
  revealLabel: string;
  openActionMenu: (e: React.MouseEvent, group: MenuGroup) => void;
  openContextMenu: (e: React.MouseEvent, target: FileContextTarget) => void;
  openLinkContextMenu: (e: React.MouseEvent, target: LinkContextTarget) => void;
  openExternalURL: (url: string) => Promise<void>;
  openInTab: (fileRef: string) => void;
  revealInFileManager: (fileRef: string) => Promise<void>;
  openInDefaultApp: (fileRef: string) => Promise<void>;
  revealInFileTree: (fileRef: string) => boolean;
  canRevealInFileTree: (fileRef: string) => boolean;
  quoteFile: (fileRef: string, overrideQuote?: string) => void;
  copyPath: (fileRef: string, mode: "full" | "relative") => Promise<void>;
}

const FileActionsContext = createContext<FileActionsContextValue | null>(null);

export function useFileActions(): FileActionsContextValue | null {
  return useContext(FileActionsContext);
}

interface FileActionProviderProps {
  topicId: string;
  projects: Project[];
  hostOS?: string;
  onOpenFileTab: (fileRef: string) => void;
  onQuoteFile: (refText: string) => void;
  onRevealInFileTree: (absPath: string) => void;
  children: React.ReactNode;
}

function useFileMenuBehavior(
  topicId: string,
  menu: MenuState | null,
  setMenu: React.Dispatch<React.SetStateAction<MenuState | null>>,
  menuRef: React.MutableRefObject<HTMLDivElement | null>,
) {
  const [menuEl, setMenuEl] = useState<HTMLDivElement | null>(null);
  const [menuPos, setMenuPos] = useState<{ left: number; top: number } | null>(null);

  const setMenuNode = useCallback((node: HTMLDivElement | null) => {
    menuRef.current = node;
    setMenuEl(node);
  }, [menuRef]);

  useEffect(() => {
    setMenu(null);
  }, [topicId, setMenu]);

  useEffect(() => {
    if (!menu) return;
    const onPointerDown = (e: MouseEvent) => {
      if (menuRef.current && menuRef.current.contains(e.target as Node)) return;
      setMenu(null);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        setMenu(null);
      }
    };
    const onDismiss = (e: Event) => {
      if (!(e.target instanceof Node && menuRef.current?.contains(e.target))) setMenu(null);
    };
    document.addEventListener("mousedown", onPointerDown, true);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("scroll", onDismiss, true);
    window.addEventListener("blur", onDismiss);
    window.addEventListener("resize", onDismiss);
    return () => {
      document.removeEventListener("mousedown", onPointerDown, true);
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("scroll", onDismiss, true);
      window.removeEventListener("blur", onDismiss);
      window.removeEventListener("resize", onDismiss);
    };
  }, [menu, menuRef, setMenu]);

  useLayoutEffect(() => {
    if (!menu || !menuEl) {
      setMenuPos(null);
      return;
    }
    const pad = 8;
    const width = menuEl.offsetWidth;
    const height = menuEl.offsetHeight;
    setMenuPos({
      left: Math.max(pad, Math.min(menu.x, window.innerWidth - width - pad)),
      top: Math.max(pad, Math.min(menu.y, window.innerHeight - height - pad)),
    });
  }, [menu, menuEl]);

  return { menuPos, setMenuNode };
}

function buildQuotedFileRef(fileRef: string, projects: Project[]): string {
  const parsed = parseLocalFileRef(fileRef);
  const matched = matchProjectRelativePath(fileRef, projects);
  const lineSuffix =
    parsed.startLine && parsed.startLine > 0
      ? parsed.endLine && parsed.endLine > parsed.startLine
        ? `:${parsed.startLine}-${parsed.endLine}`
        : `:${parsed.startLine}`
      : "";
  if (matched) {
    const refBody = matched.relPath
      ? `${matched.project.name}/${matched.relPath}${parsed.isDirHint ? "/" : ""}${lineSuffix}`
      : `${matched.project.name}/`;
    return `\`${refBody}\``;
  }
  return `\`${parsed.displayPath}\``;
}

interface FileActionHandlersInput {
  topicId: string;
  projects: Project[];
  revealLabel: string;
  resolvedLocale: Locale;
  onQuoteFile: (refText: string) => void;
  onRevealInFileTree: (absPath: string) => void;
  showToast: (text: string, isError?: boolean) => void;
}

function useFileActionHandlers({
  topicId,
  projects,
  revealLabel,
  resolvedLocale,
  onQuoteFile,
  onRevealInFileTree,
  showToast,
}: FileActionHandlersInput) {
  const openExternalURL = useCallback(async (url: string) => {
    await openExternalLink(url);
  }, []);

  const canRevealInFileTree = useCallback(
    (fileRef: string) => Boolean(matchProjectRelativePath(fileRef, projects)),
    [projects],
  );

  const revealInFileTree = useCallback(
    (fileRef: string) => {
      const matched = matchProjectRelativePath(fileRef, projects);
      if (!matched) return false;
      onRevealInFileTree(matched.absPath);
      return true;
    },
    [projects, onRevealInFileTree],
  );

  const revealInFileManager = useCallback(
    async (fileRef: string) => {
      const fallback = tr(`无法${revealLabel}`, `Unable to ${revealLabel.toLowerCase()}`, resolvedLocale);
      try {
        const ok = await openTarget({ kind: "file", topicId, fileRef }, "reveal");
        if (!ok) showToast(fallback, true);
      } catch (err) {
        showToast(formatFileActionError(err, fallback, resolvedLocale), true);
      }
    },
    [topicId, revealLabel, resolvedLocale, showToast],
  );

  const openInDefaultApp = useCallback(
    async (fileRef: string) => {
      const fallback = tr("无法用默认应用打开", "Unable to open in default app", resolvedLocale);
      try {
        const ok = await openTarget({ kind: "file", topicId, fileRef }, "external");
        if (!ok) showToast(fallback, true);
      } catch (err) {
        showToast(formatFileActionError(err, fallback, resolvedLocale), true);
      }
    },
    [topicId, resolvedLocale, showToast],
  );

  const copyPath = useCallback(
    async (fileRef: string, mode: "full" | "relative") => {
      const parsed = parseLocalFileRef(fileRef);
      const matched = matchProjectRelativePath(fileRef, projects);
      const text = mode === "relative" ? matched?.relPath || parsed.path : matched?.absPath || parsed.path;
      try {
        await navigator.clipboard?.writeText(text);
        showToast(
          mode === "relative"
            ? tr("已复制相对路径", "Relative path copied", resolvedLocale)
            : tr("已复制路径", "Path copied", resolvedLocale),
        );
      } catch {
        showToast(tr("复制失败", "Copy failed", resolvedLocale), true);
      }
    },
    [projects, resolvedLocale, showToast],
  );

  const quoteFile = useCallback(
    (fileRef: string, overrideQuote?: string) => {
      onQuoteFile(overrideQuote ?? buildQuotedFileRef(fileRef, projects));
    },
    [projects, onQuoteFile],
  );

  return {
    openExternalURL, canRevealInFileTree, revealInFileTree,
    revealInFileManager, openInDefaultApp, copyPath, quoteFile,
  };
}

function useFileActionToast() {
  const showToast = useCallback((text: string, isError = false) => {
    if (isError) globalToast.error(text);
    else globalToast.success(text);
  }, []);

  return { showToast };
}

function FileContextMenuPortal({
  menu,
  menuRef,
  menuPos,
  projects,
  topicId,
  revealLabel,
  closeMenu,
  onOpenFileTab,
  onRevealInFileTree,
  handlers,
  showToast,
}: {
  menu: MenuState;
  menuRef: React.Ref<HTMLDivElement>;
  menuPos: { left: number; top: number } | null;
  projects: Project[];
  topicId: string;
  revealLabel: string;
  closeMenu: () => void;
  onOpenFileTab: (fileRef: string) => void;
  onRevealInFileTree: (absPath: string) => void;
  handlers: ReturnType<typeof useFileActionHandlers>;
  showToast: (text: string, isError?: boolean) => void;
}) {
  return createPortal(
    menu.kind === "actions" ? (
      <Suspense fallback={null}>
        <ActionContextMenuView
          menuRef={menuRef}
          menuPos={menuPos}
          group={menu.group}
          closeMenu={closeMenu}
        />
      </Suspense>
    ) : menu.kind === "link" ? (
      <Suspense fallback={null}>
        <LinkContextMenuView
          menuRef={menuRef}
          x={menu.x}
          y={menu.y}
          menuPos={menuPos}
          target={menu.target}
          closeMenu={closeMenu}
          openExternalURL={handlers.openExternalURL}
          showToast={showToast}
        />
      </Suspense>
    ) : (
      <Suspense fallback={null}>
        <FileContextMenuView
          menuRef={menuRef}
          x={menu.x}
          y={menu.y}
          menuPos={menuPos}
          target={menu.target}
          projects={projects}
          topicId={topicId}
          revealLabel={revealLabel}
          closeMenu={closeMenu}
          onOpenFileTab={onOpenFileTab}
          onRevealInFileTree={onRevealInFileTree}
          revealInFileManager={handlers.revealInFileManager}
          openInDefaultApp={handlers.openInDefaultApp}
          quoteFile={handlers.quoteFile}
          copyPath={handlers.copyPath}
          showToast={showToast}
        />
      </Suspense>
    ),
    document.body,
  );
}

export function FileActionProvider({
  topicId,
  projects,
  hostOS: hostOSProp,
  onOpenFileTab,
  onQuoteFile,
  onRevealInFileTree,
  children,
}: FileActionProviderProps) {
  const { isEn, resolvedLocale } = useI18n();
  const [menu, setMenu] = useState<MenuState | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const { showToast } = useFileActionToast();

  const hostOS = useMemo(
    () => (hostOSProp ? normalizeHostOS(hostOSProp) : detectFallbackHostOS()),
    [hostOSProp],
  );
  const revealLabel = useMemo(
    () =>
      isEn
        ? hostOS === "darwin"
          ? "Reveal in Finder"
          : hostOS === "windows"
            ? "Show in File Explorer"
            : "Show in File Manager"
        : getRevealActionLabel(hostOS),
    [hostOS, isEn],
  );

  const closeMenu = useCallback(() => setMenu(null), []);
  const { menuPos, setMenuNode } = useFileMenuBehavior(topicId, menu, setMenu, menuRef);
  const dismissExternalRef = useRef(() => setMenu(null));

  useEffect(() => subscribeExternalContextMenuClose(dismissExternalRef.current), []);

  const openContextMenu = useCallback((e: React.MouseEvent, target: FileContextTarget) => {
    if (!target.fileRef?.trim() || (e.altKey && e.shiftKey)) return;
    e.preventDefault();
    e.stopPropagation();
    notifyExternalContextMenuOpened(dismissExternalRef.current);
    setMenu({ kind: "file", x: e.clientX, y: e.clientY, target });
  }, []);

  const openLinkContextMenu = useCallback((e: React.MouseEvent, target: LinkContextTarget) => {
    if (!target.url?.trim() || (e.altKey && e.shiftKey)) return;
    e.preventDefault();
    e.stopPropagation();
    notifyExternalContextMenuOpened(dismissExternalRef.current);
    setMenu({ kind: "link", x: e.clientX, y: e.clientY, target });
  }, []);

  const handlers = useFileActionHandlers({
    topicId,
    projects,
    revealLabel,
    resolvedLocale,
    onQuoteFile,
    onRevealInFileTree,
    showToast,
  });

  const ctxValue = useMemo<FileActionsContextValue>(
    () => ({
      topicId,
      hostOS,
      revealLabel,
      openActionMenu(e, group) {
        if (e.type === "contextmenu" && e.altKey && e.shiftKey) return;
        e.preventDefault();
        e.stopPropagation();
        notifyExternalContextMenuOpened(dismissExternalRef.current);
        const rect = e.currentTarget.getBoundingClientRect();
        const button = e.type === "click";
        setMenu({ kind: "actions", group, x: button ? rect.left : e.clientX, y: button ? rect.bottom : e.clientY });
      },
      openContextMenu,
      openLinkContextMenu,
      openInTab: onOpenFileTab,
      ...handlers,
    }),
    [topicId, hostOS, revealLabel, openContextMenu, openLinkContextMenu, onOpenFileTab, handlers],
  );

  return (
    <FileActionsContext.Provider value={ctxValue}>
      {children}
      {menu && (
        <FileContextMenuPortal
          menu={menu}
          menuRef={setMenuNode}
          menuPos={menuPos}
          projects={projects}
          topicId={topicId}
          revealLabel={revealLabel}
          closeMenu={closeMenu}
          onOpenFileTab={onOpenFileTab}
          onRevealInFileTree={onRevealInFileTree}
          handlers={handlers}
          showToast={showToast}
        />
      )}
    </FileActionsContext.Provider>
  );
}
