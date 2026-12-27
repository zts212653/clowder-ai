import { ChevronLeft, ExternalLink, FileText, Globe, Quote, Trash2 } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { ApiError, api, type CompanionCapture, type CompanionSnapshot } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { RefreshSpinner } from "../../ui/WorkingIndicator";
import { formatRelativeTime } from "./companionUtils";
import "./CompanionReadsTab.css";

export function useCompanionReads(args: {
  active: boolean;
  snapshot: CompanionSnapshot;
  onSnapshotChange: (next: CompanionSnapshot) => void;
}) {
  const { active, snapshot, onSnapshotChange } = args;
  const [captures, setCaptures] = useState<CompanionCapture[]>([]);
  const [loading, setLoading] = useState(false);
  const [localOnlyBlocked, setLocalOnlyBlocked] = useState(false);
  const [loadError, setLoadError] = useState("");
  const [selectedReadId, setSelectedReadId] = useState<string | null>(null);
  const [addingRead, setAddingRead] = useState(false);

  const reload = useCallback(async () => {
    setLoading(true);
    setLoadError("");
    try {
      const res = await api.listCompanionCaptures(undefined, 100);
      setCaptures(res.captures ?? []);
      setLocalOnlyBlocked(false);
    } catch (e) {
      if (e instanceof ApiError && e.status === 403) {
        setLocalOnlyBlocked(true);
        setCaptures([]);
      } else {
        setLoadError(e instanceof Error ? e.message : String(e));
      }
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!active) return;
    void reload();
  }, [active, snapshot.pendingCaptures, snapshot.organizing, snapshot.config.lastOrganizedAt, reload]);

  const handleCreateRead = async (input: { url?: string; note?: string }) => {
    const res = await api.createCompanionCapture(input);
    setCaptures((prev) => [res.capture, ...prev.filter((item) => item.id !== res.capture.id)]);
    if (!res.deduplicated) {
      onSnapshotChange({ ...snapshot, pendingCaptures: (snapshot.pendingCaptures ?? 0) + 1 });
    }
  };

  const handleDeleteRead = async (id: string) => {
    const target = captures.find((item) => item.id === id);
    setLoadError("");
    try {
      await api.deleteCompanionCapture(id);
      setCaptures((prev) => prev.filter((item) => item.id !== id));
      if (selectedReadId === id) setSelectedReadId(null);
      if (target && target.status !== "digested") {
        onSnapshotChange({ ...snapshot, pendingCaptures: Math.max(0, (snapshot.pendingCaptures ?? 0) - 1) });
      }
    } catch (e) {
      setLoadError(e instanceof Error ? e.message : String(e));
      throw e;
    }
  };

  const selectedRead = selectedReadId ? captures.find((item) => item.id === selectedReadId) ?? null : null;

  return {
    captures,
    loading,
    localOnlyBlocked,
    loadError,
    selectedRead,
    setSelectedReadId,
    addingRead,
    setAddingRead,
    handleCreateRead,
    handleDeleteRead,
  };
}

type ReadFilter = "pending" | "digested";

function extractDomain(rawURL?: string): string {
  if (!rawURL) return "";
  try {
    return new URL(rawURL).hostname.replace(/^www\./, "");
  } catch {
    return "";
  }
}

function isSafeHttpURL(rawURL?: string): boolean {
  if (!rawURL) return false;
  try {
    const u = new URL(rawURL);
    return u.protocol === "http:" || u.protocol === "https:";
  } catch {
    return false;
  }
}

function formatReadSource(source: string, L: (zh: string, en: string) => string): string {
  switch (source) {
    case "browser-ext":
      return L("Chrome 扩展", "Browser extension");
    case "browser-embedded":
      return L("内置浏览器", "Built-in browser");
    case "cli":
      return L("终端 CLI", "CLI");
    default:
      return L("手动记入", "Manual");
  }
}

function formatReadKind(kind: CompanionCapture["kind"], L: (zh: string, en: string) => string): string {
  switch (kind) {
    case "selection":
      return L("划选", "Highlight");
    case "note":
      return L("随手记", "Note");
    default:
      return L("整页", "Page");
  }
}

