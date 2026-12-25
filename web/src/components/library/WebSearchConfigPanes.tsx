import {
  ArrowDown,
  ArrowUp,
  CheckCircle2,
  Eye,
  EyeOff,
  Globe,
  GripVertical,
  Plus,
  Search,
  Trash2,
} from "lucide-react";
import type { MutableRefObject, PointerEvent as ReactPointerEvent, RefObject } from "react";
import type { Locale, WebSearchAPIItem, WebSearchTestResult } from "../../lib/api";
import { tr, useI18n } from "../../lib/i18n";
import { AgentBrandIcon } from "./LibraryAgentIcons";

export interface VendorMeta {
  vendor: string;
  name: string;
  kind: string;
  hint: string;
  needsURL?: boolean;
  placeholder: string;
  monogram?: string;
}

export interface ResolvedSource {
  id: string;
  vendor: string;
  name: string;
  kind: string;
  hint: string;
  detail: string;
  detailOk: boolean;
  enabled: boolean;
  builtin: boolean;
  apiItem?: WebSearchAPIItem;
}

export function getCustomVendors(locale?: Locale): VendorMeta[] {
  return [
    {
      vendor: "searxng",
      name: "SearXNG",
      kind: tr("自建 URL", "Self-hosted URL", locale),
      hint: tr("自托管隐私元搜索引擎", "Self-hosted privacy metasearch engine", locale),
      needsURL: true,
      placeholder: "https://searx.example.com",
      monogram: "S",
    },
    {
      vendor: "tavily",
      name: "Tavily",
      kind: "API Key",
      hint: tr("面向 Agent 优化的结构化检索", "Structured search built for agents", locale),
      placeholder: "tvly-...",
      monogram: "T",
    },
    {
      vendor: "brave",
      name: "Brave Search",
      kind: "API Key",
      hint: tr("独立索引、低延迟网页检索", "Independent index, low-latency web search", locale),
      placeholder: "BSA...",
      monogram: "B",
    },
    {
      vendor: "exa",
      name: "Exa",
      kind: "API Key",
      hint: tr("语义神经搜索，适合技术文章", "Neural semantic search, great for technical docs", locale),
      placeholder: tr("输入 Exa API Key", "Enter Exa API Key", locale),
      monogram: "E",
    },
    {
      vendor: "jina",
      name: "Jina Search",
      kind: "API Key",
      hint: tr("原生返回干净 Markdown 正文", "Returns clean Markdown content natively", locale),
      placeholder: "jina_...",
      monogram: "J",
    },
  ];
}

export function maskSecret(v: string): string {
  const s = v.trim();
  if (s.length <= 8) return "••••••••";
  return `${s.slice(0, 4)}••••${s.slice(-4)}`;
}

function formatHostPath(rawUrl: string): string {
  try {
    const u = new URL(rawUrl);
    const p = u.pathname === "/" ? "" : u.pathname;
    const combined = u.host + p;
    return combined.length > 34 ? `${combined.slice(0, 32)}…` : combined;
  } catch {
    return rawUrl;
  }
}

export function SourceBadge({ vendor }: { vendor: string }) {
  if (vendor === "codex") {
    return (
      <span className="ws-badge is-brand">
        <AgentBrandIcon id="codex" name="Codex" size={16} />
      </span>
    );
  }
  const meta = getCustomVendors().find((v) => v.vendor === vendor);
  if (meta?.monogram) {
    return <span className="ws-badge">{meta.monogram}</span>;
  }
  return (
    <span className="ws-badge">
      <Globe size={13} />
    </span>
  );
}

interface WebSearchSidebarProps {
  view: string;
  setView: (v: string) => void;
  sources: ResolvedSource[];
  listRef: RefObject<HTMLDivElement | null>;
  draggingId: string | null;
  dropTargetIndex: number | null;
  dragStateRef: MutableRefObject<{ id: string; fromIndex: number; toIndex: number } | null>;
  onStartDrag: (e: ReactPointerEvent, id: string, idx: number) => void;
  onOpenAdd: () => void;
}

