import { useCallback, useEffect, useMemo, useRef, useState, type Dispatch, type RefObject, type SetStateAction } from "react";
import { syncActivePlugins } from "../../lib/activePlugins";
import {
  api,
  type DiscoveredPlugin,
  type DiscoverSourceStatus,
  type PluginDiscoverResponse,
  type PluginInfo,
  type PluginUpdateCheckItem,
  type PluginUpdateResult,
} from "../../lib/api";
import { supportsDesktopPluginAuth } from "../../lib/desktopBridge";
import { useI18n } from "../../lib/i18n";
import { mergeDiscoverRefresh, readDiscoverCache, writeDiscoverCache } from "../../lib/pluginDiscoverCache";
import { pluginSourceAuth } from "../../lib/pluginSourceAuth";
import {
  availablePluginIds,
  checkNotice,
  discoverInstallNotice,
  indexDiscoveredPluginsByID,
  isCheckablePlugin,
  mergePluginUpdatesWithDiscover,
  shouldApplyPluginRevision,
  updateNotice,
  type DiscoverInstallBatch,
} from "../../lib/pluginUpdates";

export type PluginNotice = { kind: "ok" | "err"; text: string; target?: string };

export interface UsePluginsActionsArgs {
  view: "installed" | "discover";
  onNotice: (notice: PluginNotice | null) => void;
  onChanged?: () => void;
  onAfterInstall?: (firstInstalledId?: string) => void;
  onAfterRemove?: (removedId: string) => void;
}

interface UseDiscoverInstallArgs {
  mountedRef: RefObject<boolean>;
  installedIDsRef: RefObject<ReadonlySet<string>>;
  authSourcesByID: ReadonlyMap<string, DiscoverSourceStatus>;
  applyPlugins: (list: PluginInfo[], revision?: number) => void;
  clearInstalledUpdates: (installed: PluginInfo[]) => void;
  onAuthRecovered: () => void;
  onNotice: (notice: PluginNotice | null) => void;
  onChanged?: () => void;
}

function useDiscoverInstall({
  mountedRef,
  installedIDsRef,
  authSourcesByID,
  applyPlugins,
  clearInstalledUpdates,
  onAuthRecovered,
  onNotice,
  onChanged,
}: UseDiscoverInstallArgs) {
  const { L } = useI18n();
  const [installingDiscover, setInstallingDiscover] = useState<ReadonlyMap<string, string>>(() => new Map());
  const [discoverInstallErrors, setDiscoverInstallErrors] = useState<ReadonlyMap<string, string>>(() => new Map());
  const inFlightRef = useRef<Map<string, string>>(new Map());
  const batchRef = useRef<Omit<DiscoverInstallBatch, "pending">>({ succeeded: [], failed: [] });

  const setRowError = useCallback((key: string, msg: string | null) => {
    setDiscoverInstallErrors((prev) => {
      if (msg === null && !prev.has(key)) return prev;
      const next = new Map(prev);
      if (msg === null) next.delete(key);
      else next.set(key, msg);
      return next;
    });
  }, []);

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
      const isUpdate = installedIDsRef.current.has(item.id) || Boolean(item.installed);
      setRowError(key, null);
      inFlight.set(key, item.id);
      setInstallingDiscover(new Map(inFlight));
      try {
        const authSrc = item.sourceId ? authSourcesByID.get(item.sourceId) : undefined;
        let preAuthed = false;
        if (authSrc && authSrc.canBrowserAuth && supportsDesktopPluginAuth()) {
          const authRes = await pluginSourceAuth.authenticate(authSrc.authPluginId ?? "", authSrc.id);
          if (!authRes.ok) {
            const msg = authRes.cancelled
              ? L("已取消登录，未开始安装", "Sign-in cancelled")
              : L("登录插件源失败，请重试", "Failed to sign in to plugin source");
            throw new Error(msg);
          }
          preAuthed = true;
          onAuthRecovered();
        }

        const doInstall = () =>
          api.installPlugin({
            source: item.source,
            subpath: item.subpath || undefined,
            only: [item.id],
          });
        const res = preAuthed
          ? await doInstall()
          : await pluginSourceAuth.runWithRetry(doInstall, { onAuthRecovered });
        applyPlugins(res.plugins ?? [], res.revision);
        if (mountedRef.current) {
          clearInstalledUpdates(res.installed);
          setRowError(key, null);
        }
        batchRef.current.succeeded.push({ name: item.name, version: item.version, updated: isUpdate });
        onChanged?.();
      } catch (err) {
        const error = err instanceof Error ? err.message : L("安装失败", "Installation failed");
        if (mountedRef.current) setRowError(key, error);
        batchRef.current.failed.push({ name: item.name, error });
      } finally {
        inFlight.delete(key);
        if (mountedRef.current) {
          setInstallingDiscover(new Map(inFlight));
          onNotice(discoverInstallNotice({ ...batchRef.current, pending: inFlight.size }, L));
        }
      }
    },
    [L, applyPlugins, authSourcesByID, clearInstalledUpdates, installedIDsRef, mountedRef, onAuthRecovered, onChanged, onNotice, setRowError],
  );

  return { installingDiscover, discoverInstallErrors, handleInstallDiscovered };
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
        authRequired: r.authRequired,
        authPluginId: r.authPluginId,
        authSourceId: r.authSourceId,
        authSourceName: r.authSourceName,
        authLabel: r.authLabel,
        canBrowserAuth: r.canBrowserAuth,
      };
    } else if (r.status === "unchanged") {
      next[r.id] = {
        id: r.id,
        currentVersion: r.currentVersion,
        latestVersion: r.latestVersion || r.currentVersion,
        sourceType: plugins.find((p) => p.id === r.id)?.sourceType ?? "",
        checkable: true,
        updateAvailable: false,
        changeType: "none",
      };
    } else {
      delete next[r.id];
    }
  }
  return next;
}

