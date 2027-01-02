import {
  Copy,
  Download,
  ExternalLink,
  Eye,
  FileCode2,
  FolderOpen,
  FolderSearch,
  Globe,
  Image as ImageIcon,
  Link2,
  MessageSquareQuote,
} from "lucide-react";
import type { Ref } from "react";
import { api, topicFileRawUrl, type Project } from "../lib/api";
import { supportsEmbeddedBrowser } from "../lib/desktopBridge";
import { interceptRemoteDownloadClick } from "../lib/desktopDownload";
import { formatLinkHeaderLabel } from "../lib/externalLink";
import {
  classifyFileRefMediaKind,
  matchProjectRelativePath,
  parseLocalFileRef,
} from "../lib/fileRef";
import { useI18n } from "../lib/i18n";
import { copyImageUrlToClipboard } from "../lib/messageCopy";
import { relayClient } from "../lib/relayClient";
import {
  canOpenInEmbeddedBrowser,
  downloadHrefFor,
  openQuickBrowserLink,
  parseSafeExternalURL,
} from "../lib/openRouter";
import { SaveWorkButton } from "./SaveWork";
import type { FileContextTarget, LinkContextTarget, MenuGroup } from "./FileContextMenu";
import "./GlobalContextMenu.css";
import "./FileContextMenu.css";

export function ActionContextMenuView({
  menuRef,
  menuPos,
  group,
  closeMenu,
}: {
  menuRef: Ref<HTMLDivElement>;
  menuPos: { left: number; top: number } | null;
  group: MenuGroup;
  closeMenu: () => void;
}) {
  return (
    <div
      ref={menuRef}
      role="menu"
      className="file-ctx-menu"
      style={{ ...menuPos, visibility: menuPos ? "visible" : "hidden" }}
      onContextMenu={(e) => e.preventDefault()}
    >
      {group(closeMenu)}
    </div>
  );
}

function LinkContextOpenGroup({
  target,
  parsed,
  isWeb,
  closeMenu,
  openExternalURL,
}: {
  target: LinkContextTarget;
  parsed: ReturnType<typeof parseSafeExternalURL>;
  isWeb: boolean;
  closeMenu: () => void;
  openExternalURL: (url: string) => Promise<void>;
}) {
  const { L } = useI18n();
  return (
    <div className="file-ctx-group">
      {target.onOpenLightbox && (
        <button
          type="button"
          role="menuitem"
          className="file-ctx-item"
          onClick={() => {
            closeMenu();
            target.onOpenLightbox?.();
          }}
        >
          <Eye size={14} className="file-ctx-ico" />
          <span>{L("放大预览", "Zoom preview")}</span>
        </button>
      )}

      {parsed && isWeb && canOpenInEmbeddedBrowser(parsed.url) && !target.imageSrc && (
        <button
          type="button"
          role="menuitem"
          className="file-ctx-item"
          onClick={() => {
            closeMenu();
            void openQuickBrowserLink(parsed.url);
          }}
        >
          <Globe size={14} className="file-ctx-ico" />
          <span>{L("在猫咖预览窗中打开", "Open in quick preview")}</span>
        </button>
      )}

      {parsed && (
        <button
          type="button"
          role="menuitem"
          className="file-ctx-item"
          onClick={() => {
            closeMenu();
            void openExternalURL(parsed.url);
          }}
        >
          {isWeb && !supportsEmbeddedBrowser() ? (
            <Globe size={14} className="file-ctx-ico" />
          ) : (
            <ExternalLink size={14} className="file-ctx-ico" />
          )}
          <span>
            {target.imageSrc
              ? L("在浏览器中打开图片", "Open image in browser")
              : isWeb
                ? L("在默认浏览器中打开", "Open in default browser")
                : L("在外部应用中打开", "Open in external app")}
          </span>
        </button>
      )}
    </div>
  );
}

function CopyImageMenuItem({
  imageSrc,
  closeMenu,
  showToast,
}: {
  imageSrc: string;
  closeMenu: () => void;
  showToast: (text: string, isError?: boolean) => void;
}) {
  const { L } = useI18n();
  if (typeof ClipboardItem === "undefined") return null;
  return (
    <button
      type="button"
      role="menuitem"
      className="file-ctx-item"
      onClick={() => {
        closeMenu();
        void copyImageUrlToClipboard(imageSrc, api.fetchAttachment)
          .then((ok) => {
            showToast(
              ok ? L("已复制图片", "Image copied") : L("复制图片失败", "Failed to copy image"),
              !ok,
            );
          })
          .catch(() => showToast(L("复制图片失败", "Failed to copy image"), true));
      }}
    >
      <ImageIcon size={14} className="file-ctx-ico" />
      <span>{L("复制图片", "Copy image")}</span>
    </button>
  );
}