export function WebSearchSidebar({
  view,
  setView,
  sources,
  listRef,
  draggingId,
  dropTargetIndex,
  dragStateRef,
  onStartDrag,
  onOpenAdd,
}: WebSearchSidebarProps) {
  const { L } = useI18n();
  return (
    <aside className="ws-nav">
      <div className="ws-nav-top">
        <button
          type="button"
          className={`ws-nav-item${view === "test" ? " is-active" : ""}`}
          onClick={() => setView("test")}
        >
          <span className="ws-badge"><Search size={12} /></span>
          <div className="ws-nav-txt">
            <span className="ws-nav-name">{L("全链路现场试搜", "Live Chain Test")}</span>
            <span className="ws-nav-sub">{L("实时验证降级命中与耗时", "Verify fallback routing & latency")}</span>
          </div>
        </button>
      </div>

      <div className="ws-nav-list" ref={listRef}>
        <div className="ws-nav-kicker">
          <span>{L("搜索源 · 拖把手调序", "Sources · Drag to reorder")}</span>
          <span>{sources.length}</span>
        </div>
        {sources.map((src, idx) => {
          const isDragging = draggingId === src.id;
          const showInsertBefore =
            draggingId !== null &&
            dropTargetIndex === idx &&
            dragStateRef.current !== null &&
            dragStateRef.current.fromIndex > idx;
          const showInsertAfter =
            draggingId !== null &&
            dropTargetIndex === idx &&
            dragStateRef.current !== null &&
            dragStateRef.current.fromIndex < idx;

          return (
            <div
              key={src.id}
              data-ws-row-id={src.id}
              className={`ws-nav-row${view === src.id ? " is-active" : ""}${!src.enabled ? " is-off" : ""}${isDragging ? " is-dragging" : ""}${showInsertBefore ? " is-drop-before" : ""}${showInsertAfter ? " is-drop-after" : ""}`}
              onClick={() => setView(src.id)}
            >
              <span
                className="ws-drag-handle"
                role="button"
                tabIndex={-1}
                title={L("按住拖动调整优先级", "Drag to reorder priority")}
                aria-label={L(`拖动调整 ${src.name} 顺序`, `Drag to reorder ${src.name}`)}
                onPointerDown={(e) => onStartDrag(e, src.id, idx)}
                onClick={(e) => e.stopPropagation()}
              >
                <GripVertical size={13} />
              </span>
              <span className="ws-nav-idx">{String(idx + 1).padStart(2, "0")}</span>
              <SourceBadge vendor={src.vendor} />
              <div className="ws-nav-txt">
                <span className="ws-nav-name">{src.name}</span>
                <span className={`ws-nav-sub${src.detailOk ? " is-ok" : ""}`}>{src.detail}</span>
              </div>
              <span className={`ws-nav-dot${src.enabled ? "" : " is-off"}`} />
            </div>
          );
        })}
      </div>

      <div className="ws-nav-foot">
        <button
          type="button"
          className={`ws-nav-add${view === "add" ? " is-active" : ""}`}
          onClick={onOpenAdd}
        >
          <Plus size={13} />
          <span>{L("添加搜索源", "Add Source")}</span>
        </button>
      </div>
    </aside>
  );
}

interface WebSearchTestPaneProps {
  enabledSources: ResolvedSource[];
  primaryLabel: string;
  testQuery: string;
  setTestQuery: (q: string) => void;
  testBusy: boolean;
  testError: string | null;
  testResult: WebSearchTestResult | null;
  onRunTest: () => void;
}