async function installDiscoveredUpdate(
  plugin: PluginInfo,
  item: DiscoveredPlugin,
  onAuthRecovered: () => void,
  fallbackError: string,
): Promise<{ plugins?: PluginInfo[]; revision?: number; result: PluginUpdateResult }> {
  const base = { id: plugin.id, name: plugin.name, changeType: "version", currentVersion: plugin.version } as const;
  try {
    const res = await pluginSourceAuth.runWithRetry(
      () => api.installPlugin({ source: item.source, subpath: item.subpath || undefined, only: [item.id] }),
      { onAuthRecovered },
    );
    const updated = res.installed?.find((p) => p.id === plugin.id) ?? res.plugins?.find((p) => p.id === plugin.id);
    return {
      plugins: res.plugins,
      revision: res.revision,
      result: { ...base, status: "updated", latestVersion: updated?.version || item.version },
    };
  } catch (err) {
    return {
      result: {
        ...base,
        status: "failed",
        latestVersion: item.version,
        error: err instanceof Error ? err.message : fallbackError,
      },
    };
  }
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
  plugins: PluginInfo[];
  discoverByID: ReadonlyMap<string, DiscoveredPlugin>;
  applyPlugins: (list: PluginInfo[], revision?: number) => void;
  setUpdates: Dispatch<SetStateAction<Record<string, PluginUpdateCheckItem>>>;
  updatableIds: string[];
  discoverInstallBusy: boolean;
  onAuthRecovered: () => void;
  onNotice: (notice: PluginNotice | null) => void;
  onChanged?: () => void;
}