function ReadKindIcon({ kind }: { kind: CompanionCapture["kind"] }) {
  if (kind === "selection") {
    return (
      <span className="comp-read-ico is-sel" aria-hidden="true">
        <Quote size={11} />
      </span>
    );
  }
  if (kind === "note") {
    return (
      <span className="comp-read-ico is-note" aria-hidden="true">
        <FileText size={11} />
      </span>
    );
  }
  return (
    <span className="comp-read-ico" aria-hidden="true">
      <Globe size={11} />
    </span>
  );
}

function QuickReadForm({
  onCancel,
  onSubmit,
}: {
  onCancel: () => void;
  onSubmit: (input: { url?: string; note?: string }) => Promise<void>;
}) {
  const { L } = useI18n();
  const [text, setText] = useState("");
  const [saving, setSaving] = useState(false);
  const [err, setErr] = useState("");

  const handleSave = async () => {
    const trimmed = text.trim();
    if (!trimmed || saving) return;
    setErr("");
    setSaving(true);
    try {
      const firstSpace = trimmed.search(/\s/);
      const head = firstSpace > 0 ? trimmed.slice(0, firstSpace) : trimmed;
      const tail = firstSpace > 0 ? trimmed.slice(firstSpace).trim() : "";
      const payload = /^https?:\/\//i.test(head)
        ? { url: head, note: tail || undefined }
        : { note: trimmed };
      await onSubmit(payload);
      setText("");
      onCancel();
    } catch (e) {
      setErr(e instanceof Error ? e.message : String(e));
    } finally {
      setSaving(false);
    }
  };

  return (
    <div className="comp-quick-loop">
      <input
        className="comp-input"
        autoFocus
        value={text}
        placeholder={L(
          "贴一条链接或随手记一句（回车收进见闻）…",
          "Paste a URL or jot a quick note (Enter to save)…",
        )}
        onChange={(e) => setText(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === "Enter" && !e.nativeEvent.isComposing) {
            e.preventDefault();
            void handleSave();
          } else if (e.key === "Escape") {
            onCancel();
          }
        }}
      />
      {err && <div className="comp-read-form-err" role="alert">{err}</div>}
      <div style={{ display: "flex", justifyContent: "flex-end", gap: 4 }}>
        <button type="button" className="comp-tiny-btn" onClick={onCancel}>
          {L("取消", "Cancel")}
        </button>
        <button
          type="button"
          className="comp-tiny-btn is-primary"
          disabled={!text.trim() || saving}
          onClick={() => void handleSave()}
        >
          {saving ? L("保存中…", "Saving…") : L("收进见闻", "Save")}
        </button>
      </div>
    </div>
  );
}

export interface CompanionReadsTabProps {
  captures: CompanionCapture[];
  loading: boolean;
  localOnlyBlocked: boolean;
  loadError: string;
  organizing: boolean;
  canOrganize: boolean;
  addingRead: boolean;
  onSetAddingRead: (next: boolean) => void;
  onSelectRead: (id: string) => void;
  onCreateRead: (input: { url?: string; note?: string }) => Promise<void>;
  onDeleteRead: (id: string) => Promise<void>;
  onOrganizeNow: () => void;
}