export function WebSearchTestPane({
  enabledSources,
  primaryLabel,
  testQuery,
  setTestQuery,
  testBusy,
  testError,
  testResult,
  onRunTest,
}: WebSearchTestPaneProps) {
  const { L } = useI18n();
  return (
    <>
      <div className="ws-pane-head">
        <span className="ws-pane-title">{L("全链路现场试搜", "Live Chain Test")}</span>
        {enabledSources.length > 0 ? (
          <span className="lib-tag is-green">
            {L(`首跳：${primaryLabel || enabledSources[0].name}`, `First hop: ${primaryLabel || enabledSources[0].name}`)}
          </span>
        ) : (
          <span className="lib-tag is-warn">{L("无启用源", "No active source")}</span>
        )}
      </div>
      <div className="ws-chain-line">
        {L("调用顺序：", "Fallback chain: ")}
        {enabledSources.length > 0
          ? enabledSources.map((s) => s.name).join(" → ")
          : L("暂无启用的搜索引擎", "No search engines enabled")}
      </div>

      <div className="ws-test-bar">
        <input
          className="lib-input"
          style={{ flex: 1 }}
          value={testQuery}
          onChange={(e) => setTestQuery(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !testBusy) onRunTest();
          }}
          placeholder={L("输入关键词测试整条降级链路…", "Enter a query to test the fallback chain…")}
        />
        <button type="button" className="btn primary btn-sm" disabled={testBusy} onClick={onRunTest}>
          {testBusy ? L("搜索中…", "Searching…") : L("测试搜索", "Run Test")}
        </button>
      </div>

      {testError && (
        <div className="lib-warn-box" style={{ color: "var(--danger)" }}>{testError}</div>
      )}

      {testResult ? (
        <div className="ws-flat-results">
          <div className="ws-flat-meta">
            <span>
              {L("命中 ", "Matched ")}
              <b>{testResult.source}</b>
              {L(
                ` · ${testResult.elapsedMs}ms · 返回 ${testResult.results.length} 条`,
                ` · ${testResult.elapsedMs}ms · ${testResult.results.length} results`,
              )}
            </span>
          </div>
          {testResult.results.map((hit, idx) => (
            <a key={idx} href={hit.url} target="_blank" rel="noreferrer" className="ws-flat-hit">
              <span className="ws-flat-left">
                <span className="ws-flat-idx">{idx + 1}</span>
                <span className="ws-flat-title">{hit.title}</span>
              </span>
              <span className="ws-flat-host">{formatHostPath(hit.url)}</span>
            </a>
          ))}
        </div>
      ) : (
        !testError && (
          <div className="ws-empty-hint">
            {L(
              "点击「测试搜索」或按回车，实时验证当前降级顺序、命中引擎与响应耗时。",
              "Click “Run Test” or press Enter to verify fallback order, matched engine, and latency.",
            )}
          </div>
        )
      )}
    </>
  );
}

interface WebSearchAddPaneProps {
  customVendors: VendorMeta[];
  newVendor: string;
  setNewVendor: (v: string) => void;
  newValue: string;
  setNewValue: (v: string) => void;
  addError: string | null;
  setAddError: (v: string | null) => void;
  saving: boolean;
  onCancel: () => void;
  onAdd: () => void;
}

export function WebSearchAddPane({
  customVendors,
  newVendor,
  setNewVendor,
  newValue,
  setNewValue,
  addError,
  setAddError,
  saving,
  onCancel,
  onAdd,
}: WebSearchAddPaneProps) {
  const { L } = useI18n();
  const chosenAddVendor = customVendors.find((v) => v.vendor === newVendor) ?? customVendors[0];

  return (
    <>
      <div className="ws-pane-head">
        <span className="ws-pane-title">{L("添加新搜索源", "Add Search Source")}</span>
        <span className="lib-aside">{L("支持自建 SearXNG 与多厂商 API", "Supports self-hosted SearXNG & third-party APIs")}</span>
      </div>

      <div className="ws-vendor-grid">
        {customVendors.map((v) => (
          <button
            key={v.vendor}
            type="button"
            className={`ws-vendor-pick${newVendor === v.vendor ? " is-sel" : ""}`}
            onClick={() => {
              setNewVendor(v.vendor);
              setAddError(null);
            }}
          >
            <div className="ws-vendor-pick-top">
              <span className="ws-badge">{v.monogram}</span>
              <b>{v.name}</b>
            </div>
            <span>{v.hint}</span>
          </button>
        ))}
      </div>

      <div className="lib-field">
        <label>
          {chosenAddVendor.needsURL
            ? L(`${chosenAddVendor.name} 实例地址（URL）`, `${chosenAddVendor.name} Instance URL`)
            : `${chosenAddVendor.name} API Key`}
        </label>
        <input
          className="lib-input is-mono-input"
          value={newValue}
          onChange={(e) => {
            setNewValue(e.target.value);
            if (addError) setAddError(null);
          }}
          onKeyDown={(e) => {
            if (e.key === "Enter" && !saving) onAdd();
          }}
          placeholder={chosenAddVendor.placeholder}
          autoFocus
        />
      </div>

      {addError && <div className="lib-warn-box" style={{ color: "var(--danger)" }}>{addError}</div>}

      <div className="ws-pane-foot">
        <span className="lib-aside">
          {L("添加后自动排在免 Key 兜底之前，可随时拖动调序", "Placed before keyless fallbacks automatically; drag anytime to reorder")}
        </span>
        <div className="ws-pane-foot-acts">
          <button type="button" className="btn ghost btn-sm" onClick={onCancel}>
            {L("取消", "Cancel")}
          </button>
          <button type="button" className="btn primary btn-sm" disabled={saving} onClick={onAdd}>
            {L("添加到队列", "Add to Chain")}
          </button>
        </div>
      </div>
    </>
  );
}