function usePluginUpdateActions({
  plugins,
  discoverByID,
  applyPlugins,
  setUpdates,
  updatableIds,
  discoverInstallBusy,
  onAuthRecovered,
  onNotice,
  onChanged,
}: UsePluginUpdateActionsArgs) {
  const { L } = useI18n();
  const [checking, setChecking] = useState(false);
  const [updatingId, setUpdatingId] = useState<string | null>(null);
  const updateBusy = checking || updatingId !== null;

  const handleRefreshInstalled = useCallback(
    async (id?: string) => {
      if (updateBusy || discoverInstallBusy) return;
      setChecking(true);
      onNotice(null);
      try {
        if (!id) {
          const reloaded = await api.reloadPlugins();
          applyPlugins(reloaded.plugins ?? [], reloaded.revision);
          setUpdates({});
          if (!reloaded.plugins?.length) return;
        }
        const applyItems = (items: PluginUpdateCheckItem[]) =>
          setUpdates((prev) => {
            const next: Record<string, PluginUpdateCheckItem> = id ? { ...prev } : {};
            for (const item of items) next[item.id] = item;
            return next;
          });
        let { updates: items } = await api.checkPluginUpdates(id);
        applyItems(items);
        if ((await pluginSourceAuth.authenticateHints(items, { onAuthRecovered })).size > 0) {
          items = (await api.checkPluginUpdates(id)).updates;
          applyItems(items);
        }
        if (items.length) onNotice(checkNotice(items, L));
      } catch (err) {
        onNotice({ kind: "err", target: id, text: err instanceof Error ? err.message : L("检查更新失败", "Update check failed") });
      } finally {
        setChecking(false);
      }
    },
    [L, applyPlugins, discoverInstallBusy, onAuthRecovered, onNotice, setUpdates, updateBusy],
  );

  const handleUpdate = useCallback(
    async (id?: string) => {
      if (updateBusy || discoverInstallBusy) return;
      const targetIds = id ? [id] : updatableIds;
      if (targetIds.length === 0) return;
      setUpdatingId(id ?? "__all__");
      onNotice(null);
      try {
        const pluginsByID = new Map(plugins.map((p) => [p.id, p]));
        const viaUpdate: string[] = [];
        const viaInstall: Array<{ plugin: PluginInfo; item: DiscoveredPlugin }> = [];
        for (const targetId of targetIds) {
          const plugin = pluginsByID.get(targetId);
          const discovered = discoverByID.get(targetId);
          if (plugin && !isCheckablePlugin(plugin) && discovered) {
            viaInstall.push({ plugin, item: discovered });
          } else {
            viaUpdate.push(targetId);
          }
        }

        const results: PluginUpdateResult[] = [];
        let latestPlugins = plugins;
        if (viaUpdate.length > 0) {
          const res =
            id && viaUpdate.length === 1
              ? await pluginSourceAuth.runWithRetry(() => api.updatePlugin(id), { onAuthRecovered })
              : await pluginSourceAuth.runWithRetry(() => api.updateAllPlugins(viaUpdate), { onAuthRecovered });
          applyPlugins(res.plugins, res.revision);
          latestPlugins = res.plugins;
          const batchResults = "result" in res ? [res.result] : res.results;
          results.push(...batchResults);

          const authFailed = batchResults.filter((r) => r.status === "failed" && r.authRequired);
          const recovered = authFailed.length > 0 ? await pluginSourceAuth.authenticateHints(authFailed, { onAuthRecovered }) : null;
          const retryIds = recovered ? authFailed.filter((r) => r.authSourceId && recovered.has(r.authSourceId)).map((r) => r.id) : [];
          if (retryIds.length > 0) {
            const retryRes = await api.updateAllPlugins(retryIds);
            applyPlugins(retryRes.plugins, retryRes.revision);
            latestPlugins = retryRes.plugins;
            const byId = new Map(retryRes.results.map((r) => [r.id, r]));
            for (let i = 0; i < results.length; i++) results[i] = byId.get(results[i].id) ?? results[i];
          }
        }

        for (const { plugin, item } of viaInstall) {
          const step = await installDiscoveredUpdate(
            plugin,
            item,
            onAuthRecovered,
            L("更新失败", "Update failed"),
          );
          if (step.plugins) {
            applyPlugins(step.plugins, step.revision);
            latestPlugins = step.plugins;
          }
          results.push(step.result);
        }

        setUpdates((prev) => applyUpdateResults(prev, results, latestPlugins));
        onNotice(updateNotice(results, L));
        if (results.some((r) => r.status === "updated")) onChanged?.();
      } catch (err) {
        onNotice({ kind: "err", target: id, text: err instanceof Error ? err.message : L("更新失败", "Update failed") });
      } finally {
        setUpdatingId(null);
      }
    },
    [L, applyPlugins, discoverByID, discoverInstallBusy, onAuthRecovered, onChanged, onNotice, plugins, setUpdates, updatableIds, updateBusy],
  );

  return { checking, updatingId, updateBusy, handleRefreshInstalled, handleUpdate };
}

interface UsePluginInstallAndToggleArgs {
  applyPlugins: (list: PluginInfo[], revision?: number) => void;
  clearInstalledUpdates: (installed: PluginInfo[]) => void;
  setUpdates: Dispatch<SetStateAction<Record<string, PluginUpdateCheckItem>>>;
  onAuthRecovered: () => void;
  onNotice: (notice: PluginNotice | null) => void;
  onChanged?: () => void;
  onAfterInstall?: (firstInstalledId?: string) => void;
  onAfterRemove?: (removedId: string) => void;
}