export function CompanionReadsTab(props: CompanionReadsTabProps) {
  const {
    captures,
    loading,
    localOnlyBlocked,
    loadError,
    organizing,
    canOrganize,
    addingRead,
    onSetAddingRead,
    onSelectRead,
    onCreateRead,
    onDeleteRead,
    onOrganizeNow,
  } = props;
  const { L, resolvedLocale } = useI18n();
  const [filter, setFilter] = useState<ReadFilter | null>(null);

  const pendingItems = captures.filter((c) => c.status !== "digested");
  const digestedItems = captures.filter((c) => c.status === "digested");
  const effectiveFilter: ReadFilter =
    filter ?? (pendingItems.length === 0 && digestedItems.length > 0 ? "digested" : "pending");
  const visibleItems = effectiveFilter === "pending" ? pendingItems : digestedItems;

  if (localOnlyBlocked) {
    return (
      <div className="comp-body">
        <div className="comp-empty-note">
          {L(
            "见闻内容仅保存在本机，请在桌面端查看或删改。",
            "Saved clips stay strictly on your local computer. Open the desktop app to inspect or delete them.",
          )}
        </div>
      </div>
    );
  }

  return (
    <>
      <div className="comp-read-bar">
        <div className="comp-read-pills" role="tablist" aria-label={L("筛选见闻状态", "Filter clip status")}>
          <button
            type="button"
            role="tab"
            aria-selected={effectiveFilter === "pending"}
            className={`comp-read-pill${effectiveFilter === "pending" ? " is-active" : ""}`}
            onClick={() => setFilter("pending")}
          >
            <span>{L("待消化", "Pending")}</span>
            <span className="comp-read-pill-cnt">{pendingItems.length}</span>
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={effectiveFilter === "digested"}
            className={`comp-read-pill${effectiveFilter === "digested" ? " is-active" : ""}`}
            onClick={() => setFilter("digested")}
          >
            <span>{L("已消化", "Digested")}</span>
            <span className="comp-read-pill-cnt">{digestedItems.length}</span>
          </button>
        </div>
        {pendingItems.length > 0 && canOrganize && (
          <button
            type="button"
            className="comp-tiny-btn is-accent"
            disabled={organizing}
            onClick={onOrganizeNow}
          >
            {organizing && <RefreshSpinner active size={11} />}
            <span>{organizing ? L("消化中…", "Digesting…") : L("立即消化", "Digest now")}</span>
          </button>
        )}
      </div>

      <div className="comp-body">
        {addingRead && (
          <QuickReadForm
            onCancel={() => onSetAddingRead(false)}
            onSubmit={async (input) => {
              await onCreateRead(input);
              setFilter("pending");
            }}
          />
        )}
        {loadError && !loading && (
          <div className="comp-empty-note" role="alert">{loadError}</div>
        )}
        {loading && captures.length === 0 && (
          <div className="comp-empty-note">{L("正在加载见闻…", "Loading clips…")}</div>
        )}
        {!loading && !loadError && visibleItems.length === 0 && (
          <div className="comp-empty-note">
            {captures.length === 0
              ? L(
                  "还没有见闻记录。在 Chrome 右键网页或选中段落收进见闻，也可以点右上角 + 随手记一条。",
                  "No clips yet. Right-click a page or highlight in Chrome to save it here, or click + above to jot one down.",
                )
              : effectiveFilter === "pending"
                ? L("当前没有待消化见闻，收进来的内容都已安静归档。", "No pending clips — everything has been quietly digested.")
                : L("还没有已消化的历史见闻。", "No digested clips yet.")}
          </div>
        )}
        {visibleItems.map((c) => {
          const domain = extractDomain(c.url);
          const title = c.title || c.note || c.url || formatReadKind(c.kind, L);
          const showNotePreview = Boolean(c.note && c.title);
          const preview = showNotePreview
            ? L(`附言：${c.note}`, `Note: ${c.note}`)
            : (c.selection || c.excerpt || (c.url && c.url !== title ? c.url : ""));
          return (
            <div key={c.id} className="comp-read-row">
              <button
                type="button"
                className="comp-read-row-btn"
                onClick={() => onSelectRead(c.id)}
              >
                <ReadKindIcon kind={c.kind} />
                <div className="comp-read-main">
                  <div className="comp-read-top">
                    <span className="comp-read-title">{title}</span>
                    <span className="comp-read-time">{formatRelativeTime(c.createdAt, resolvedLocale)}</span>
                  </div>
                  {preview && (
                    <div className={`comp-read-preview${showNotePreview ? " is-note" : ""}`}>
                      {preview}
                    </div>
                  )}
                  <div className="comp-read-meta">
                    <span className={`comp-read-tag${c.status === "digested" ? " is-digested" : ""}`}>
                      {c.status === "digested" ? L("已消化", "Digested") : formatReadKind(c.kind, L)}
                    </span>
                    <span>{domain || formatReadSource(c.source, L)}</span>
                  </div>
                </div>
              </button>
              <button
                type="button"
                className="comp-read-del"
                title={L("删除此条见闻", "Delete clip")}
                aria-label={L("删除此条见闻", "Delete clip")}
                onClick={() => { void onDeleteRead(c.id).catch(() => {}); }}
              >
                <Trash2 size={13} />
              </button>
            </div>
          );
        })}
      </div>
    </>
  );
}