function LinkContextCopyGroup({
  target,
  trimmedLabel,
  showCopyText,
  imageDownload,
  closeMenu,
  showToast,
}: {
  target: LinkContextTarget;
  trimmedLabel: string;
  showCopyText: boolean;
  imageDownload: string | null | undefined;
  closeMenu: () => void;
  showToast: (text: string, isError?: boolean) => void;
}) {
  const { L } = useI18n();
  return (
    <div className="file-ctx-group">
      {target.imageSrc && (
        <SaveWorkButton
          className="file-ctx-item"
          close={closeMenu}
          source={{ src: target.imageSrc, name: trimmedLabel || L("图片", "Image") }}
        />
      )}
      {target.imageSrc && (
        <CopyImageMenuItem imageSrc={target.imageSrc} closeMenu={closeMenu} showToast={showToast} />
      )}
      <button
        type="button"
        role="menuitem"
        className="file-ctx-item"
        onClick={() => {
          closeMenu();
          void navigator.clipboard
            ?.writeText(target.url)
            .then(() =>
              showToast(
                target.imageSrc
                  ? L("已复制图片链接", "Image link copied")
                  : L("已复制链接", "Link copied"),
              ),
            )
            .catch(() => showToast(L("复制失败", "Copy failed"), true));
        }}
      >
        <Link2 size={14} className="file-ctx-ico" />
        <span>{target.imageSrc ? L("复制图片链接", "Copy image link") : L("复制链接", "Copy link")}</span>
      </button>
      {showCopyText && (
        <button
          type="button"
          role="menuitem"
          className="file-ctx-item"
          onClick={() => {
            closeMenu();
            void navigator.clipboard
              ?.writeText(trimmedLabel)
              .then(() => showToast(L("已复制链接文字", "Link text copied")))
              .catch(() => showToast(L("复制失败", "Copy failed"), true));
          }}
        >
          <Copy size={14} className="file-ctx-ico" />
          <span>{L("复制链接文字", "Copy link text")}</span>
        </button>
      )}
      {imageDownload && (
        <a
          href={imageDownload}
          download={target.label || "image"}
          target="_blank"
          rel="noopener noreferrer"
          role="menuitem"
          className="file-ctx-item"
          onClick={(e) => {
            closeMenu();
            interceptRemoteDownloadClick(e, imageDownload, target.label || "image");
          }}
        >
          <Download size={14} className="file-ctx-ico" />
          <span>{L("下载图片", "Download image")}</span>
        </a>
      )}
    </div>
  );
}

export function LinkContextMenuView({
  menuRef,
  x,
  y,
  menuPos,
  target,
  closeMenu,
  openExternalURL,
  showToast,
}: {
  menuRef: Ref<HTMLDivElement>;
  x: number;
  y: number;
  menuPos: { left: number; top: number } | null;
  target: LinkContextTarget;
  closeMenu: () => void;
  openExternalURL: (url: string) => Promise<void>;
  showToast: (text: string, isError?: boolean) => void;
}) {
  const parsed = parseSafeExternalURL(target.url);
  const isWeb = !parsed || parsed.scheme === "http" || parsed.scheme === "https";
  const headerLabel = target.imageSrc
    ? target.label?.trim() || formatLinkHeaderLabel(target.url)
    : formatLinkHeaderLabel(target.url);
  const trimmedLabel = (target.label ?? "").trim();
  const imageDownload = target.imageSrc ? downloadHrefFor({ kind: "url", url: target.imageSrc }) : null;
  const showCopyText = Boolean(!target.imageSrc && trimmedLabel && trimmedLabel !== target.url);

  return (
    <div
      ref={menuRef}
      className="file-ctx-menu"
      role="menu"
      aria-label={headerLabel}
      style={{
        left: menuPos?.left ?? x,
        top: menuPos?.top ?? y,
        visibility: menuPos ? "visible" : "hidden",
      }}
      onContextMenu={(e) => e.preventDefault()}
    >
      <div className="file-ctx-head" title={target.url}>
        {headerLabel}
      </div>
      <LinkContextOpenGroup
        target={target}
        parsed={parsed}
        isWeb={isWeb}
        closeMenu={closeMenu}
        openExternalURL={openExternalURL}
      />
      <div className="file-ctx-sep" role="separator" />
      <LinkContextCopyGroup
        target={target}
        trimmedLabel={trimmedLabel}
        showCopyText={showCopyText}
        imageDownload={imageDownload}
        closeMenu={closeMenu}
        showToast={showToast}
      />
    </div>
  );
}