function usePluginInstallAndToggle({
  applyPlugins,
  clearInstalledUpdates,
  setUpdates,
  onAuthRecovered,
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
        const res = await pluginSourceAuth.runWithRetry(() => api.installPlugin(req), { onAuthRecovered });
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
    [L, applyPlugins, clearInstalledUpdates, installing, onAfterInstall, onAuthRecovered, onChanged, onNotice],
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
  const [checkedUpdates, setCheckedUpdates] = useState<Record<string, PluginUpdateCheckItem>>({});
  const [authenticatingSourceId, setAuthenticatingSourceId] = useState<string | null>(null);
  const pluginsRevRef = useRef(0);
  const installedIDsRef = useRef<ReadonlySet<string>>(new Set());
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
    installedIDsRef.current = new Set(list.map((p) => p.id));
    syncActivePlugins(list);
    if (mountedRef.current) setPlugins(list);
  }, []);

  const clearInstalledUpdates = useCallback((installed: PluginInfo[]) => {
    setCheckedUpdates((prev) => {
      const next = { ...prev };
      for (const p of installed) delete next[p.id];
      return next;
    });
  }, []);

  const catalog = usePluginCatalogLoaders(view, applyPlugins, onNotice);
  const onAuthRecovered = useCallback(() => {
    void catalog.loadDiscover({ refresh: true, silent: true });
  }, [catalog.loadDiscover]);
  const authSourcesByID = useMemo(() => {
    const map = new Map<string, DiscoverSourceStatus>();
    for (const s of catalog.discoverData?.sources ?? []) {
      if (s.authRequired) map.set(s.id, s);
    }
    return map;
  }, [catalog.discoverData?.sources]);
  const discoverByID = useMemo(
    () => indexDiscoveredPluginsByID(catalog.discoverData?.plugins),
    [catalog.discoverData?.plugins],
  );
  const updates = useMemo(
    () => mergePluginUpdatesWithDiscover(plugins, discoverByID, checkedUpdates),
    [plugins, discoverByID, checkedUpdates],
  );
  const { installingDiscover, discoverInstallErrors, handleInstallDiscovered } = useDiscoverInstall({
    mountedRef, installedIDsRef, authSourcesByID, applyPlugins, clearInstalledUpdates, onAuthRecovered, onNotice, onChanged,
  });
  const updatableIds = useMemo(() => availablePluginIds(updates, plugins), [updates, plugins]);
  const upd = usePluginUpdateActions({
    plugins,
    discoverByID,
    applyPlugins,
    setUpdates: setCheckedUpdates,
    updatableIds,
    discoverInstallBusy: installingDiscover.size > 0,
    onAuthRecovered,
    onNotice,
    onChanged,
  });
  const lifecycle = usePluginInstallAndToggle({
    applyPlugins, clearInstalledUpdates, setUpdates: setCheckedUpdates, onAuthRecovered, onNotice, onChanged, onAfterInstall, onAfterRemove,
  });

  const authenticateSource = useCallback(
    async (pluginId: string, sourceId: string): Promise<boolean> => {
      if (!sourceId || authenticatingSourceId) return false;
      setAuthenticatingSourceId(sourceId);
      onNotice(null);
      try {
        const res = await pluginSourceAuth.authenticate(pluginId, sourceId);
        if (!res.ok) return false;
        setCheckedUpdates((prev) =>
          Object.fromEntries(Object.entries(prev).filter(([, v]) => !(v.authRequired && v.authSourceId === sourceId))),
        );
        return true;
      } catch (err) {
        if (mountedRef.current) {
          onNotice({
            kind: "err",
            text: err instanceof Error ? err.message : L("登录插件源失败", "Failed to sign in to plugin source"),
          });
        }
        return false;
      } finally {
        if (mountedRef.current) setAuthenticatingSourceId(null);
      }
    },
    [L, authenticatingSourceId, onNotice],
  );

  const handleAuthenticateSource = useCallback(
    async (source: DiscoverSourceStatus) => {
      if (!(await authenticateSource(source.authPluginId ?? "", source.id))) return;
      await catalog.loadDiscover({ refresh: true });
      if (mountedRef.current) {
        onNotice({
          kind: "ok",
          text: L(`已登录 ${source.name}，已刷新插件列表`, `Signed in to ${source.name} and refreshed plugins`),
        });
      }
    },
    [L, authenticateSource, catalog, onNotice],
  );

  const handleAuthenticatePluginUpdate = useCallback(
    async (pluginId: string, item: PluginUpdateCheckItem) => {
      if (!(await authenticateSource(item.authPluginId ?? "", item.authSourceId?.trim() ?? ""))) return;
      onAuthRecovered();
      if (mountedRef.current) await upd.handleRefreshInstalled(pluginId);
    },
    [authenticateSource, onAuthRecovered, upd],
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
    discoverInstallErrors,
    authenticatingSourceId,
    loadDiscover: catalog.loadDiscover,
    applyPlugins,
    handleInstall: lifecycle.handleInstall,
    handleInstallDiscovered,
    handleAuthenticateSource,
    handleAuthenticatePluginUpdate,
    handleRefreshInstalled: upd.handleRefreshInstalled,
    handleUpdate: upd.handleUpdate,
    handleToggle: lifecycle.handleToggle,
    handleRemove: lifecycle.handleRemove,
  };
}
