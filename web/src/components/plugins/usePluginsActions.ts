import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from "react";
import { syncActivePlugins } from "../../lib/activePlugins";
import {
  api,
  ApiError,
  type DiscoveredPlugin,
  type DiscoverSourceStatus,
  type PluginDiscoverResponse,
  type PluginInfo,
  type PluginUpdateCheckItem,
  type PluginUpdateResult,
} from "../../lib/api";
import { captureDesktopPluginSourceAuth, supportsDesktopPluginAuth } from "../../lib/desktopBridge";
import { useI18n } from "../../lib/i18n";
import { mergeDiscoverRefresh, readDiscoverCache, writeDiscoverCache } from "../../lib/pluginDiscoverCache";
import {
  availablePluginIds,
  checkNotice,
  discoverInstallNotice,
  shouldApplyPluginRevision,
  updateNotice,
  type DiscoverInstallBatch,
} from "../../lib/pluginUpdates";

export type PluginNotice = { kind: "ok" | "err"; text: string; target?: string };

async function tryRecoverPluginSourceAuth(err: unknown): Promise<"recovered" | "cancelled" | "none"> {
  if (!(err instanceof ApiError) || err.data?.authRequired !== true) {
    return "none";
  }
  if (err.data.canBrowserAuth !== true || !supportsDesktopPluginAuth()) {
    return "none";
  }
  const pluginId = typeof err.data.pluginId === "string" ? err.data.pluginId : "";
  const sourceId = typeof err.data.sourceId === "string" ? err.data.sourceId : "";
  if (!sourceId) {
    return "none";
  }
  const authRes = await captureDesktopPluginSourceAuth(pluginId, sourceId);
  if (authRes.ok) return "recovered";
  if (authRes.cancelled) return "cancelled";
  return "none";
}

async function runWithPluginSourceAuthRetry<T>(fn: () => Promise<T>): Promise<T> {
  try {
    return await fn();
  } catch (err) {
    const state = await tryRecoverPluginSourceAuth(err);
    if (state === "recovered") {
      return await fn();
    }
    throw err;
  }
}

export interface UsePluginsActionsArgs {
  view: "installed" | "discover";
  onNotice: (notice: PluginNotice | null) => void;
  onChanged?: () => void;
  onAfterInstall?: (firstInstalledId?: string) => void;
  onAfterRemove?: (removedId: string) => void;
}

interface UseDiscoverInstallArgs {
  mountedRef: RefObject<boolean>;
  applyPlugins: (list: PluginInfo[], revision?: number) => void;
  clearInstalledUpdates: (installed: PluginInfo[]) => void;
  onNotice: (notice: PluginNotice | null) => void;
  onChanged?: () => void;
}

function useDiscoverInstall({
  mountedRef,
  applyPlugins,
  clearInstalledUpdates,
  onNotice,
  onChanged,
}: UseDiscoverInstallArgs) {
  const { L } = useI18n();
  const [installingDiscover, setInstallingDiscover] = useState<ReadonlyMap<string, string>>(() => new Map());
  const inFlightRef = useRef<Map<string, string>>(new Map());
  const batchRef = useRef<Omit<DiscoverInstallBatch, "pending">>({ succeeded: [], failed: [] });

  const handleInstallDiscovered = useCallback(
    async (item: DiscoveredPlugin) => {
      const key = `${item.repo}:${item.id}`;
      const inFlight = inFlightRef.current;
      if (inFlight.has(key)) return;
      for (const id of inFlight.values()) {
        if (id === item.id) return;
      }
      if (inFlight.size === 0) {
        batchRef.current = { succeeded: [], failed: [] };
        onNotice(null);
      }
      inFlight.set(key, item.id);
      setInstallingDiscover(new Map(inFlight));
      try {
        const res = await runWithPluginSourceAuthRetry(() =>
          api.installPlugin({
            source: item.source,
            subpath: item.subpath || undefined,
            only: [item.id],
          }),
        );
        applyPlugins(res.plugins ?? [], res.revision);
        if (mountedRef.current) clearInstalledUpdates(res.installed);
        batchRef.current.succeeded.push({ name: item.name, version: item.version });
        onChanged?.();
      } catch (err) {
        const error = err instanceof Error ? err.message : L("安装失败", "Installation failed");
        batchRef.current.failed.push({ name: item.name, error });
      } finally {
        inFlight.delete(key);
        if (mountedRef.current) {
          setInstallingDiscover(new Map(inFlight));
          onNotice(discoverInstallNotice({ ...batchRef.current, pending: inFlight.size }, L));
        }
      }
    },
    [L, applyPlugins, clearInstalledUpdates, mountedRef, onChanged, onNotice],
  );

  return { installingDiscover, handleInstallDiscovered };
}

