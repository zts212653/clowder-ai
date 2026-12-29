import {
  Check,
  Copy,
  Download,
  ExternalLink,
  Folder,
  FolderOpen,
  FolderSearch,
  Maximize2,
  MessageSquareQuote,
  Minimize2,
  WrapText,
} from "lucide-react";
import type { ReactNode, RefObject } from "react";
import { topicFileDownloadUrl, type TopicFilePreview } from "../lib/api";
import { interceptRemoteDownloadClick } from "../lib/desktopDownload";
import {
  describeFilePreviewError,
  getVideoSaveWorkLimitKind,
  parentDirOfPath,
} from "../lib/fileRef";
import { relayClient } from "../lib/relayClient";
import { useI18n } from "../lib/i18n";
import { isOfficeDocument } from "../lib/workFileKind";
import type { WorkbenchTab } from "../lib/workbenchTabs";
import { useFileActions } from "../ui/FileContextMenu";
import { FileTypeIcon } from "../ui/FileTypeIcon";
import { SaveWorkButton } from "../ui/SaveWork";

export type FileCenterTab = Extract<WorkbenchTab, { kind: "file" }>;

export interface FileTabErrorInfo {
  message: string;
  code?: string;
  path?: string;
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

interface FileTabToolbarProps {
  topicId: string;
  tab: FileCenterTab;
  data: TopicFilePreview | null;
  previewKind: string;
  parsedDisplayPath: string;
  actionPath: string;
  displayRef: string;
  downloadHref?: string;
  isMd: boolean;
  isHtmlPreviewable: boolean;
  isCodeView: boolean;
  richMode: "render" | "source";
  softWrap: boolean;
  selStart: number;
  quoteLabel: string;
  copied: boolean;
  canWindowFullscreen?: boolean;
  windowExpanded?: boolean;
  onToggleWindowExpanded?: () => void;
  findButton?: ReactNode;
  onRichModeChange: (mode: "render" | "source") => void;
  onToggleWrap: () => void;
  onQuoteFile: (refText: string) => void;
  onCopyPath: () => void;
}

function FileTabToolbarMeta({
  tab,
  data,
  parsedDisplayPath,
  actionPath,
  downloadHref,
}: {
  tab: FileCenterTab;
  data: TopicFilePreview | null;
  parsedDisplayPath: string;
  actionPath: string;
  downloadHref?: string;
}) {
  const { L } = useI18n();
  const fileActions = useFileActions();
  const count = data?.entries?.length ?? 0;

  return (
    <div
      className="center-viewer-meta"
      onContextMenu={(e) => {
        fileActions?.openContextMenu(e, {
          fileRef: actionPath,
          label: data?.name || tab.title,
          isDir: data?.isDir,
          imageSrc: data?.isImage ? data.rawUrl : undefined,
          downloadUrl: downloadHref,
          hideOpenInTab: true,
        });
      }}
    >
      <span className="center-viewer-path" title={data?.path || parsedDisplayPath}>
        {data?.relPath || parsedDisplayPath}
      </span>
      {data && (
        <span className="center-viewer-info">
          {data.isDir
            ? L(`${count} 项`, count === 1 ? "1 item" : `${count} items`)
            : `${formatBytes(data.size)}${
                data.totalLines ? L(` · ${data.totalLines} 行`, ` · ${data.totalLines} lines`) : ""
              }`}
        </span>
      )}
    </div>
  );
}

function FileTabSystemActionButtons({ actionPath }: { actionPath: string }) {
  const { L } = useI18n();
  const fileActions = useFileActions();
  if (!fileActions) return null;
  const canRevealInTree = fileActions.canRevealInFileTree(actionPath);
  const isRemote = relayClient.isRemoteMode();
  return (
    <>
      {canRevealInTree && (
        <button
          type="button"
          className="center-viewer-icon-btn"
          onClick={() => fileActions.revealInFileTree(actionPath)}
          title={L("在文件树中定位", "Reveal in file tree")}
          aria-label={L("在文件树中定位", "Reveal in file tree")}
        >
          <FolderSearch size={13.5} />
        </button>
      )}
      {!isRemote && (
        <>
          <button
            type="button"
            className="center-viewer-icon-btn"
            onClick={() => void fileActions.revealInFileManager(actionPath)}
            title={fileActions.revealLabel}
            aria-label={fileActions.revealLabel}
          >
            <FolderOpen size={13.5} />
          </button>
          <button
            type="button"
            className="center-viewer-icon-btn"
            onClick={() => void fileActions.openInDefaultApp(actionPath)}
            title={L("用默认应用打开", "Open in default app")}
            aria-label={L("用默认应用打开", "Open in default app")}
          >
            <ExternalLink size={13.5} />
          </button>
        </>
      )}
    </>
  );
}

function FileTabToolbarActions(props: Omit<FileTabToolbarProps, "parsedDisplayPath">) {
  const { L } = useI18n();
  const { topicId, tab, data, previewKind, actionPath, displayRef, downloadHref, isMd, isHtmlPreviewable, isCodeView, richMode, softWrap, selStart, quoteLabel, copied } = props;
  const videoLimitKind = data
    ? getVideoSaveWorkLimitKind(previewKind, data.size, relayClient.isRelayOnlyMode(), data.canPublishLocal)
    : null;
  const isRemoteOversizedVideo = videoLimitKind === "remote_oversized";
  const showDownloadBtn = Boolean(
    downloadHref &&
      !isRemoteOversizedVideo &&
      (previewKind === "image" ||
        previewKind === "pdf" ||
        previewKind === "video" ||
        previewKind === "audio" ||
        previewKind === "binary"),
  );
  const canSaveWork = Boolean(
    data &&
      !data.isDir &&
      (data.isImage ||
        isOfficeDocument(data.name) ||
        previewKind === "audio" ||
        previewKind === "video" ||
        /\.(html?|pdf|md|markdown)$/i.test(data.name)),
  );

  const fileActions = useFileActions();
  const saveWorkDisabledReason =
    videoLimitKind === "remote_oversized"
      ? L(
          "当前公网中继连接暂不支持处理大视频，请在局域网直连或本机打开。",
          "Public relay connections cannot handle large videos. Open it over direct LAN or on the host machine.",
        )
      : undefined;

  return (
    <div className="center-viewer-actions">
      {canSaveWork && data && (
        <SaveWorkButton
          iconSize={12.5}
          label
          className="center-viewer-btn"
          disabledReason={saveWorkDisabledReason}
          source={{
            src: data.downloadUrl || topicFileDownloadUrl(topicId, data.path),
            name: data.name,
            localPath: data.canPublishLocal === true ? data.path : undefined,
            onRevealFolder:
              !relayClient.isRemoteMode() && fileActions && parentDirOfPath(data.path)
                ? () => void fileActions.openInDefaultApp(parentDirOfPath(data.path))
                : undefined,
          }}
        />
      )}
      {props.canWindowFullscreen && props.onToggleWindowExpanded && (
        <button
          type="button"
          className={`center-viewer-icon-btn${props.windowExpanded ? " is-active" : ""}`}
          onClick={props.onToggleWindowExpanded}
          title={
            props.windowExpanded
              ? L("退出全屏放映（Esc）", "Exit fullscreen (Esc)")
              : L("铺满整个窗口放映", "Fullscreen preview")
          }
          aria-label={
            props.windowExpanded
              ? L("退出全屏放映", "Exit fullscreen")
              : L("铺满整个窗口放映", "Fullscreen preview")
          }
          aria-pressed={Boolean(props.windowExpanded)}
        >
          {props.windowExpanded ? <Minimize2 size={13.5} /> : <Maximize2 size={13.5} />}
        </button>
      )}
      {(isMd || isHtmlPreviewable) && (
        <div className="seg seg-sm center-viewer-seg-wrap" role="tablist" aria-label={L("视图模式", "View mode")}>
          <button
            type="button"
            role="tab"
            aria-selected={richMode === "render"}
            className={`seg-btn${richMode === "render" ? " is-active" : ""}`}
            onClick={() => props.onRichModeChange("render")}
          >
            {isHtmlPreviewable ? L("预览", "Preview") : L("阅读", "Read")}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={richMode === "source"}
            className={`seg-btn${richMode === "source" ? " is-active" : ""}`}
            onClick={() => props.onRichModeChange("source")}
          >
            {L("源码", "Source")}
          </button>
        </div>
      )}
      {isCodeView && (
        <button
          type="button"
          className={`center-viewer-icon-btn${softWrap ? " is-active" : ""}`}
          onClick={props.onToggleWrap}
          title={softWrap ? L("关闭自动换行", "Disable word wrap") : L("开启自动换行", "Enable word wrap")}
          aria-label={softWrap ? L("关闭自动换行", "Disable word wrap") : L("开启自动换行", "Enable word wrap")}
          aria-pressed={softWrap}
        >
          <WrapText size={13.5} />
        </button>
      )}
      {props.findButton}
      <FileTabSystemActionButtons actionPath={actionPath} />
      {showDownloadBtn && downloadHref && (
        <a
          href={downloadHref}
          download={data?.name || tab.title}
          className="center-viewer-btn"
          title={L("下载文件", "Download file")}
          onClick={(e) => {
            interceptRemoteDownloadClick(e, downloadHref, data?.name || tab.title);
          }}
        >
          <Download size={12.5} />
          <span>{L("下载", "Download")}</span>
        </a>
      )}
      <button
        type="button"
        className={`center-viewer-btn${isCodeView && selStart > 0 ? " is-accent" : ""}`}
        onClick={() => props.onQuoteFile(`\`${displayRef}\``)}
        title={L("引用到对话输入框", "Quote in composer")}
      >
        <MessageSquareQuote size={12.5} />
        <span>{quoteLabel}</span>
      </button>
      <button
        type="button"
        className={`center-viewer-btn${copied ? " is-copied" : ""}`}
        onClick={props.onCopyPath}
        title={L("复制路径", "Copy path")}
      >
        {copied ? <Check size={12.5} /> : <Copy size={12.5} />}
        <span>{copied ? L("已复制", "Copied") : L("复制", "Copy")}</span>
      </button>
    </div>
  );
}

export function FileTabToolbar(props: FileTabToolbarProps) {
  return (
    <div className="center-viewer-bar">
      <FileTabToolbarMeta
        tab={props.tab}
        data={props.data}
        parsedDisplayPath={props.parsedDisplayPath}
        actionPath={props.actionPath}
        downloadHref={props.downloadHref}
      />
      <FileTabToolbarActions {...props} />
    </div>
  );
}

export function FileTabErrorView({
  errorInfo,
  fallbackPath,
  actionPath,
}: {
  errorInfo: FileTabErrorInfo;
  fallbackPath: string;
  actionPath: string;
}) {
  const { L, resolvedLocale } = useI18n();
  const fileActions = useFileActions();
  const { title, subtitle } = describeFilePreviewError(errorInfo, resolvedLocale);
  return (
    <div className="center-viewer-fallback">
      <div className="center-viewer-fallback-title">{title}</div>
      <div className="center-viewer-fallback-sub">{subtitle}</div>
      <div className="center-viewer-fallback-path">{errorInfo.path || fallbackPath}</div>
      {fileActions && !relayClient.isRemoteMode() && errorInfo.code === "permission_denied" && (
        <div className="center-viewer-fallback-actions">
          <button
            type="button"
            className="center-viewer-action-pill is-primary"
            onClick={() => void fileActions.revealInFileManager(actionPath)}
          >
            <FolderOpen size={13.5} />
            <span>{fileActions.revealLabel}</span>
          </button>
          <button
            type="button"
            className="center-viewer-action-pill"
            onClick={() => void fileActions.openInDefaultApp(actionPath)}
          >
            <ExternalLink size={13.5} />
            <span>{L("用默认应用打开", "Open in default app")}</span>
          </button>
        </div>
      )}
    </div>
  );
}

export function FileTabDirectoryView({
  data,
  onOpenFile,
}: {
  data: TopicFilePreview;
  onOpenFile: (fileRef: string) => void;
}) {
  const { L } = useI18n();
  const fileActions = useFileActions();
  const entries = data.entries ?? [];
  const count = entries.length;

  return (
    <div className="center-viewer-dir">
      <div className="center-viewer-dir-head">
        <Folder size={15} className="center-viewer-dir-ico" />
        <span>{data.relPath || data.name}</span>
        <span className="center-viewer-info">
          {L(`${count} 项`, count === 1 ? "1 item" : `${count} items`)}
        </span>
      </div>
      {entries.length === 0 ? (
        <div className="md-file-modal-state">{L("空目录", "Empty folder")}</div>
      ) : (
        <div className="center-viewer-dir-list">
          {entries.map((entry) => (
            <button
              key={entry.path}
              type="button"
              className="center-viewer-dir-row"
              onClick={() => onOpenFile(entry.path)}
              onContextMenu={(e) => {
                fileActions?.openContextMenu(e, {
                  fileRef: entry.path,
                  label: entry.name,
                  isDir: entry.isDir,
                });
              }}
            >
              {entry.isDir ? (
                <Folder size={15} className="center-viewer-dir-ico" />
              ) : (
                <FileTypeIcon name={entry.name} size={15} />
              )}
              <span className="center-viewer-dir-name">{entry.name}</span>
            </button>
          ))}
        </div>
      )}
      {data.truncated && (
        <div className="md-file-truncated">
          {L(`目录项较多，仅展示前 ${count} 项`, `Showing first ${count} items`)}
        </div>
      )}
    </div>
  );
}

export function FileTabBinaryView({
  data,
  tabTitle,
  actionPath,
  downloadHref,
}: {
  data: TopicFilePreview;
  tabTitle: string;
  actionPath: string;
  downloadHref?: string;
}) {
  const { L } = useI18n();
  const fileActions = useFileActions();

  return (
    <div className="center-viewer-fallback">
      <FileTypeIcon name={data.name || tabTitle} size={28} />
      <div className="center-viewer-fallback-title">{data.name}</div>
      <div className="center-viewer-fallback-sub">
        {L(
          `${formatBytes(data.size)} · 此文件不支持直接文本预览`,
          `${formatBytes(data.size)} · Text preview unavailable`,
        )}
      </div>
      <div className="center-viewer-fallback-actions">
        {fileActions && !relayClient.isRemoteMode() && (
          <>
            <button
              type="button"
              className="center-viewer-action-pill is-primary"
              onClick={() => void fileActions.openInDefaultApp(actionPath)}
            >
              <ExternalLink size={13.5} />
              <span>{L("用默认应用打开", "Open in default app")}</span>
            </button>
            <button
              type="button"
              className="center-viewer-action-pill"
              onClick={() => void fileActions.revealInFileManager(actionPath)}
            >
              <FolderOpen size={13.5} />
              <span>{fileActions.revealLabel}</span>
            </button>
          </>
        )}
        {downloadHref && (
          <a
            href={downloadHref}
            download={data.name || tabTitle}
            className="center-viewer-action-pill"
            onClick={(e) => {
              interceptRemoteDownloadClick(e, downloadHref, data.name || tabTitle);
            }}
          >
            <Download size={13.5} />
            <span>{L("下载文件", "Download")}</span>
          </a>
        )}
      </div>
    </div>
  );
}

export function FileTabCodeView({
  lines,
  startLine,
  selStart,
  selEnd,
  focusStart,
  softWrap,
  focusRowRef,
  data,
  onLineClick,
}: {
  lines: string[];
  startLine: number;
  selStart: number;
  selEnd: number;
  focusStart: number;
  softWrap: boolean;
  focusRowRef: RefObject<HTMLDivElement | null>;
  data: TopicFilePreview | null;
  onLineClick: (lineNo: number, shiftKey: boolean) => void;
}) {
  const { L } = useI18n();
  return (
    <div className={`md-file-lines${softWrap ? " is-wrap" : ""}`}>
      {lines.map((htmlLine, idx) => {
        const lineNo = startLine + idx;
        const isSelected = selStart > 0 && lineNo >= selStart && lineNo <= selEnd;
        const isFocusTarget = lineNo === focusStart;
        return (
          <div
            key={lineNo}
            ref={isFocusTarget ? focusRowRef : undefined}
            data-line-no={lineNo}
            className={`md-file-line${isSelected ? " is-focus" : ""}`}
          >
            <button
              type="button"
              className="md-file-ln is-selectable"
              title={L("点击选中行（Shift 连选多行）", "Click to select line (Shift+click for range)")}
              onClick={(e) => onLineClick(lineNo, e.shiftKey)}
            >
              {lineNo}
            </button>
            <span className="md-file-code hljs" dangerouslySetInnerHTML={{ __html: htmlLine }} />
          </div>
        );
      })}
      {data?.truncated && (
        <div className="md-file-truncated">
          {L(
            `已截取第 ${data.startLine}–${data.endLine} 行（共 ${data.totalLines} 行）`,
            `Showing lines ${data.startLine}–${data.endLine} of ${data.totalLines}`,
          )}
        </div>
      )}
    </div>
  );
}