export function CompanionReadDetail({
  capture,
  onBack,
  onDelete,
}: {
  capture: CompanionCapture;
  onBack: () => void;
  onDelete: (id: string) => Promise<void>;
}) {
  const { L, resolvedLocale } = useI18n();
  const [deleting, setDeleting] = useState(false);
  const [deleteErr, setDeleteErr] = useState("");
  const domain = extractDomain(capture.url);
  const safeURL = isSafeHttpURL(capture.url) ? capture.url : undefined;
  const headerTitle = capture.title || capture.url || "";
  const isStandaloneNote = !headerTitle && !capture.selection && !capture.excerpt;

  const handleDelete = async () => {
    if (deleting) return;
    setDeleteErr("");
    setDeleting(true);
    try {
      await onDelete(capture.id);
    } catch (e) {
      setDeleteErr(e instanceof Error ? e.message : String(e));
    } finally {
      setDeleting(false);
    }
  };

  return (
    <div className="comp-subpage">
      <div className="comp-sub-head">
        <button type="button" className="comp-back-btn" onClick={onBack}>
          <ChevronLeft size={15} />
          <span>{L("见闻", "Clips")}</span>
          <span style={{ color: "var(--ink-3)" }}>/</span>
          <span>{formatReadKind(capture.kind, L)}</span>
        </button>
        <span className={`comp-read-tag${capture.status === "digested" ? " is-digested" : ""}`}>
          {capture.status === "digested" ? L("已消化", "Digested") : L("待消化", "Pending")}
        </span>
      </div>
      <div className="comp-read-detail-body">
        {headerTitle && <div className="comp-read-detail-title">{headerTitle}</div>}
        <div className="comp-read-meta" style={headerTitle ? { marginTop: -6 } : undefined}>
          <span>{formatReadSource(capture.source, L)}</span>
          <span>·</span>
          <span>{formatRelativeTime(capture.createdAt, resolvedLocale)}</span>
          {domain && (
            <>
              <span>·</span>
              <span>{domain}</span>
            </>
          )}
        </div>
        {capture.note && (
          <div>
            {!isStandaloneNote && <div className="comp-read-detail-label">{L("你的附言", "Your note")}</div>}
            <div className="comp-read-detail-block">{capture.note}</div>
          </div>
        )}
        {capture.selection && (
          <div>
            <div className="comp-read-detail-label">{L("选中段落", "Highlighted passage")}</div>
            <div className="comp-read-detail-block is-muted">{capture.selection}</div>
          </div>
        )}
        {!capture.selection && capture.excerpt && (
          <div>
            <div className="comp-read-detail-label">{L("正文摘录（仅作参考）", "Page excerpt (reference only)")}</div>
            <div className="comp-read-detail-block is-muted">{capture.excerpt}</div>
          </div>
        )}
        {deleteErr && <div className="comp-read-form-err" role="alert">{deleteErr}</div>}
        <div className="comp-read-detail-actions">
          {safeURL && (
            <a className="comp-read-link" href={safeURL} target="_blank" rel="noopener noreferrer">
              <ExternalLink size={12} />
              <span>{L("打开原链接", "Open link")}</span>
            </a>
          )}
          <button
            type="button"
            className="comp-read-del-btn"
            disabled={deleting}
            onClick={() => void handleDelete()}
          >
            <Trash2 size={12} />
            <span>{deleting ? L("删除中…", "Deleting…") : L("删除", "Delete")}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