interface WebSearchSourceDetailPaneProps {
  source: ResolvedSource;
  selectedIndex: number;
  totalCount: number;
  saving: boolean;
  editDraft: string;
  setEditDraft: (v: string) => void;
  showSecret: boolean;
  setShowSecret: (fn: (v: boolean) => boolean) => void;
  credDirty: boolean;
  singleTestBusy: boolean;
  singleTestRes: { id: string; ok: boolean; text: string } | null;
  onToggle: (src: ResolvedSource) => void;
  onMove: (id: string, delta: number) => void;
  onSaveCredential: (src: ResolvedSource) => void;
  onDelete: (src: ResolvedSource) => void;
  onTestSingle: (src: ResolvedSource) => void;
}

function WebSearchSourceCredentialField({
  source: selectedSource,
  editDraft,
  setEditDraft,
  showSecret,
  setShowSecret,
  credDirty,
  saving,
  onSaveCredential,
}: {
  source: ResolvedSource;
  editDraft: string;
  setEditDraft: (v: string) => void;
  showSecret: boolean;
  setShowSecret: (fn: (v: boolean) => boolean) => void;
  credDirty: boolean;
  saving: boolean;
  onSaveCredential: (src: ResolvedSource) => void;
}) {
  const { L } = useI18n();
  if (selectedSource.builtin) {
    return (
      <div className="ws-kv-row">
        <span className="ws-kv-label">{L("运行状态", "Status")}</span>
        <span
          className="ws-kv-val"
          style={{ color: selectedSource.detailOk ? "var(--green)" : "var(--ink-3)" }}
        >
          {selectedSource.detail}
        </span>
      </div>
    );
  }
  return (
    <div className="lib-field" style={{ marginTop: 2 }}>
      <label>{selectedSource.vendor === "searxng" ? L("实例地址（URL）", "Instance URL") : "API Key"}</label>
      <div className="ws-secret-row">
        <input
          className="lib-input is-mono-input"
          style={{ flex: 1 }}
          type={selectedSource.vendor === "searxng" || showSecret ? "text" : "password"}
          value={editDraft}
          onChange={(e) => setEditDraft(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter" && credDirty && !saving) onSaveCredential(selectedSource);
          }}
        />
        {selectedSource.vendor !== "searxng" && (
          <button
            type="button"
            className="lib-icon-btn"
            title={showSecret ? L("隐藏 Key", "Hide key") : L("显示 Key", "Show key")}
            onClick={() => setShowSecret((v) => !v)}
          >
            {showSecret ? <EyeOff size={14} /> : <Eye size={14} />}
          </button>
        )}
        {credDirty && (
          <button
            type="button"
            className="btn primary btn-sm"
            disabled={saving}
            onClick={() => onSaveCredential(selectedSource)}
          >
            {L("保存", "Save")}
          </button>
        )}
      </div>
    </div>
  );
}

function WebSearchSourcePriorityRow({
  sourceId, selectedIndex, totalCount, saving, onMove,
}: {
  sourceId: string;
  selectedIndex: number;
  totalCount: number;
  saving: boolean;
  onMove: (id: string, delta: number) => void;
}) {
  const { L } = useI18n();
  return (
    <div className="ws-kv-row">
      <span className="ws-kv-label">
        {L("降级优先级（当前第 ", "Fallback priority (position ")}
        <b>{selectedIndex + 1}</b>
        {L(" 顺位）", ")")}
      </span>
      <div className="ws-kv-acts">
        <button
          type="button" className="btn btn-sm"
          disabled={saving || selectedIndex <= 0}
          onClick={() => onMove(sourceId, -1)}
        >
          <ArrowUp size={12} />
          <span>{L("提前", "Move Up")}</span>
        </button>
        <button
          type="button" className="btn btn-sm"
          disabled={saving || selectedIndex >= totalCount - 1}
          onClick={() => onMove(sourceId, 1)}
        >
          <ArrowDown size={12} />
          <span>{L("靠后", "Move Down")}</span>
        </button>
      </div>
    </div>
  );
}

