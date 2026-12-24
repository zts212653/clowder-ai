import { Search, X } from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import {
  api,
  type Locale,
  type WebSearchAPIItem,
  type WebSearchConfig,
  type WebSearchStatus,
  type WebSearchTestResult,
} from "../../lib/api";
import { tr, useI18n } from "../../lib/i18n";
import { usePointerReorder } from "../../lib/usePointerReorder";
import {
  getCustomVendors,
  maskSecret,
  WebSearchAddPane,
  WebSearchSidebar,
  WebSearchSourceDetailPane,
  WebSearchTestPane,
  type ResolvedSource,
} from "./WebSearchConfigPanes";
import "./WebSearchConfigModal.css";

export function normalizeSourceOrder(cfg: WebSearchConfig): string[] {
  const apiIds = (cfg.apis ?? []).map((a, idx) => a.id || `api:${a.vendor}-${idx + 1}`);
  const valid = new Set<string>(["codex", "context", "you", ...apiIds]);
  const defaults = ["codex", ...apiIds, "context", "you"];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const id of cfg.order ?? []) {
    if (valid.has(id) && !seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  for (const id of defaults) {
    if (!seen.has(id)) {
      seen.add(id);
      out.push(id);
    }
  }
  return out;
}

export function resolveWebSearchSources(
  cfg: WebSearchConfig,
  status: WebSearchStatus | null,
  locale?: Locale,
): ResolvedSource[] {
  const customVendors = getCustomVendors(locale);
  const apis = (cfg.apis ?? []).map((a, idx) => ({
    ...a,
    id: a.id || `api:${a.vendor}-${idx + 1}`,
  }));
  const apiById = new Map(apis.map((a) => [a.id!, a]));
  const order = normalizeSourceOrder({ ...cfg, apis });

  return order
    .map((id): ResolvedSource | null => {
      if (id === "codex") {
        const detected = Boolean(status?.codexDetected);
        return {
          id: "codex",
          vendor: "codex",
          name: tr("Codex 订阅", "Codex Subscription", locale),
          kind: tr("免 Key", "Keyless", locale),
          hint: tr(
            "复用本机 ~/.codex/auth.json 登录态（零 token 消耗、不扣模型额度）",
            "Reuses local ~/.codex/auth.json session (zero token usage, no quota cost)",
            locale,
          ),
          detail: detected
            ? status?.codexAccount || tr("已检测到本机登录态", "Local session detected", locale)
            : tr("未检测到 ~/.codex/auth.json", "~/.codex/auth.json not found", locale),
          detailOk: detected,
          enabled: cfg.codexEnabled,
          builtin: true,
        };
      }
      if (id === "context") {
        return {
          id: "context",
          vendor: "context",
          name: "Context.dev",
          kind: tr("兜底", "Fallback", locale),
          hint: tr(
            "免 Key 公共检索接口，高优先级源不可用时自动降级",
            "Keyless public search API; automatic fallback when higher-priority sources fail",
            locale,
          ),
          detail: tr("公共免 Key 接口", "Public keyless API", locale),
          detailOk: false,
          enabled: cfg.contextDevEnabled,
          builtin: true,
        };
      }
      if (id === "you") {
        return {
          id: "you",
          vendor: "you",
          name: "You.com",
          kind: tr("兜底", "Fallback", locale),
          hint: tr(
            "免 Key 免费网页摘要引擎，自动降级兜底",
            "Keyless free web snippet engine; automatic fallback",
            locale,
          ),
          detail: tr("免费摘要引擎", "Free snippet engine", locale),
          detailOk: false,
          enabled: cfg.youFreeEnabled,
          builtin: true,
        };
      }
      const item = apiById.get(id);
      if (!item) return null;
      const meta = customVendors.find((v) => v.vendor === item.vendor);
      const isURL = item.vendor === "searxng";
      const rawVal = isURL ? item.url || "" : item.key || "";
      return {
        id: item.id!,
        vendor: item.vendor,
        name: meta?.name || item.vendor,
        kind: meta?.kind || "API",
        hint: meta?.hint || tr("自定义搜索 API 源", "Custom search API source", locale),
        detail: rawVal ? (isURL ? rawVal : maskSecret(rawVal)) : tr("未填写凭证", "No credential set", locale),
        detailOk: Boolean(rawVal),
        enabled: !item.off,
        builtin: false,
        apiItem: item,
      };
    })
    .filter((x): x is ResolvedSource => x !== null);
}

function useWebSearchDragReorder(
  sources: ResolvedSource[],
  onCommitOrder: (order: string[]) => void,
) {
  const itemIds = useMemo(() => sources.map((s) => s.id), [sources]);
  return usePointerReorder({
    itemIds,
    rowSelector: "[data-ws-row-id]",
    lockedPrefixCount: 0,
    onCommit: onCommitOrder,
  });
}

function appendCustomSourceToConfig(
  config: WebSearchConfig,
  sources: ResolvedSource[],
  vendor: string,
  val: string,
  needsURL: boolean,
): { newId: string; nextConfig: WebSearchConfig } {
  const existingIds = new Set(sources.map((s) => s.id));
  let seq = 1;
  let newId = `api:${vendor}-${seq}`;
  while (existingIds.has(newId)) {
    seq++;
    newId = `api:${vendor}-${seq}`;
  }
  const newItem: WebSearchAPIItem = needsURL
    ? { id: newId, vendor, url: val, off: false }
    : { id: newId, vendor, key: val, off: false };
  const existingApis = (config.apis ?? []).map((a, idx) => ({
    ...a,
    id: a.id || `api:${a.vendor}-${idx + 1}`,
  }));
  const currentOrder = normalizeSourceOrder({ ...config, apis: existingApis });
  const fbIdx = currentOrder.findIndex((id) => id === "context" || id === "you");
  const nextOrder = [...currentOrder];
  if (fbIdx >= 0) nextOrder.splice(fbIdx, 0, newId);
  else nextOrder.push(newId);
  return { newId, nextConfig: { ...config, apis: [...existingApis, newItem], order: nextOrder } };
}

function useWebSearchMutations(
  config: WebSearchConfig,
  sources: ResolvedSource[],
  onSaveConfig: (next: WebSearchConfig) => Promise<void>,
  setView: (v: string) => void,
) {
  const { L, resolvedLocale } = useI18n();
  const customVendors = useMemo(() => getCustomVendors(resolvedLocale), [resolvedLocale]);
  const [newVendor, setNewVendor] = useState("searxng");
  const [newValue, setNewValue] = useState("");
  const [addError, setAddError] = useState<string | null>(null);

  const commitOrder = (nextOrder: string[]) => { void onSaveConfig({ ...config, order: nextOrder }); };

  const moveSource = (id: string, delta: number) => {
    const order = sources.map((s) => s.id);
    const idx = order.indexOf(id);
    const to = idx + delta;
    if (idx < 0 || to < 0 || to >= order.length) return;
    const next = [...order];
    const [moved] = next.splice(idx, 1);
    next.splice(to, 0, moved);
    commitOrder(next);
  };

  const handleToggleSource = (src: ResolvedSource) => {
    if (src.id === "codex") { void onSaveConfig({ ...config, codexEnabled: !config.codexEnabled }); return; }
    if (src.id === "context") { void onSaveConfig({ ...config, contextDevEnabled: !config.contextDevEnabled }); return; }
    if (src.id === "you") { void onSaveConfig({ ...config, youFreeEnabled: !config.youFreeEnabled }); return; }
    const nextApis = (config.apis ?? []).map((a, idx) => {
      const aid = a.id || `api:${a.vendor}-${idx + 1}`;
      return aid === src.id ? { ...a, id: aid, off: !a.off } : { ...a, id: aid };
    });
    void onSaveConfig({ ...config, apis: nextApis });
  };

  const handleSaveCustomCredential = (src: ResolvedSource, editDraft: string) => {
    if (src.builtin) return;
    const isURL = src.vendor === "searxng";
    const val = editDraft.trim();
    const nextApis = (config.apis ?? []).map((a, idx) => {
      const aid = a.id || `api:${a.vendor}-${idx + 1}`;
      if (aid !== src.id) return { ...a, id: aid };
      return isURL ? { ...a, id: aid, url: val } : { ...a, id: aid, key: val };
    });
    void onSaveConfig({ ...config, apis: nextApis });
  };

  const handleDeleteCustomSource = (src: ResolvedSource) => {
    if (src.builtin) return;
    const nextApis = (config.apis ?? [])
      .map((a, idx) => ({ ...a, id: a.id || `api:${a.vendor}-${idx + 1}` }))
      .filter((a) => a.id !== src.id);
    const nextOrder = normalizeSourceOrder(config).filter((id) => id !== src.id);
    setView("test");
    void onSaveConfig({ ...config, apis: nextApis, order: nextOrder });
  };

  const handleAddCustomSource = async () => {
    const meta = customVendors.find((v) => v.vendor === newVendor);
    const val = newValue.trim();
    if (!val) {
      setAddError(meta?.needsURL ? L("请填写实例 URL", "Please enter an instance URL") : L("请填写 API Key", "Please enter an API key"));
      return;
    }
    if (meta?.needsURL && !/^https?:\/\//i.test(val)) {
      setAddError(L("URL 需要以 http:// 或 https:// 开头", "URL must start with http:// or https://"));
      return;
    }
    setAddError(null);
    const { newId, nextConfig } = appendCustomSourceToConfig(config, sources, newVendor, val, Boolean(meta?.needsURL));
    setNewValue("");
    setView(newId);
    await onSaveConfig(nextConfig);
  };

  return {
    customVendors, newVendor, setNewVendor, newValue, setNewValue, addError, setAddError,
    commitOrder, moveSource, handleToggleSource, handleSaveCustomCredential,
    handleDeleteCustomSource, handleAddCustomSource,
  };
}

function useWebSearchTesting() {
  const { L } = useI18n();
  const [testQuery, setTestQuery] = useState("Go 1.24 release");
  const [testBusy, setTestBusy] = useState(false);
  const [testResult, setTestResult] = useState<WebSearchTestResult | null>(null);
  const [testError, setTestError] = useState<string | null>(null);
  const [singleTestBusy, setSingleTestBusy] = useState(false);
  const [singleTestRes, setSingleTestRes] = useState<{ id: string; ok: boolean; text: string } | null>(null);

  const handleRunChainTest = async () => {
    setTestBusy(true);
    setTestError(null);
    try {
      const res = await api.testWebSearch(testQuery.trim() || "Go 1.24 release", 3);
      setTestResult(res);
    } catch (e) {
      setTestResult(null);
      setTestError(e instanceof Error ? e.message : String(e));
    } finally {
      setTestBusy(false);
    }
  };

  const handleRunSingleTest = async (src: ResolvedSource) => {
    setSingleTestBusy(true);
    setSingleTestRes(null);
    try {
      const res = await api.testWebSearch(testQuery.trim() || "Go 1.24 release", 3, src.id);
      const topHit = res.results[0]?.title ? ` · ${res.results[0].title}` : "";
      setSingleTestRes({
        id: src.id,
        ok: true,
        text: L(
          `连通正常 · ${res.elapsedMs}ms · 返回 ${res.results.length} 条${topHit}`,
          `Connected · ${res.elapsedMs}ms · ${res.results.length} results${topHit}`,
        ),
      });
    } catch (e) {
      setSingleTestRes({ id: src.id, ok: false, text: e instanceof Error ? e.message : String(e) });
    } finally {
      setSingleTestBusy(false);
    }
  };

  return {
    testQuery,
    setTestQuery,
    testBusy,
    testResult,
    testError,
    singleTestBusy,
    singleTestRes,
    setSingleTestRes,
    handleRunChainTest,
    handleRunSingleTest,
  };
}

interface WebSearchConfigModalProps {
  open: boolean;
  status: WebSearchStatus | null;
  config: WebSearchConfig;
  saving: boolean;
  onSaveConfig: (next: WebSearchConfig) => Promise<void>;
  onClose: () => void;
}

function WebSearchModalHeader({
  primaryLabel,
  curCount,
  countChoices,
  saving,
  onChangeCount,
  onClose,
}: {
  primaryLabel: string;
  curCount: number;
  countChoices: number[];
  saving: boolean;
  onChangeCount: (n: number) => void;
  onClose: () => void;
}) {
  const { L } = useI18n();
  return (
    <div className="ws-modal-head">
      <div className="ws-modal-head-left">
        <Search size={15} className="ws-head-ic" />
        <span className="lib-modal-title">{L("Clowder Web Search 配置", "Clowder Web Search Settings")}</span>
        {primaryLabel ? (
          <span className="lib-tag is-green">{L(`主源 · ${primaryLabel}`, `Primary · ${primaryLabel}`)}</span>
        ) : (
          <span className="lib-tag is-warn">{L("未启用源", "No active source")}</span>
        )}
      </div>
      <div className="ws-modal-head-right">
        <span className="ws-count-label">{L("默认条数", "Default results")}</span>
        <div className="seg seg-sm ws-count-seg" role="radiogroup" aria-label={L("默认返回条数", "Default result count")}>
          {countChoices.map((n) => (
            <button
              key={n}
              type="button"
              role="radio"
              aria-checked={curCount === n}
              className={`seg-btn${curCount === n ? " is-active" : ""}`}
              disabled={saving}
              onClick={() => onChangeCount(n)}
            >
              {n}
            </button>
          ))}
        </div>
        <button type="button" className="lib-icon-btn" onClick={onClose} aria-label={L("关闭", "Close")}>
          <X size={15} />
        </button>
      </div>
    </div>
  );
}

function useWebSearchModalState({
  open, status, config, onSaveConfig, onClose,
}: Omit<WebSearchConfigModalProps, "saving">) {
  const { resolvedLocale } = useI18n();
  const [view, setView] = useState<string>("test");
  const [editDraft, setEditDraft] = useState("");
  const [showSecret, setShowSecret] = useState(false);

  const sources = useMemo(
    () => resolveWebSearchSources(config, status, resolvedLocale),
    [config, status, resolvedLocale],
  );
  const enabledSources = useMemo(() => sources.filter((s) => s.enabled), [sources]);
  const selectedSource = useMemo(
    () => (view !== "test" && view !== "add" ? sources.find((s) => s.id === view) ?? null : null),
    [sources, view],
  );

  const mutations = useWebSearchMutations(config, sources, onSaveConfig, setView);
  const testing = useWebSearchTesting();
  const drag = useWebSearchDragReorder(sources, mutations.commitOrder);

  useEffect(() => {
    setShowSecret(false);
    testing.setSingleTestRes(null);
    if (selectedSource && !selectedSource.builtin && selectedSource.apiItem) {
      const isURL = selectedSource.vendor === "searxng";
      setEditDraft(isURL ? selectedSource.apiItem.url || "" : selectedSource.apiItem.key || "");
    } else {
      setEditDraft("");
    }
  }, [selectedSource?.id]);

  useEffect(() => {
    if (view !== "test" && view !== "add" && !sources.some((s) => s.id === view)) setView("test");
  }, [sources, view]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") { e.preventDefault(); onClose(); }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  const baseCounts = [3, 5, 8, 10];
  const curCount = config.defaultCount || 5;
  const countChoices = baseCounts.includes(curCount)
    ? baseCounts
    : [...baseCounts, curCount].sort((a, b) => a - b);

  const primaryLabel = status?.ready ? status.activeBackend : "";
  const selectedIndex = selectedSource ? sources.findIndex((s) => s.id === selectedSource.id) : -1;
  const credDirty =
    selectedSource && !selectedSource.builtin && selectedSource.apiItem
      ? editDraft.trim() !==
        (selectedSource.vendor === "searxng"
          ? selectedSource.apiItem.url || ""
          : selectedSource.apiItem.key || "")
      : false;

  return {
    view, setView, editDraft, setEditDraft, showSecret, setShowSecret,
    sources, enabledSources, selectedSource, mutations, testing, drag,
    curCount, countChoices, primaryLabel, selectedIndex, credDirty,
  };
}

export function WebSearchConfigModal({
  open,
  status,
  config,
  saving,
  onSaveConfig,
  onClose,
}: WebSearchConfigModalProps) {
  const { L } = useI18n();
  const s = useWebSearchModalState({ open, status, config, onSaveConfig, onClose });

  if (!open) return null;

  return (
    <div className="lib-modal-scrim" onClick={onClose}>
      <div
        className="lib-modal ws-modal"
        role="dialog"
        aria-modal="true"
        aria-label={L("Clowder Web Search 配置", "Clowder Web Search Settings")}
        onClick={(e) => e.stopPropagation()}
      >
        <WebSearchModalHeader
          primaryLabel={s.primaryLabel}
          curCount={s.curCount}
          countChoices={s.countChoices}
          saving={saving}
          onChangeCount={(n) => {
            if (s.curCount !== n) void onSaveConfig({ ...config, defaultCount: n });
          }}
          onClose={onClose}
        />

        <div className="ws-sheet-body">
          <WebSearchSidebar
            view={s.view} setView={s.setView} sources={s.sources}
            listRef={s.drag.listRef} draggingId={s.drag.draggingId}
            dropTargetIndex={s.drag.dropTargetIndex} dragStateRef={s.drag.dragStateRef}
            onStartDrag={s.drag.handleStartDrag}
            onOpenAdd={() => { s.mutations.setAddError(null); s.setView("add"); }}
          />

          <div className="ws-main">
            {s.view === "test" && (
              <WebSearchTestPane
                enabledSources={s.enabledSources} primaryLabel={s.primaryLabel}
                testQuery={s.testing.testQuery} setTestQuery={s.testing.setTestQuery}
                testBusy={s.testing.testBusy} testError={s.testing.testError}
                testResult={s.testing.testResult} onRunTest={() => void s.testing.handleRunChainTest()}
              />
            )}

            {s.view === "add" && (
              <WebSearchAddPane
                customVendors={s.mutations.customVendors}
                newVendor={s.mutations.newVendor} setNewVendor={s.mutations.setNewVendor}
                newValue={s.mutations.newValue} setNewValue={s.mutations.setNewValue}
                addError={s.mutations.addError} setAddError={s.mutations.setAddError}
                saving={saving} onCancel={() => s.setView("test")}
                onAdd={() => void s.mutations.handleAddCustomSource()}
              />
            )}

            {s.selectedSource && (
              <WebSearchSourceDetailPane
                source={s.selectedSource} selectedIndex={s.selectedIndex} totalCount={s.sources.length}
                saving={saving} editDraft={s.editDraft} setEditDraft={s.setEditDraft}
                showSecret={s.showSecret} setShowSecret={s.setShowSecret} credDirty={s.credDirty}
                singleTestBusy={s.testing.singleTestBusy} singleTestRes={s.testing.singleTestRes}
                onToggle={s.mutations.handleToggleSource} onMove={s.mutations.moveSource}
                onSaveCredential={(src) => s.mutations.handleSaveCustomCredential(src, s.editDraft)}
                onDelete={s.mutations.handleDeleteCustomSource}
                onTestSingle={(src) => void s.testing.handleRunSingleTest(src)}
              />
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