function applyUpdateResults(
  prev: Record<string, PluginUpdateCheckItem>,
  results: PluginUpdateResult[],
  plugins: PluginInfo[],
): Record<string, PluginUpdateCheckItem> {
  const next = { ...prev };
  for (const r of results) {
    if (r.status === "failed") {
      next[r.id] = {
        ...(prev[r.id] ?? {
          checkable: true,
          sourceType: plugins.find((p) => p.id === r.id)?.sourceType ?? "",
          changeType: r.changeType ?? "none",
          updateAvailable: false,
        }),
        id: r.id,
        currentVersion: r.currentVersion,
        error: r.error,
      };
    } else {
      delete next[r.id];
    }
  }
  return next;
}

function usePluginCatalogLoaders(
  view: "installed" | "discover",
  applyPlugins: (list: PluginInfo[], revision?: number) => void,
  onNotice: (notice: PluginNotice | null) => void,
) {
  const { L } = useI18n();
  const [pluginsDir, setPluginsDir] = useState("");
  const [loading, setLoading] = useState(true);
  const [discoverData, setDiscoverData] = useState<PluginDiscoverResponse | null>(() => readDiscoverCache());
  const [discoverLoading, setDiscoverLoading] = useState(false);
  const [discoverRefreshing, setDiscoverRefreshing] = useState(false);
  const [discoverError, setDiscoverError] = useState<string | null>(null);
  const listSeqRef = useRef(0);
  const discoverSeqRef = useRef(0);
  const prefetchedRef = useRef(false);

  const loadList = useCallback(async () => {
    const seq = ++listSeqRef.current;
    setLoading(true);
    try {
      const res = await api.listPlugins();
      if (seq !== listSeqRef.current) return;
      applyPlugins(res.plugins ?? [], res.revision);
      setPluginsDir(res.dir ?? "");
    } catch (e) {
      if (seq === listSeqRef.current) {
        onNotice({ kind: "err", text: e instanceof Error ? e.message : L("加载插件列表失败", "Failed to load plugins") });
      }
    } finally {
      if (seq === listSeqRef.current) setLoading(false);
    }
  }, [L, applyPlugins, onNotice]);

  const loadDiscover = useCallback(
    async (opts?: { refresh?: boolean; direct?: boolean; silent?: boolean }) => {
      const seq = ++discoverSeqRef.current;
      const silent = Boolean(opts?.silent);
      setDiscoverRefreshing(true);
      setDiscoverError(null);
      if (!silent) setDiscoverLoading(true);
      let swrPending = false;
      try {
        const res = await api.discoverPlugins({ refresh: opts?.refresh, direct: opts?.direct });
        if (seq !== discoverSeqRef.current) return;
        writeDiscoverCache(res);
        setDiscoverData((prev) => mergeDiscoverRefresh(prev, res));
        // Stale-while-revalidate: server returned expired cache immediately while refreshing in background.
        if (res.stale && !res.error && !opts?.refresh && !opts?.direct) {
          swrPending = true;
          void api
            .discoverPlugins({ refresh: true })
            .then((fresh) => {
              if (seq !== discoverSeqRef.current) return;
              writeDiscoverCache(fresh);
              setDiscoverData((prev) => mergeDiscoverRefresh(prev, fresh));
            })
            .catch((err) => {
              if (seq === discoverSeqRef.current) {
                setDiscoverError(
                  err instanceof Error ? err.message : L("后台刷新插件目录失败", "Background refresh failed"),
                );
              }
            })
            .finally(() => {
              if (seq === discoverSeqRef.current) {
                setDiscoverRefreshing(false);
              }
            });
        }
      } catch (e) {
        if (seq === discoverSeqRef.current) {
          const msg = e instanceof Error ? e.message : L("扫描插件源失败", "Failed to scan plugin sources");
          setDiscoverError(msg);
        }
      } finally {
        if (seq === discoverSeqRef.current) {
          if (!silent) setDiscoverLoading(false);
          if (!swrPending) setDiscoverRefreshing(false);
        }
      }
    },
    [L],
  );

  useEffect(() => {
    void loadList();
  }, [loadList]);

  // Quietly warm the Discover list as soon as the Plugins settings tab opens.
  useEffect(() => {
    if (prefetchedRef.current) return;
    prefetchedRef.current = true;
    void loadDiscover({ silent: Boolean(readDiscoverCache()) });
  }, [loadDiscover]);

  useEffect(() => {
    if (view === "discover" && !discoverData && !discoverLoading && !discoverRefreshing && !discoverError) {
      void loadDiscover();
    }
  }, [view, discoverData, discoverLoading, discoverRefreshing, discoverError, loadDiscover]);

  return { pluginsDir, loading, discoverData, discoverLoading, discoverRefreshing, discoverError, loadDiscover };
}