function WebSearchSourceDetailFooter({
  source: selectedSource, saving, singleTestBusy, credDirty, onDelete, onTestSingle,
}: {
  source: ResolvedSource;
  saving: boolean;
  singleTestBusy: boolean;
  credDirty: boolean;
  onDelete: (src: ResolvedSource) => void;
  onTestSingle: (src: ResolvedSource) => void;
}) {
  const { L } = useI18n();
  return (
    <div className="ws-pane-foot">
      {selectedSource.builtin ? (
        <span className="lib-aside">
          {L("内置免 Key 源 · 可随时开关或拖动调序", "Built-in keyless source · Toggle or drag to reorder anytime")}
        </span>
      ) : (
        <button
          type="button" className="btn danger-ghost btn-sm"
          disabled={saving} onClick={() => onDelete(selectedSource)}
        >
          <Trash2 size={13} />
          <span>{L("移除此搜索源", "Remove Source")}</span>
        </button>
      )}
      <button
        type="button" className="btn btn-sm"
        disabled={singleTestBusy || credDirty}
        title={
          credDirty
            ? L("请先保存凭证修改", "Save credential changes first")
            : L("仅向此源发一次测试请求", "Send a single test query to this source")
        }
        onClick={() => onTestSingle(selectedSource)}
      >
        {singleTestBusy ? L("测试中…", "Testing…") : L("测试此源连通性", "Test Connection")}
      </button>
    </div>
  );
}

export function WebSearchSourceDetailPane({
  source: selectedSource,
  selectedIndex,
  totalCount,
  saving,
  editDraft,
  setEditDraft,
  showSecret,
  setShowSecret,
  credDirty,
  singleTestBusy,
  singleTestRes,
  onToggle,
  onMove,
  onSaveCredential,
  onDelete,
  onTestSingle,
}: WebSearchSourceDetailPaneProps) {
  const { L } = useI18n();
  return (
    <>
      <div className="ws-pane-head">
        <div className="ws-pane-title">
          <SourceBadge vendor={selectedSource.vendor} />
          <span>{selectedSource.name}</span>
          <span className="lib-tag">{selectedSource.kind}</span>
        </div>
        <button
          type="button"
          role="switch"
          aria-checked={selectedSource.enabled}
          aria-label={L(`开关 ${selectedSource.name}`, `Toggle ${selectedSource.name}`)}
          className={`toggle-switch lib-switch${selectedSource.enabled ? " is-on" : ""}`}
          disabled={saving}
          onClick={() => onToggle(selectedSource)}
        />
      </div>
      <div className="ws-chain-line">{selectedSource.hint}</div>

      <WebSearchSourcePriorityRow
        sourceId={selectedSource.id} selectedIndex={selectedIndex} totalCount={totalCount}
        saving={saving} onMove={onMove}
      />

      <WebSearchSourceCredentialField
        source={selectedSource} editDraft={editDraft} setEditDraft={setEditDraft}
        showSecret={showSecret} setShowSecret={setShowSecret} credDirty={credDirty}
        saving={saving} onSaveCredential={onSaveCredential}
      />

      {singleTestRes && singleTestRes.id === selectedSource.id && (
        <div className={`ws-single-res${singleTestRes.ok ? " is-ok" : " is-err"}`}>
          {singleTestRes.ok && <CheckCircle2 size={14} style={{ flexShrink: 0 }} />}
          <span>{singleTestRes.text}</span>
        </div>
      )}

      <WebSearchSourceDetailFooter
        source={selectedSource} saving={saving} singleTestBusy={singleTestBusy}
        credDirty={credDirty} onDelete={onDelete} onTestSingle={onTestSingle}
      />
    </>
  );
}
