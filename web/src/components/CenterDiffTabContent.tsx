import {
  Check,
  Copy,
  ExternalLink,
  FileDiff,
  FileText,
  FolderOpen,
  FolderSearch,
  MessageSquareQuote,
  WrapText,
} from "lucide-react";
import { Fragment, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { api, type GitDiffResult } from "../lib/api";
import {
  buildSideBySideRows,
  parseUnifiedDiff,
  type DiffViewMode,
  type SideBySideRow,
} from "../lib/diffView";
import { useI18n } from "../lib/i18n";
import { relayClient } from "../lib/relayClient";
import type { WorkbenchTab } from "../lib/workbenchTabs";
import { useFileActions } from "../ui/FileContextMenu";
import { ViewerFindBar, ViewerFindButton, useViewerFind } from "../ui/ViewerFindBar";

type DiffCenterTab = Extract<WorkbenchTab, { kind: "diff" }>;

interface DiffTabContentProps {
  topicId: string;
  tab: DiffCenterTab;
  softWrap: boolean;
  onToggleWrap: () => void;
  onOpenFile: (fileRef: string) => void;
  onQuoteFile: (refText: string) => void;
}

function sideBySideCellClass(kind: "ctx" | "add" | "del" | "empty"): string {
  if (kind === "add") return "is-add";
  if (kind === "del") return "is-del";
  if (kind === "empty") return "is-empty";
  return "is-ctx";
}

interface DiffTabToolbarProps {
  tab: DiffCenterTab;
  data: GitDiffResult | null;
  stats: { add: number; del: number };
  hasDiffLines: boolean;
  diffView: DiffViewMode;
  softWrap: boolean;
  copied: boolean;
  findButton?: ReactNode;
  onDiffViewChange: (mode: DiffViewMode) => void;
  onToggleWrap: () => void;
  onOpenFile: (fileRef: string) => void;
  onQuoteFile: (refText: string) => void;
  onCopyPath: () => void;
}

function DiffTabFileActionButtons({
  fullPath,
  onOpenFile,
}: {
  fullPath: string;
  onOpenFile: (fileRef: string) => void;
}) {
  const { L } = useI18n();
  const fileActions = useFileActions();
  return (
    <>
      {fileActions && (
        <>
          <button
            type="button"
            className="center-viewer-icon-btn"
            onClick={() => fileActions.revealInFileTree(fullPath)}
            title={L("在文件树中定位", "Reveal in file tree")}
            aria-label={L("在文件树中定位", "Reveal in file tree")}
          >
            <FolderSearch size={13.5} />
          </button>
          {!relayClient.isRemoteMode() && (
            <>
              <button
                type="button"
                className="center-viewer-icon-btn"
                onClick={() => void fileActions.revealInFileManager(fullPath)}
                title={fileActions.revealLabel}
                aria-label={fileActions.revealLabel}
              >
                <FolderOpen size={13.5} />
              </button>
              <button
                type="button"
                className="center-viewer-icon-btn"
                onClick={() => void fileActions.openInDefaultApp(fullPath)}
                title={L("用默认应用打开", "Open in default app")}
                aria-label={L("用默认应用打开", "Open in default app")}
              >
                <ExternalLink size={13.5} />
              </button>
            </>
          )}
        </>
      )}
      <button
        type="button"
        className="center-viewer-btn"
        onClick={() => onOpenFile(fullPath)}
        title={L("查看完整文件", "View full file")}
      >
        <FileText size={12.5} />
        <span>{L("完整文件", "Full file")}</span>
      </button>
    </>
  );
}

function DiffTabToolbar(props: DiffTabToolbarProps) {
  const { L } = useI18n();
  const fileActions = useFileActions();
  const { tab, data, stats, hasDiffLines, diffView, softWrap, copied } = props;
  const canOpenFull = Boolean(tab.status !== "D" && data?.fullPath);

  return (
    <div className="center-viewer-bar">
      <div
        className="center-viewer-meta"
        onContextMenu={(e) => {
          if (!data?.fullPath) return;
          fileActions?.openContextMenu(e, { fileRef: data.fullPath, label: tab.title });
        }}
      >
        <FileDiff size={13.5} style={{ color: "var(--ink-3)", flexShrink: 0 }} />
        {tab.branch && (
          <span className="diff-branch-pill" title={tab.repoPath}>
            {tab.branch}
          </span>
        )}
        <span className="center-viewer-path" title={data?.fullPath || tab.relPath}>
          {tab.relPath}
        </span>
        <span className={`git-status-badge is-${tab.status === "C" ? "r" : tab.status.toLowerCase()}`}>{tab.status}</span>
        {tab.diffScope === "branch" && (
          <span className="diff-scope-pill">{L("相对主干", "vs main")}</span>
        )}
        {(stats.add > 0 || stats.del > 0) && (
          <span className="git-diff-stat">
            {stats.add > 0 && <span className="is-add">+{stats.add}</span>}
            {stats.del > 0 && <span className="is-del">-{stats.del}</span>}
          </span>
        )}
      </div>

      <div className="center-viewer-actions">
        {data && !data.isBinary && hasDiffLines && (
          <div className="seg seg-sm center-viewer-seg-wrap" role="group" aria-label={L("差异视图", "Diff view")}>
            <button
              type="button"
              aria-pressed={diffView === "unified"}
              className={`seg-btn${diffView === "unified" ? " is-active" : ""}`}
              onClick={() => props.onDiffViewChange("unified")}
              title={L("统一差异视图", "Unified diff view")}
            >
              Unified
            </button>
            <button
              type="button"
              aria-pressed={diffView === "side-by-side"}
              className={`seg-btn${diffView === "side-by-side" ? " is-active" : ""}`}
              onClick={() => props.onDiffViewChange("side-by-side")}
              title={L("左右并排对比", "Side-by-side comparison")}
            >
              Side-by-Side
            </button>
          </div>
        )}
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
        {props.findButton}
        {canOpenFull && data?.fullPath && (
          <DiffTabFileActionButtons fullPath={data.fullPath} onOpenFile={props.onOpenFile} />
        )}
        <button
          type="button"
          className="center-viewer-btn"
          onClick={() => props.onQuoteFile(`\`${tab.dirName || tab.repoName}/${tab.relPath}\``)}
          title={L("引用路径到对话输入框", "Quote path in composer")}
        >
          <MessageSquareQuote size={12.5} />
          <span>{L("引用", "Quote")}</span>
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
    </div>
  );
}

interface DiffTabBodyProps {
  loading: boolean;
  error: string | null;
  data: GitDiffResult | null;
  parsed: ReturnType<typeof parseUnifiedDiff>;
  sideBySideRows: SideBySideRow[];
  diffView: DiffViewMode;
  softWrap: boolean;
}

function DiffTabBody({
  loading,
  error,
  data,
  parsed,
  sideBySideRows,
  diffView,
  softWrap,
}: DiffTabBodyProps) {
  const { L } = useI18n();

  if (loading) {
    return <div className="md-file-modal-state">{L("正在读取更改…", "Loading changes…")}</div>;
  }
  if (error) {
    return (
      <div className="md-file-modal-state is-error">
        {L(`无法读取 diff：${error}`, `Failed to load diff: ${error}`)}
      </div>
    );
  }
  if (data?.isBinary) {
    return (
      <div className="md-file-modal-state">
        {L("二进制文件更改，不支持文本 diff 预览", "Binary file changed — text diff unavailable")}
      </div>
    );
  }
  if (parsed.length === 0) {
    return <div className="md-file-modal-state">{L("无文本内容差异", "No text differences")}</div>;
  }

  if (diffView === "side-by-side") {
    return (
      <div className={`git-diff-sbs${softWrap ? " is-wrap" : ""}`}>
        {sideBySideRows.map((row, i) =>
          row.kind === "meta" || row.kind === "hunk" ? (
            <div key={i} className={`git-diff-sbs-full ${row.kind === "hunk" ? "is-hunk" : "is-meta"}`}>
              {row.text || " "}
            </div>
          ) : (
            <Fragment key={i}>
              <div className={`git-diff-sbs-cell is-old ${sideBySideCellClass(row.old.kind)}`}>
                <span className="git-diff-ln">{row.old.lineNo}</span>
                <span className="git-diff-code">{row.old.text || " "}</span>
              </div>
              <div className={`git-diff-sbs-cell is-new ${sideBySideCellClass(row.new.kind)}`}>
                <span className="git-diff-ln">{row.new.lineNo}</span>
                <span className="git-diff-code">{row.new.text || " "}</span>
              </div>
            </Fragment>
          ),
        )}
        {data?.truncated && (
          <div className="md-file-truncated">
            {L("差异内容超过 256 KB，已截断显示", "Diff exceeds 256 KB and was truncated")}
          </div>
        )}
      </div>
    );
  }

  return (
    <div className={`git-diff-lines${softWrap ? " is-wrap" : ""}`}>
      {parsed.map((line, i) => (
        <div key={i} className={`git-diff-line is-${line.kind}`}>
          <span className="git-diff-ln">{line.oldLine}</span>
          <span className="git-diff-ln">{line.newLine}</span>
          <span className="git-diff-code">{line.text || " "}</span>
        </div>
      ))}
      {data?.truncated && (
        <div className="md-file-truncated">
          {L("差异内容超过 256 KB，已截断显示", "Diff exceeds 256 KB and was truncated")}
        </div>
      )}
    </div>
  );
}

export function DiffTabContent({
  topicId,
  tab,
  softWrap,
  onToggleWrap,
  onOpenFile,
  onQuoteFile,
}: DiffTabContentProps) {
  const { L } = useI18n();
  const viewerRef = useRef<HTMLDivElement>(null);
  const bodyRef = useRef<HTMLDivElement>(null);
  const [data, setData] = useState<GitDiffResult | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  const [diffView, setDiffView] = useState<DiffViewMode>("unified");

  useEffect(() => {
    let cancelled = false;
    setLoading(true);
    setError(null);
    setData(null);

    void api
      .getTopicGitDiff(topicId, tab.repoPath, tab.relPath, tab.diffScope ?? "working")
      .then((res) => {
        if (!cancelled) setData(res);
      })
      .catch((e) => {
        if (!cancelled) setError(e instanceof Error ? e.message : String(e));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [topicId, tab.repoPath, tab.relPath, tab.diffScope]);

  const parsed = useMemo(() => parseUnifiedDiff(data?.diff ?? ""), [data?.diff]);
  const sideBySideRows = useMemo(() => buildSideBySideRows(parsed), [parsed]);
  const stats = useMemo(() => {
    let add = 0;
    let del = 0;
    for (const line of parsed) {
      if (line.kind === "add") add += 1;
      else if (line.kind === "del") del += 1;
    }
    return { add, del };
  }, [parsed]);

  const handleCopyPath = () => {
    void navigator.clipboard?.writeText(tab.relPath);
    setCopied(true);
    window.setTimeout(() => setCopied(false), 1200);
  };

  const find = useViewerFind({
    enabled: Boolean(!loading && !error && data && !data.isBinary && parsed.length > 0),
    bodyRef,
    rootRef: viewerRef,
    scopeNotice: data?.truncated
      ? L(
          "仅查找当前已加载范围（差异超过 256 KB 已截断）",
          "Searching loaded range only (diff truncated at 256 KB)",
        )
      : null,
  });

  return (
    <div ref={viewerRef} className="center-viewer">
      <DiffTabToolbar
        tab={tab}
        data={data}
        stats={stats}
        hasDiffLines={parsed.length > 0}
        diffView={diffView}
        softWrap={softWrap}
        copied={copied}
        findButton={<ViewerFindButton find={find} label={L("查找更改内容", "Find in diff")} />}
        onDiffViewChange={setDiffView}
        onToggleWrap={onToggleWrap}
        onOpenFile={onOpenFile}
        onQuoteFile={onQuoteFile}
        onCopyPath={handleCopyPath}
      />
      {find.open && <ViewerFindBar find={find} />}
      <div ref={bodyRef} className="center-viewer-body">
        {find.fallbackOverlay}
        <DiffTabBody
          loading={loading}
          error={error}
          data={data}
          parsed={parsed}
          sideBySideRows={sideBySideRows}
          diffView={diffView}
          softWrap={softWrap}
        />
      </div>
    </div>
  );
}