interface UsePluginUpdateActionsArgs {
  applyPlugins: (list: PluginInfo[], revision?: number) => void;
  setUpdates: Dispatch<SetStateAction<Record<string, PluginUpdateCheckItem>>>;
  updatableIds: string[];
  onNotice: (notice: PluginNotice | null) => void;
  onChanged?: () => void;
}

function usePluginUpdateActions({
  applyPlugins,
  setUpdates,
  updatableIds,
  onNotice,
  onChanged,
}: UsePluginUpdateActionsArgs) {
  const { L } = useI18n();
  const [checking, setChecking] = useState(false);
  const [updatingId, setUpdatingId] = useState<string | null>(null);
  const updateBusy = checking || updatingId !== null;

  const handleRefreshInstalled = useCallback(
    async (id?: string) => {
      if (updateBusy) return;
      setChecking(true);
      onNotice(null);
      try {
        if (!id) {
          const reloaded = await api.reloadPlugins();
          applyPlugins(reloaded.plugins ?? [], reloaded.revision);
          setUpdates({});
          if (!reloaded.plugins?.length) return;
        }
        const { updates: items } = await api.checkPluginUpdates(id);
        setUpdates((prev) => {
          const next: Record<string, PluginUpdateCheckItem> = id ? { ...prev } : {};
          for (const item of items) next[item.id] = item;
          return next;
        });
        if (items.length) onNotice(checkNotice(items, L));
      } catch (err) {
        onNotice({ kind: "err", target: id, text: err instanceof Error ? err.message : L("检查更新失败", "Update check failed") });
      } finally {
        setChecking(false);
      }
    },
    [L, applyPlugins, onNotice, setUpdates, updateBusy],
  );

  const handleUpdate = useCallback(
    async (id?: string) => {
      if (updateBusy) return;
      setUpdatingId(id ?? "__all__");
      onNotice(null);
      try {
        const res = id
          ? await runWithPluginSourceAuthRetry(() => api.updatePlugin(id))
          : await api.updateAllPlugins(updatableIds);
        applyPlugins(res.plugins, res.revision);
        const results = "result" in res ? [res.result] : res.results;
        setUpdates((prev) => applyUpdateResults(prev, results, res.plugins));
        onNotice(updateNotice(results, L));
        if (results.some((r) => r.status === "updated")) onChanged?.();
      } catch (err) {
        onNotice({ kind: "err", target: id, text: err instanceof Error ? err.message : L("更新失败", "Update failed") });
      } finally {
        setUpdatingId(null);
      }
    },
    [L, applyPlugins, onChanged, onNotice, setUpdates, updatableIds, updateBusy],
  );

  return { checking, updatingId, updateBusy, handleRefreshInstalled, handleUpdate };
}

