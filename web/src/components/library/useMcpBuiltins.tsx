import { useCallback, useEffect, useState, type SetStateAction } from "react";
import {
  api,
  type Agent,
  type BrowserOpenResult,
  type BrowserStatus,
  type LibraryTargetInfo,
  type LibraryViewData,
  type MemoryConfig,
  type WebSearchConfig,
  type WebSearchStatus,
} from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { fetchCached, getCached, setCached, VIEW_CACHE_KEYS } from "../../lib/viewCache";
import { AgentAvatar, AVATAR_SIZE } from "../../ui/AgentAvatar";
import { errorText, memorySummary } from "../../lib/memoryViewUtils";
import type { BrowserUninstallState } from "./BrowserMcpModals";
import {
  detectClientBrowserHint,
  formatBrowserUninstallNotice,
  type LibraryNotice,
  type RunLibraryMutation,
} from "./helpers";
import { updateFieldOverride } from "./libraryDrafts";

function toWebSearchDraft(st: WebSearchStatus | null): WebSearchConfig {
  if (st?.config) {
    return {
      defaultCount: st.config.defaultCount || 5,
      codexEnabled: st.config.codexEnabled,
      contextDevEnabled: st.config.contextDevEnabled,
      youFreeEnabled: st.config.youFreeEnabled,
      apis: st.config.apis ?? [],
      order: st.config.order,
    };
  }
  return {
    defaultCount: 5,
    codexEnabled: true,
    contextDevEnabled: true,
    youFreeEnabled: true,
    apis: [],
    order: ["codex", "context", "you"],
  };
}

interface CommonBuiltinHookArgs {
  setBusy: (busy: boolean) => void;
  setNotice: (notice: LibraryNotice | null) => void;
  applyView: (v: LibraryViewData) => void;
}

function useGuideClipboard() {
  const [guideCopiedKey, setGuideCopiedKey] = useState<"url" | "dir" | null>(null);
  const copyGuideText = useCallback(async (text: string, key: "url" | "dir") => {
    if (!text) return;
    try {
      await navigator.clipboard.writeText(text);
    } catch {
      // Clipboard API may be unavailable in non-secure contexts; backend pbcopy/clip handles fallback
    }
    setGuideCopiedKey(key);
    window.setTimeout(() => {
      setGuideCopiedKey((curr) => (curr === key ? null : curr));
    }, 1800);
  }, []);
  return { guideCopiedKey, copyGuideText };
}

function serverIdleMin(st: BrowserStatus | null): string {
  return String(Math.round((st?.config?.idleTimeoutSec ?? 180) / 60));
}

function serverMaxTabs(st: BrowserStatus | null): string {
  return String(st?.config?.maxTabsPerSession ?? 6);
}

function useBrowserStatusPolling(browserGuideOpen: boolean) {
  const cachedBrowserStatus = getCached<BrowserStatus>(VIEW_CACHE_KEYS.browserStatus) ?? null;
  const [browserStatus, setBrowserStatus] = useState<BrowserStatus | null>(cachedBrowserStatus);
  const [idleMinOverride, setIdleMinOverride] = useState<string | null>(null);
  const [maxTabsOverride, setMaxTabsOverride] = useState<string | null>(null);

  const baseIdleMin = serverIdleMin(browserStatus);
  const baseMaxTabs = serverMaxTabs(browserStatus);
  const idleMinDraft = idleMinOverride ?? baseIdleMin;
  const maxTabsDraft = maxTabsOverride ?? baseMaxTabs;

  const setIdleMinDraft = useCallback(
    (next: SetStateAction<string>) => {
      setIdleMinOverride((prev) => updateFieldOverride(baseIdleMin, prev, next));
    },
    [baseIdleMin],
  );

  const setMaxTabsDraft = useCallback(
    (next: SetStateAction<string>) => {
      setMaxTabsOverride((prev) => updateFieldOverride(baseMaxTabs, prev, next));
    },
    [baseMaxTabs],
  );

  useEffect(() => {
    setIdleMinOverride((prev) => (prev === baseIdleMin ? null : prev));
  }, [baseIdleMin]);

  useEffect(() => {
    setMaxTabsOverride((prev) => (prev === baseMaxTabs ? null : prev));
  }, [baseMaxTabs]);

  const refreshBrowserStatus = useCallback(async () => {
    try {
      const st = await fetchCached(VIEW_CACHE_KEYS.browserStatus, () => api.getBrowserStatus());
      setBrowserStatus(st);
    } catch {
      // ignore transient status poll error
    }
  }, []);

  useEffect(() => {
    if (browserStatus) setCached(VIEW_CACHE_KEYS.browserStatus, browserStatus);
  }, [browserStatus]);

  useEffect(() => {
    void refreshBrowserStatus();
    const id = window.setInterval(() => void refreshBrowserStatus(), browserGuideOpen ? 1500 : 5000);
    return () => window.clearInterval(id);
  }, [browserGuideOpen, refreshBrowserStatus]);

  return { browserStatus, setBrowserStatus, idleMinDraft, setIdleMinDraft, maxTabsDraft, setMaxTabsDraft };
}