function FileContextOpenGroup({
  target,
  isDir,
  matchedAbsPath,
  revealLabel,
  closeMenu,
  onOpenFileTab,
  onRevealInFileTree,
  revealInFileManager,
  openInDefaultApp,
}: {
  target: FileContextTarget;
  isDir: boolean;
  matchedAbsPath: string | null;
  revealLabel: string;
  closeMenu: () => void;
  onOpenFileTab: (fileRef: string) => void;
  onRevealInFileTree: (absPath: string) => void;
  revealInFileManager: (fileRef: string) => Promise<void>;
  openInDefaultApp: (fileRef: string) => Promise<void>;
}) {
  const { L } = useI18n();
  return (
    <div className="file-ctx-group">
      {target.onOpenLightbox && (
        <button
          type="button"
          role="menuitem"
          className="file-ctx-item"
          onClick={() => {
            closeMenu();
            target.onOpenLightbox?.();
          }}
        >
          <Eye size={14} className="file-ctx-ico" />
          <span>{L("放大预览", "Zoom preview")}</span>
        </button>
      )}

      {!target.hideOpenInTab && (
        <button
          type="button"
          role="menuitem"
          className="file-ctx-item"
          onClick={() => {
            closeMenu();
            onOpenFileTab(target.fileRef);
          }}
        >
          <FileCode2 size={14} className="file-ctx-ico" />
          <span>{isDir ? L("打开目录视图", "Open folder view") : L("在标签页中打开", "Open in tab")}</span>
        </button>
      )}

      {matchedAbsPath && (
        <button
          type="button"
          role="menuitem"
          className="file-ctx-item"
          onClick={() => {
            closeMenu();
            onRevealInFileTree(matchedAbsPath);
          }}
        >
          <FolderSearch size={14} className="file-ctx-ico" />
          <span>{L("在文件树中定位", "Reveal in file tree")}</span>
        </button>
      )}

      {!relayClient.isRemoteMode() && (
        <>
          <button
            type="button"
            role="menuitem"
            className="file-ctx-item"
            onClick={() => {
              closeMenu();
              void revealInFileManager(target.fileRef);
            }}
          >
            <FolderOpen size={14} className="file-ctx-ico" />
            <span>{revealLabel}</span>
          </button>

          <button
            type="button"
            role="menuitem"
            className="file-ctx-item"
            onClick={() => {
              closeMenu();
              void openInDefaultApp(target.fileRef);
            }}
          >
            <ExternalLink size={14} className="file-ctx-ico" />
            <span>{L("用默认应用打开", "Open in default app")}</span>
          </button>
        </>
      )}
    </div>
  );
}

interface FileContextSecondaryGroupProps {
  target: FileContextTarget;
  basename: string;
  isImage: boolean;
  effectiveImageSrc?: string;
  showCopyRelative: boolean;
  downloadHref?: string | null;
  closeMenu: () => void;
  quoteFile: (fileRef: string, overrideQuote?: string) => void;
  copyPath: (fileRef: string, mode: "full" | "relative") => Promise<void>;
  showToast: (text: string, isError?: boolean) => void;
}

function FileContextSecondaryGroup({
  target,
  basename,
  isImage,
  effectiveImageSrc,
  showCopyRelative,
  downloadHref,
  closeMenu,
  quoteFile,
  copyPath,
  showToast,
}: FileContextSecondaryGroupProps) {
  const { L } = useI18n();
  return (
    <div className="file-ctx-group">
      <button
        type="button"
        role="menuitem"
        className="file-ctx-item"
        onClick={() => {
          closeMenu();
          quoteFile(target.fileRef, target.quoteRef);
        }}
      >
        <MessageSquareQuote size={14} className="file-ctx-ico" />
        <span>{L("引用到输入框", "Quote in composer")}</span>
      </button>

      {isImage && effectiveImageSrc && (
        <SaveWorkButton
          className="file-ctx-item"
          close={closeMenu}
          source={{ src: effectiveImageSrc, name: target.label || target.fileRef }}
        />
      )}
      {isImage && effectiveImageSrc && (
        <CopyImageMenuItem imageSrc={effectiveImageSrc} closeMenu={closeMenu} showToast={showToast} />
      )}

      <button
        type="button"
        role="menuitem"
        className="file-ctx-item"
        onClick={() => {
          closeMenu();
          void copyPath(target.fileRef, "full");
        }}
      >
        <Copy size={14} className="file-ctx-ico" />
        <span>{L("复制路径", "Copy path")}</span>
      </button>

      {showCopyRelative && (
        <button
          type="button"
          role="menuitem"
          className="file-ctx-item"
          onClick={() => {
            closeMenu();
            void copyPath(target.fileRef, "relative");
          }}
        >
          <Copy size={14} className="file-ctx-ico" />
          <span>{L("复制相对路径", "Copy relative path")}</span>
        </button>
      )}

      {downloadHref && (
        <a
          href={downloadHref}
          download={target.label || basename}
          role="menuitem"
          className="file-ctx-item"
          onClick={(e) => {
            closeMenu();
            interceptRemoteDownloadClick(e, downloadHref, target.label || basename);
          }}
        >
          <Download size={14} className="file-ctx-ico" />
          <span>{isImage ? L("下载图片", "Download image") : L("下载文件", "Download")}</span>
        </a>
      )}
    </div>
  );
}