interface UsePluginInstallAndToggleArgs {
  applyPlugins: (list: PluginInfo[], revision?: number) => void;
  clearInstalledUpdates: (installed: PluginInfo[]) => void;
  setUpdates: Dispatch<SetStateAction<Record<string, PluginUpdateCheckItem>>>;
  onNotice: (notice: PluginNotice | null) => void;
  onChanged?: () => void;
  onAfterInstall?: (firstInstalledId?: string) => void;
  onAfterRemove?: (removedId: string) => void;
}

function usePluginInstallAndToggle({
  applyPlugins,
  clearInstalledUpdates,
  setUpdates,
  onNotice,
  onChanged,
  onAfterInstall,
  onAfterRemove,
}: UsePluginInstallAndToggleArgs) {
  const { L } = useI18n();
  const [installing, setInstalling] = useState(false);
  const [togglingId, setTogglingId] = useState<string | null>(null);
  const [removingId, setRemovingId] = useState<string | null>(null);

  const handleInstall = useCallback(
    async (req: { source: string; subpath?: string; ref?: string }): Promise<boolean> => {
      if (installing) return false;
      setInstalling(true);
      onNotice(null);
      try {
        const res = await runWithPluginSourceAuthRetry(() => api.installPlugin(req));
        applyPlugins(res.plugins ?? [], res.revision);
        clearInstalledUpdates(res.installed);
        onAfterInstall?.(res.installed?.[0]?.id);
        const namesZh = (res.installed ?? []).map((p) => p.name).join("、");
        const namesEn = (res.installed ?? []).map((p) => p.name).join(", ");
        const hasSkipped = Boolean(res.skipped && res.skipped.length > 0);
        onNotice({
          kind: "ok",
          text: L(
            `已安装 ${namesZh || "插件"}${hasSkipped ? `；已跳过：${res.skipped!.join("；")}` : ""}`,
            `Installed ${namesEn || "plugin"}${hasSkipped ? `; skipped: ${res.skipped!.join("; ")}` : ""}`,
          ),
        });
        onChanged?.();
        return true;
      } catch (err) {
        onNotice({ kind: "err", text: err instanceof Error ? err.message : L("安装失败", "Installation failed") });
        return false;
      } finally {
        setInstalling(false);
      }
    },
    [L, applyPlugins, clearInstalledUpdates, installing, onAfterInstall, onChanged, onNotice],
  );

  const handleToggle = useCallback(
    async (p: PluginInfo) => {
      if (togglingId) return;
      setTogglingId(p.id);
      onNotice(null);
      try {
        const res = await api.togglePlugin(p.id, !p.enabled);
        applyPlugins(res.plugins ?? [], res.revision);
        onChanged?.();
      } catch (err) {
        onNotice({ kind: "err", text: err instanceof Error ? err.message : L("切换状态失败", "Failed to toggle plugin") });
      } finally {
        setTogglingId(null);
      }
    },
    [L, applyPlugins, onChanged, onNotice, togglingId],
  );

  const handleRemove = useCallback(
    async (p: PluginInfo) => {
      if (removingId) return;
      setRemovingId(p.id);
      onNotice(null);
      try {
        const res = await api.removePlugin(p.id);
        applyPlugins(res.plugins ?? [], res.revision);
        onAfterRemove?.(p.id);
        setUpdates((prev) => {
          const next = { ...prev };
          delete next[p.id];
          return next;
        });
        onNotice({ kind: "ok", text: L(`已卸载 ${p.name}`, `Removed ${p.name}`) });
        onChanged?.();
      } catch (err) {
        onNotice({ kind: "err", text: err instanceof Error ? err.message : L("卸载失败", "Failed to remove plugin") });
      } finally {
        setRemovingId(null);
      }
    },
    [L, applyPlugins, onAfterRemove, onChanged, onNotice, removingId, setUpdates],
  );

  return { installing, togglingId, removingId, handleInstall, handleToggle, handleRemove };
}