export function useBrowserMcpState({ setBusy, setNotice, applyView }: CommonBuiltinHookArgs) {
  const { L } = useI18n();
  const [browserOpen, setBrowserOpen] = useState(false);
  const [browserGuideOpen, setBrowserGuideOpen] = useState(false);
  const [browserOpenResult, setBrowserOpenResult] = useState<BrowserOpenResult | null>(null);
  const [selectedBrowserId, setSelectedBrowserId] = useState("");
  const { guideCopiedKey, copyGuideText } = useGuideClipboard();
  const [browserUninstallModal, setBrowserUninstallModal] = useState<BrowserUninstallState | null>(null);
  const {
    browserStatus, setBrowserStatus, idleMinDraft, setIdleMinDraft, maxTabsDraft, setMaxTabsDraft,
  } = useBrowserStatusPolling(browserGuideOpen);

  const syncSelectedBrowser = (status: BrowserStatus, openResult?: BrowserOpenResult | null) => {
    if (openResult?.browserId) setSelectedBrowserId(openResult.browserId);
    else if (!selectedBrowserId && status.detectedBrowsers?.[0]?.id) setSelectedBrowserId(status.detectedBrowsers[0].id);
  };

  const handleAddBuiltInBrowser = async () => {
    setBusy(true);
    setNotice(null);
    try {
      const hasEmbedded = Boolean(
        browserStatus?.embeddedConnected ||
          browserStatus?.browsers?.some((b) => b.kind === "embedded"),
      );
      const res = await api.enableBrowserMCP(!hasEmbedded, {
        browserId: selectedBrowserId || undefined,
        browserHint: detectClientBrowserHint(),
      });
      applyView(res.view);
      setBrowserStatus(res.status);
      setBrowserOpenResult(res.openResult ?? null);
      syncSelectedBrowser(res.status, res.openResult);
      if (res.status.connected || res.status.embeddedConnected) {
        const embeddedNow = Boolean(
          res.status.embeddedConnected ||
            res.status.browsers?.some((b) => b.kind === "embedded"),
        );
        setNotice({
          kind: "ok",
          text: embeddedNow
            ? L(
                "已启用 Clowder Browser（桌面内置浏览器开箱可用）并同步配置",
                "Enabled Clowder Browser (built-in browser ready) and synced its configuration",
              )
            : L("已启用 Clowder Browser 并同步配置", "Enabled Clowder Browser and synced its configuration"),
        });
      } else {
        setBrowserGuideOpen(true);
      }
    } catch (e) {
      setNotice({ kind: "err", text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  };

  const handleOpenBrowserGuide = async () => {
    setBrowserGuideOpen(true);
    try {
      const res = await api.openBrowserChrome({
        revealFolder: true,
        activateOnFallback: false,
        browserId: selectedBrowserId || undefined,
        browserHint: detectClientBrowserHint(),
      });
      setBrowserStatus(res.status);
      setBrowserOpenResult(res.openResult ?? null);
      syncSelectedBrowser(res.status, res.openResult);
    } catch {
      // Guide modal still gives manual URL, copy button and folder reveal
    }
  };

  const handleConfirmUninstallBrowser = async () => {
    if (!browserUninstallModal) return;
    const opts = browserUninstallModal;
    setBrowserUninstallModal(null);
    setBusy(true);
    setNotice(null);
    try {
      const res = await api.uninstallBrowserMCP({
        ...opts,
        browserId: selectedBrowserId || undefined,
        browserHint: detectClientBrowserHint(),
      });
      applyView(res.view);
      setBrowserStatus(res.status);
      setBrowserOpen(false);
      setBrowserGuideOpen(false);
      setNotice(
        formatBrowserUninstallNotice(
          {
            closedTabs: res.closedTabs,
            folderRemoved: res.folderRemoved,
            folderRemoveError: res.folderRemoveError,
            extensionDir: res.status?.extensionDir,
          },
          opts,
          L,
        ),
      );
    } catch (e) {
      setNotice({ kind: "err", text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  };

  return {
    browserStatus, setBrowserStatus, browserOpen, setBrowserOpen,
    idleMinDraft, setIdleMinDraft, maxTabsDraft, setMaxTabsDraft,
    browserGuideOpen, setBrowserGuideOpen, browserOpenResult, setBrowserOpenResult,
    selectedBrowserId, setSelectedBrowserId, guideCopiedKey, copyGuideText,
    browserUninstallModal, setBrowserUninstallModal,
    handleAddBuiltInBrowser, handleOpenBrowserGuide, handleConfirmUninstallBrowser,
  };
}

export function useWebSearchMcpState({ setBusy, setNotice, applyView }: CommonBuiltinHookArgs) {
  const { L } = useI18n();
  const cachedWebSearchStatus = getCached<WebSearchStatus>(VIEW_CACHE_KEYS.webSearchStatus) ?? null;
  const [webSearchStatus, setWebSearchStatus] = useState<WebSearchStatus | null>(cachedWebSearchStatus);
  const [webSearchOpen, setWebSearchOpen] = useState(false);
  const [optimisticDraft, setOptimisticDraft] = useState<WebSearchConfig | null>(null);
  const [webSearchSaving, setWebSearchSaving] = useState(false);
  const webSearchDraft = optimisticDraft ?? toWebSearchDraft(webSearchStatus);

  const refreshWebSearchStatus = useCallback(async () => {
    try {
      const st = await fetchCached(VIEW_CACHE_KEYS.webSearchStatus, () => api.getWebSearchStatus());
      setWebSearchStatus(st);
    } catch {
      // ignore transient status poll error
    }
  }, []);

  useEffect(() => {
    if (webSearchStatus) setCached(VIEW_CACHE_KEYS.webSearchStatus, webSearchStatus);
  }, [webSearchStatus]);

  useEffect(() => {
    void refreshWebSearchStatus();
  }, [refreshWebSearchStatus]);

  const handleEnableBuiltInWebSearch = async () => {
    setBusy(true);
    setNotice(null);
    try {
      const res = await api.enableWebSearchMCP();
      applyView(res.view);
      setWebSearchStatus(res.status);
      setNotice({
        kind: "ok",
        text: L(
          `已启用 Clowder Web Search（主源：${res.status.activeBackend || "免 Key"}）并同步配置`,
          `Enabled Clowder Web Search (primary: ${res.status.activeBackend || "Keyless"}) and synced its configuration`,
        ),
      });
    } catch (e) {
      setNotice({ kind: "err", text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  };

  const handleUninstallBuiltInWebSearch = async () => {
    setBusy(true);
    setNotice(null);
    try {
      const res = await api.uninstallWebSearchMCP(false);
      applyView(res.view);
      setWebSearchStatus(res.status);
      setWebSearchOpen(false);
      setNotice({
        kind: "ok",
        text: L(
          "已卸载 Clowder Web Search 并从所有 Agent 配置撤回",
          "Uninstalled Clowder Web Search and removed it from all agents",
        ),
      });
    } catch (e) {
      setNotice({ kind: "err", text: e instanceof Error ? e.message : String(e) });
    } finally {
      setBusy(false);
    }
  };

  const handleSaveWebSearchConfig = async (next: WebSearchConfig) => {
    setOptimisticDraft(next);
    setWebSearchSaving(true);
    try {
      const st = await api.updateWebSearchConfig(next);
      setWebSearchStatus(st);
    } catch (e) {
      setNotice({ kind: "err", text: e instanceof Error ? e.message : String(e) });
    } finally {
      setOptimisticDraft(null);
      setWebSearchSaving(false);
    }
  };

  return {
    webSearchStatus,
    webSearchOpen,
    setWebSearchOpen,
    webSearchDraft,
    webSearchSaving,
    handleEnableBuiltInWebSearch,
    handleUninstallBuiltInWebSearch,
    handleSaveWebSearchConfig,
  };
}

interface UseMemoryMcpArgs {
  data: LibraryViewData;
  agents: Agent[];
  mcpTargets: LibraryTargetInfo[];
  busy: boolean;
  runMutation: RunLibraryMutation;
  onOpenMemorySettings: () => void;
}

function buildMemoryMcpBadges(
  memoryConfig: MemoryConfig | undefined,
  memoryError: string,
  memoryIssue: { error: string } | undefined,
  memoryServer: LibraryViewData["mcp"][number] | undefined,
  summaryStatus: ReturnType<typeof memorySummary>,
  L: ReturnType<typeof useI18n>["L"],
) {
  const memoryDot = (
    <span
      className={`lib-browser-dot${
        memoryError || memoryIssue || summaryStatus.state === "unavailable"
          ? " is-warn"
          : memoryConfig && !memoryServer?.disabled
            ? " is-on"
            : ""
      }`}
    />
  );

  const memoryTags = (
    <>
      <span className="lib-tag">
        {memoryConfig && L("本机可用 · ", "Local · ")}
        {memoryIssue
          ? L("部分同步失败", "Sync incomplete")
          : !memoryServer
            ? L("外部未添加", "Not added")
            : memoryServer.disabled
              ? L("外部已停用", "External sharing off")
              : L("外部已同步", "Synced externally")}
      </span>
      <span className="lib-tag lib-memory-tag">
        {summaryStatus.agent && <AgentAvatar agent={summaryStatus.agent} size={AVATAR_SIZE.chip} />}
        {memoryError ? L("记忆状态异常", "Status unavailable") : summaryStatus.label}
      </span>
    </>
  );

  return { memoryDot, memoryTags };
}

export function useMemoryMcpState({
  data,
  agents,
  mcpTargets,
  busy,
  runMutation,
  onOpenMemorySettings,
}: UseMemoryMcpArgs) {
  const { L } = useI18n();
  const [memoryConfig, setMemoryConfig] = useState<MemoryConfig>();
  const [memoryError, setMemoryError] = useState("");
  const [memoryRetry, setMemoryRetry] = useState(0);
  const [memoryGuide, setMemoryGuide] = useState<"builtin" | "library">();

  useEffect(() => {
    let active = true;
    setMemoryError("");
    setMemoryConfig(undefined);
    void api.getMemoryStatus().then(
      (res) => { if (active) setMemoryConfig(res.config); },
      (err) => { if (active) setMemoryError(errorText(err)); },
    );
    return () => { active = false; };
  }, [memoryRetry]);

  const memoryServer = data.mcp.find((m) => m.name === "clowder-memory");
  const summaryStatus = memorySummary(memoryConfig, agents);
  const memoryIssue = data.problems?.find(
    (p) =>
      p.kind === "mcp" &&
      mcpTargets.some(
        (t) =>
          (memoryServer?.allAgents || memoryServer?.agents.includes(t.id)) &&
          !memoryServer.pausedAgents?.includes(t.id) &&
          (p.scope === t.id || p.item === t.mcpPath),
      ),
  );
  const { memoryDot, memoryTags } = buildMemoryMcpBadges(
    memoryConfig, memoryError, memoryIssue, memoryServer, summaryStatus, L,
  );

  const memoryHint = (where: "library" | "builtin") => {
    if ((memoryGuide ?? (memoryServer ? "library" : "builtin")) !== where) return null;
    const issue = memoryIssue?.error || memoryError;
    if (!issue && (!memoryGuide || memoryServer?.disabled || !memoryServer || !memoryConfig || summaryStatus.agent)) {
      return null;
    }
    return (
      <div className="lib-memory-hint" role="status">
        <span>
          {issue ||
            (summaryStatus.state === "unavailable"
              ? summaryStatus.label
              : L("自动摘要尚未开启，猫猫不会自动从对话中提炼记忆。", "Auto summary is off. Conversations won’t be summarized."))}
        </span>
        {issue ? (
          <button
            className="btn btn-sm"
            disabled={busy}
            onClick={() => (memoryIssue ? void runMutation(() => api.syncLibrary()) : setMemoryRetry((n) => n + 1))}
          >
            {L("重试", "Retry")}
          </button>
        ) : (
          <button className="btn btn-sm" onClick={onOpenMemorySettings}>
            {L("设置自动摘要", "Set up auto summary")}
          </button>
        )}
      </div>
    );
  };

  const toggleBuiltInMemory = async (enable: boolean) => {
    const res = await runMutation(
      () => api.setMemoryMCP(enable),
      enable
        ? L("已添加 Clowder Memory", "Added Clowder Memory")
        : L("已卸载外部 MCP，本机记忆仍可用", "External MCP removed. Local memory remains available."),
    );
    if (res) setMemoryGuide(enable ? "builtin" : undefined);
  };

  return {
    memoryServer,
    memoryDot,
    memoryTags,
    memoryHint,
    setMemoryGuide,
    toggleBuiltInMemory,
  };
}

export function useArtifactsMcpState(
  data: LibraryViewData,
  mcpTargets: LibraryTargetInfo[],
  runMutation: RunLibraryMutation,
) {
  const { L } = useI18n();
  const artifacts = data.mcp.find((m) => m.name === "clowder-artifacts");
  const hasCLI = mcpTargets.some((t) => t.installed);
  const magpieActive = data.mcp.some((m) => m.name === "magpie-artifacts" && !m.disabled);
  const assigned = mcpTargets.filter((t) => t.installed && (artifacts?.allAgents || artifacts?.agents?.includes(t.id)));
  const syncIssue =
    data.problems?.find((p) => p.kind === "mcp" && assigned.some((t) => t.id === p.scope || t.mcpPath === p.item)) ??
    (assigned.some((t) => !t.appliedMcp?.includes("clowder-artifacts"))
      ? { error: L("部分 CLI 尚未同步", "Some CLIs have not synced yet") }
      : undefined);
  const artifactStatus = artifacts?.disabled
    ? L("已暂停", "Paused")
    : syncIssue
      ? L("部分同步失败", "Sync incomplete")
      : artifacts && !artifacts.allAgents && !artifacts.agents?.length
        ? L("未分配", "Unassigned")
        : assigned.length
          ? L("外部已同步", "Synced externally")
          : artifacts
            ? L("已分配的 CLI 不可用", "Assigned CLIs unavailable")
            : "";
  const artifactDot = (
    <span
      className={`lib-browser-dot${
        artifacts?.disabled || !hasCLI || (artifacts && !assigned.length) ? "" : syncIssue ? " is-warn" : " is-on"
      }`}
    />
  );
  const toggleArtifacts = (enabled: boolean) =>
    runMutation(
      () => api.setArtifactsMCP(enabled),
      enabled
        ? L("已添加 Clowder Artifacts", "Added Clowder Artifacts")
        : L("已卸载外部 MCP，作品全部保留", "External MCP removed. All works kept."),
    );
  const locateMagpie = () => {
    const row = document.getElementById("lib-magpie-artifacts");
    row?.scrollIntoView({ block: "center" });
    row?.querySelector<HTMLButtonElement>('[role="switch"]')?.focus({ preventScroll: true });
    row?.animate([{ background: "var(--blue-tint)" }, { background: "transparent" }], 1800);
  };

  return {
    artifacts,
    hasCLI,
    magpieActive,
    assigned,
    syncIssue,
    artifactStatus,
    artifactDot,
    toggleArtifacts,
    locateMagpie,
  };
}