export function FileContextMenuView({
  menuRef,
  x,
  y,
  menuPos,
  target,
  projects,
  topicId,
  revealLabel,
  closeMenu,
  onOpenFileTab,
  onRevealInFileTree,
  revealInFileManager,
  openInDefaultApp,
  quoteFile,
  copyPath,
  showToast,
}: {
  menuRef: Ref<HTMLDivElement>;
  x: number;
  y: number;
  menuPos: { left: number; top: number } | null;
  target: FileContextTarget;
  projects: Project[];
  topicId: string;
  revealLabel: string;
  closeMenu: () => void;
  onOpenFileTab: (fileRef: string) => void;
  onRevealInFileTree: (absPath: string) => void;
  revealInFileManager: (fileRef: string) => Promise<void>;
  openInDefaultApp: (fileRef: string) => Promise<void>;
  quoteFile: (fileRef: string, overrideQuote?: string) => void;
  copyPath: (fileRef: string, mode: "full" | "relative") => Promise<void>;
  showToast: (text: string, isError?: boolean) => void;
}) {
  const parsed = parseLocalFileRef(target.fileRef);
  const matched = matchProjectRelativePath(target.fileRef, projects);
  const mediaKind = classifyFileRefMediaKind(target.fileRef);
  const isDir = target.isDir ?? parsed.isDirHint;
  const isImage = Boolean(target.imageSrc) || mediaKind === "image";
  const fullPathText = matched?.absPath || parsed.path;
  const relPathText = matched?.relPath || "";
  const showCopyRelative = Boolean(relPathText && relPathText !== fullPathText);
  const downloadHref = downloadHrefFor({
    kind: "file",
    topicId,
    fileRef: target.fileRef,
    isDir,
    downloadUrl: target.downloadUrl,
  });
  const effectiveImageSrc =
    target.imageSrc || (isImage && !isDir ? topicFileRawUrl(topicId, target.fileRef) : undefined);

  return (
    <div
      ref={menuRef}
      className="file-ctx-menu"
      role="menu"
      aria-label={target.label || parsed.basename}
      style={{
        left: menuPos?.left ?? x,
        top: menuPos?.top ?? y,
        visibility: menuPos ? "visible" : "hidden",
      }}
      onContextMenu={(e) => e.preventDefault()}
    >
      <div className="file-ctx-head" title={fullPathText}>
        {target.label || parsed.basename}
      </div>

      <FileContextOpenGroup
        target={target}
        isDir={isDir}
        matchedAbsPath={matched?.absPath ?? null}
        revealLabel={revealLabel}
        closeMenu={closeMenu}
        onOpenFileTab={onOpenFileTab}
        onRevealInFileTree={onRevealInFileTree}
        revealInFileManager={revealInFileManager}
        openInDefaultApp={openInDefaultApp}
      />

      <div className="file-ctx-sep" role="separator" />

      <FileContextSecondaryGroup
        target={target}
        basename={parsed.basename}
        isImage={isImage}
        effectiveImageSrc={effectiveImageSrc}
        showCopyRelative={showCopyRelative}
        downloadHref={downloadHref}
        closeMenu={closeMenu}
        quoteFile={quoteFile}
        copyPath={copyPath}
        showToast={showToast}
      />
      {target.extraGroup && <>
        <div className="file-ctx-sep" role="separator" />
        {target.extraGroup(closeMenu)}
      </>}
    </div>
  );
}