export function usePluginsActions({
  view,
  onNotice,
  onChanged,
  onAfterInstall,
  onAfterRemove,
}: UsePluginsActionsArgs) {
  const { L } = useI18n();
  const [plugins, setPlugins] = useState<PluginInfo[]>([]);
  const [updates, setUpdates] = useState<Record<string, PluginUpdateCheckItem>>({});
  const [authenticatingSourceId, setAuthenticatingSourceId] = useState<string | null>(null);
  const pluginsRevRef = useRef(0);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const applyPlugins = useCallback((list: PluginInfo[], revision?: number) => {
    if (!shouldApplyPluginRevision(pluginsRevRef.current, revision)) return;
    if (typeof revision === "number") pluginsRevRef.current = revision;
    syncActivePlugins(list);
    if (mountedRef.current) setPlugins(list);
  }, []);

  const clearInstalledUpdates = useCallback((installed: PluginInfo[]) => {
    setUpdates((prev) => {
      const next = { ...prev };
      for (const p of installed) delete next[p.id];
      return next;
    });
  }, []);

  const { installingDiscover, handleInstallDiscovered } = useDiscoverInstall({
    mountedRef, applyPlugins, clearInstalledUpdates, onNotice, onChanged,
  });
  const catalog = usePluginCatalogLoaders(view, applyPlugins, onNotice);
  const updatableIds = useMemo(() => availablePluginIds(updates), [updates]);
  const upd = usePluginUpdateActions({ applyPlugins, setUpdates, updatableIds, onNotice, onChanged });
  const lifecycle = usePluginInstallAndToggle({
    applyPlugins, clearInstalledUpdates, setUpdates, onNotice, onChanged, onAfterInstall, onAfterRemove,
  });

  const handleAuthenticateSource = useCallback(
    async (source: DiscoverSourceStatus) => {
      if (authenticatingSourceId) return;
      setAuthenticatingSourceId(source.id);
      onNotice(null);
      try {
        const res = await captureDesktopPluginSourceAuth(source.authPluginId ?? "", source.id);
        if (res.ok) {
          await catalog.loadDiscover({ refresh: true });
          if (mountedRef.current) {
            onNotice({
              kind: "ok",
              text: L(`已登录 ${source.name}，已刷新插件列表`, `Signed in to ${source.name} and refreshed plugins`),
            });
          }
        }
      } catch (err) {
        if (mountedRef.current) {
          onNotice({
            kind: "err",
            text: err instanceof Error ? err.message : L("登录插件源失败", "Failed to sign in to plugin source"),
          });
        }
      } finally {
        if (mountedRef.current) setAuthenticatingSourceId(null);
      }
    },
    [L, authenticatingSourceId, catalog, onNotice],
  );

  return {
    plugins,
    pluginsDir: catalog.pluginsDir,
    loading: catalog.loading,
    installing: lifecycle.installing,
    checking: upd.checking,
    updatingId: upd.updatingId,
    togglingId: lifecycle.togglingId,
    removingId: lifecycle.removingId,
    updates,
    updatableIds,
    updateBusy: upd.updateBusy,
    discoverData: catalog.discoverData,
    discoverLoading: catalog.discoverLoading,
    discoverRefreshing: catalog.discoverRefreshing,
    discoverError: catalog.discoverError,
    installingDiscover,
    authenticatingSourceId,
    loadDiscover: catalog.loadDiscover,
    applyPlugins,
    handleInstall: lifecycle.handleInstall,
    handleInstallDiscovered,
    handleAuthenticateSource,
    handleRefreshInstalled: upd.handleRefreshInstalled,
    handleUpdate: upd.handleUpdate,
    handleToggle: lifecycle.handleToggle,
    handleRemove: lifecycle.handleRemove,
  };
}
