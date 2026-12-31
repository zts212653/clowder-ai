import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  api,
  subscribeGlobalEvents,
  type AccountView,
  type AccountsSnapshot,
  type AdapterAccountCapability,
  type ProviderFocus,
} from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { mergeAccountReadings } from "../../lib/quotaTrend";
import { getCached, setCached, VIEW_CACHE_KEYS } from "../../lib/viewCache";
import { toast } from "../../lib/toast";
import {
  canAddAccount,
  platformAdapters,
  quotaRefreshNotice,
  resolveRailSelection,
  type AddModalRequest,
  type RailSelection,
} from "./accountUtils";

export interface UseAccountsSnapshotArgs {
  initialProvider?: ProviderFocus;
  initialAdapter?: string;
  onAccountsChanged?: () => void;
  onRequestAddModal: (req: AddModalRequest) => void;
}

function defaultAccountAdapter(data: AccountsSnapshot) {
  const choices = platformAdapters(data.adapters, data.accounts, data.dismissedLive).filter(canAddAccount);
  return choices.find((a) => a.installed)?.id ?? choices[0]?.id ?? "codex";
}

function applyInitialAccountFocus(
  data: AccountsSnapshot,
  focus: ProviderFocus | undefined,
  preferAdapter: string | undefined,
  setSelection: React.Dispatch<React.SetStateAction<RailSelection>>,
  onRequestAddModal: (req: AddModalRequest) => void,
) {
  if (!focus && preferAdapter === "deepseek" && !data.providers?.some((p) => p.targets?.deepseek)) {
    onRequestAddModal({ adapterId: preferAdapter, presetAlias: "", entityKind: "provider",
      keyTargetProvider: null, lockAdapter: false, initialPreset: "deepseek" });
    return;
  }
  if (focus?.kind === "add") {
    onRequestAddModal({
      adapterId: defaultAccountAdapter(data),
      presetAlias: "",
      entityKind: "account",
      keyTargetProvider: null,
      lockAdapter: false,
    });
    return;
  }
  if (focus?.kind === "account") {
    const account = data.accounts.find((a) => a.id === focus.id);
    if (account) setSelection({ kind: "adapter", id: account.adapter });
    return;
  }
  const provider =
    focus &&
    (data.providers?.find((p) => p.id === focus.id) ??
      data.providers?.find((p) => p.preset === focus.preset));
  if (provider) {
    setSelection({ kind: "provider", id: provider.id });
    return;
  }
  setSelection((prev) => resolveRailSelection(data, prev, preferAdapter));
  if (focus) {
    onRequestAddModal({
      adapterId: defaultAccountAdapter(data),
      presetAlias: "",
      entityKind: "provider",
      keyTargetProvider: null,
      lockAdapter: false,
      initialPreset: focus.preset,
    });
  }
}

interface AccountMutationDeps {
  snap: AccountsSnapshot | null;
  applySnap: (next: AccountsSnapshot) => void;
  showNotice: (msg: string) => void;
  setErrMsg: (msg: string) => void;
  adapterLabel: (id: string) => string;
  onAccountsChanged?: () => void;
}

function useAccountSwitchAction({
  applySnap, showNotice, setErrMsg, adapterLabel, onAccountsChanged,
}: Omit<AccountMutationDeps, "snap">) {
  const { L } = useI18n();
  const [busySwitchId, setBusySwitchId] = useState<string>("");
  const [switchTick, setSwitchTick] = useState(0);

  const handleSwitch = useCallback(
    async (id: string) => {
      if (busySwitchId) return;
      setBusySwitchId(id);
      setErrMsg("");
      try {
        const res = await api.switchAccount(id);
        applySnap(res.snapshot);
        setSwitchTick((t) => t + 1);
        showNotice(
          L(
            `${adapterLabel(res.account.adapter)} 已切换至「${res.account.alias}」`,
            `${adapterLabel(res.account.adapter)} switched to "${res.account.alias}"`,
          ),
        );
        onAccountsChanged?.();
      } catch (e) {
        setErrMsg(e instanceof Error ? e.message : String(e));
      } finally {
        setBusySwitchId("");
      }
    },
    [busySwitchId, applySnap, showNotice, setErrMsg, adapterLabel, onAccountsChanged, L],
  );

  return { busySwitchId, switchTick, handleSwitch };
}

function useAccountMetaActions({
  snap, applySnap, showNotice, setErrMsg, adapterLabel, onAccountsChanged,
}: AccountMutationDeps) {
  const { L } = useI18n();

  const handleCommitAlias = useCallback(
    async (acc: AccountView, nextAlias: string): Promise<boolean> => {
      try {
        const res = await api.updateAccount(acc.id, { alias: nextAlias });
        applySnap(res.snapshot);
        showNotice(L(`备注已更新为「${res.account.alias}」`, `Label updated to "${res.account.alias}"`));
        return true;
      } catch (e) {
        setErrMsg(e instanceof Error ? e.message : String(e));
        return false;
      }
    },
    [applySnap, showNotice, setErrMsg, L],
  );

  const handleToggleInPool = useCallback(
    async (acc: AccountView) => {
      try {
        const res = await api.updateAccount(acc.id, { inPool: !acc.inPool });
        applySnap(res.snapshot);
        showNotice(
          res.account.inPool
            ? L(`「${acc.alias}」已加入可用池`, `"${acc.alias}" added to auto-switch pool`)
            : L(`「${acc.alias}」已移出自动切换池`, `"${acc.alias}" removed from auto-switch pool`),
        );
      } catch (e) {
        setErrMsg(e instanceof Error ? e.message : String(e));
      }
    },
    [applySnap, showNotice, setErrMsg, L],
  );

  const handleToggleAutoSwitch = useCallback(
    async (adapter: string) => {
      const cur = Boolean(snap?.autoSwitch?.[adapter]);
      try {
        const res = await api.setAccountAutoSwitch(adapter, !cur);
        applySnap(res.snapshot);
        showNotice(
          !cur
            ? L(`${adapterLabel(adapter)} 已开启额度耗尽自动切换`, `Auto-switch on exhaustion enabled for ${adapterLabel(adapter)}`)
            : L(`${adapterLabel(adapter)} 已切回纯手动切号`, `Switched ${adapterLabel(adapter)} back to manual switching`),
        );
      } catch (e) {
        setErrMsg(e instanceof Error ? e.message : String(e));
      }
    },
    [snap?.autoSwitch, applySnap, showNotice, setErrMsg, adapterLabel, L],
  );

  const handleDelete = useCallback(
    async (acc: AccountView): Promise<boolean> => {
      setErrMsg("");
      try {
        const res = await api.deleteAccount(acc.id);
        applySnap(res.snapshot);
        showNotice(L(`已从猫咖移除「${acc.alias}」`, `Removed "${acc.alias}" from Clowder`));
        onAccountsChanged?.();
        return true;
      } catch (e) {
        setErrMsg(e instanceof Error ? e.message : String(e));
        return false;
      }
    },
    [applySnap, showNotice, setErrMsg, onAccountsChanged, L],
  );

  return { handleCommitAlias, handleToggleInPool, handleToggleAutoSwitch, handleDelete };
}

function useAccountQuotaRefreshActions({
  snapshotRequest, latestSnap, applyRead, showNotice, setErrMsg,
}: {
  snapshotRequest: React.RefObject<number>;
  latestSnap: React.RefObject<AccountsSnapshot | null>;
  applyRead: (next: AccountsSnapshot, before: AccountsSnapshot | null) => AccountsSnapshot;
  showNotice: (msg: string) => void;
  setErrMsg: (msg: string) => void;
}) {
  const { L } = useI18n();
  const [busyRefreshIds, setBusyRefreshIds] = useState<Set<string>>(() => new Set());
  const [busyRefreshAll, setBusyRefreshAll] = useState(false);

  const handleRefreshOne = useCallback(
    async (id: string) => {
      if (busyRefreshIds.has(id)) return;
      setBusyRefreshIds((prev) => { const next = new Set(prev); next.add(id); return next; });
      setErrMsg("");
      const request = ++snapshotRequest.current;
      const before = latestSnap.current;
      try {
        const res = await api.refreshAccountQuota(id);
        if (request !== snapshotRequest.current) return;
        const shown = applyRead(res.snapshot, before).accounts.find(a => a.id === id);
        if (!shown) return;
        const error = shown.quota?.error || shown.lapsed;
        if (error) setErrMsg(error);
        else showNotice(L(`已刷新「${shown.alias}」状态`, `Refreshed "${shown.alias}"`));
      } catch (e) {
        if (request === snapshotRequest.current) setErrMsg(e instanceof Error ? e.message : String(e));
      } finally {
        setBusyRefreshIds((prev) => {
          if (!prev.has(id)) return prev;
          const next = new Set(prev); next.delete(id); return next;
        });
      }
    },
    [busyRefreshIds, snapshotRequest, latestSnap, applyRead, showNotice, setErrMsg, L],
  );

  const handleRefreshAll = useCallback(async () => {
    if (busyRefreshAll) return;
    setBusyRefreshAll(true);
    setErrMsg("");
    const request = ++snapshotRequest.current;
    const before = latestSnap.current;
    try {
      const next = await api.refreshAllAccountsQuota();
      if (request !== snapshotRequest.current) return;
      // ProbeAll can publish account readings before provider probes finish.
      toast.show(quotaRefreshNotice(applyRead(next, before)));
    } catch (e) {
      if (request === snapshotRequest.current) setErrMsg(e instanceof Error ? e.message : String(e));
    } finally {
      setBusyRefreshAll(false);
    }
  }, [busyRefreshAll, snapshotRequest, latestSnap, applyRead, setErrMsg]);

  return { busyRefreshIds, busyRefreshAll, handleRefreshOne, handleRefreshAll };
}

function useAccountImportActions({
  selection, setSelection, applySnap, showNotice, setErrMsg, onAccountsChanged,
}: {
  selection: RailSelection;
  setSelection: React.Dispatch<React.SetStateAction<RailSelection>>;
  applySnap: (next: AccountsSnapshot) => void;
  showNotice: (msg: string) => void;
  setErrMsg: (msg: string) => void;
  onAccountsChanged?: () => void;
}) {
  const { L } = useI18n();
  const [busyRediscover, setBusyRediscover] = useState(false);
  const [busyImport, setBusyImport] = useState(false);

  const handleRediscoverLive = useCallback(
    async (adapter: string) => {
      setBusyRediscover(true);
      setErrMsg("");
      try {
        const res = await api.rediscoverAccounts(adapter);
        applySnap(res.snapshot);
        if (res.result.imported > 0) {
          const names = res.result.names?.join(L("、", ", ")) || L(`${res.result.imported} 个账号`, `${res.result.imported} account(s)`);
          showNotice(L(`已重新导入本机账号：${names}`, `Re-imported local account(s): ${names}`));
          onAccountsChanged?.();
        } else {
          showNotice(L("未检测到可重新导入的本机登录凭据", "No local credentials found to re-import"));
        }
      } catch (e) {
        setErrMsg(e instanceof Error ? e.message : String(e));
      } finally {
        setBusyRediscover(false);
      }
    },
    [applySnap, showNotice, setErrMsg, onAccountsChanged, L],
  );

  const importMagpie = useCallback(
    async (fromModal = false): Promise<{ imported: number; message?: string }> => {
      if (!fromModal) { setBusyImport(true); setErrMsg(""); }
      try {
        const res = await api.importMagpieAccounts();
        applySnap(res.snapshot);
        if (res.result.imported > 0) {
          showNotice(L(`已从 Magpie 导入 ${res.result.imported} 个账号`, `Imported ${res.result.imported} account(s) from Magpie`));
          if (res.snapshot.accounts.length > 0 && !selection.id) {
            setSelection({ kind: "adapter", id: res.snapshot.accounts[0].adapter });
          }
          onAccountsChanged?.();
          return { imported: res.result.imported };
        }
        const msg = L("本机 Magpie 账号均已存在，无需重复导入", "All local Magpie accounts are already imported");
        if (!fromModal) showNotice(msg);
        return { imported: 0, message: msg };
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        if (!fromModal) setErrMsg(msg);
        throw e;
      } finally {
        if (!fromModal) setBusyImport(false);
      }
    },
    [applySnap, showNotice, setErrMsg, selection.id, setSelection, onAccountsChanged, L],
  );

  return { busyRediscover, busyImport, handleRediscoverLive, importMagpie };
}

function useAccountsLoader({
  initialAdapter, snapshotRequest, pendingProvider, applySnap, setSelection, setErrMsg, setLoading, onRequestAddModal,
}: {
  initialAdapter?: string;
  snapshotRequest: React.RefObject<number>;
  pendingProvider: React.RefObject<ProviderFocus | undefined>;
  applySnap: (incoming: AccountsSnapshot) => void;
  setSelection: React.Dispatch<React.SetStateAction<RailSelection>>;
  setErrMsg: (msg: string) => void;
  setLoading: (v: boolean) => void;
  onRequestAddModal: (req: AddModalRequest) => void;
}) {
  const loadAccounts = useCallback(
    async (preferAdapter?: string, forceRefresh = false) => {
      try {
        const request = ++snapshotRequest.current;
        const data = await api.listAccounts(forceRefresh);
        if (request === snapshotRequest.current) applySnap(data);
        const focus = pendingProvider.current;
        pendingProvider.current = undefined;
        applyInitialAccountFocus(data, focus, preferAdapter, setSelection, onRequestAddModal);
      } catch (e) {
        setErrMsg(e instanceof Error ? e.message : String(e));
      } finally {
        setLoading(false);
      }
    },
    [applySnap, onRequestAddModal, pendingProvider, setErrMsg, setLoading, setSelection, snapshotRequest],
  );

  useEffect(() => { void loadAccounts(initialAdapter); }, [loadAccounts, initialAdapter]);

  useEffect(() => {
    let event = 0;
    const unsubscribe = subscribeGlobalEvents({
      onUsageQuotasUpdated: async () => {
        const current = snapshotRequest.current;
        const seq = ++event;
        try {
          const next = await api.listAccounts(false, true);
          if (seq === event && current === snapshotRequest.current) applySnap(next);
        } catch (error) {
          if (seq === event && current === snapshotRequest.current) setErrMsg(String(error));
        }
      },
    });
    return () => { snapshotRequest.current++; unsubscribe(); };
  }, [applySnap, setErrMsg, snapshotRequest]);

  return loadAccounts;
}

export function useAccountsSnapshot({
  initialProvider,
  initialAdapter,
  onAccountsChanged,
  onRequestAddModal,
}: UseAccountsSnapshotArgs) {
  const cachedSnap = getCached<AccountsSnapshot>(VIEW_CACHE_KEYS.accounts) ?? null;
  const [snap, setSnap] = useState<AccountsSnapshot | null>(cachedSnap);
  const [loading, setLoading] = useState(!cachedSnap);
  const [selection, setSelection] = useState<RailSelection>(() => {
    const base: RailSelection = initialAdapter
      ? { kind: "adapter", id: initialAdapter }
      : { kind: "adapter", id: "" };
    return cachedSnap ? resolveRailSelection(cachedSnap, base, initialAdapter) : base;
  });
  const snapshotRequest = useRef(0);
  const latestSnap = useRef(cachedSnap);
  const pendingProvider = useRef(initialProvider);
  const [busyReorder, setBusyReorder] = useState(false);

  const applyRead = useCallback((incoming: AccountsSnapshot, before = latestSnap.current) => {
    const current = latestSnap.current;
    // The second snapshot supplies the roster and labels. Keep intervening
    // changes while still taking newer quotas and key probes from either side.
    const next = current && current !== before
      ? mergeAccountReadings(incoming, current)
      : mergeAccountReadings(current, incoming);
    latestSnap.current = next;
    setCached(VIEW_CACHE_KEYS.accounts, next);
    setSnap(next);
    setSelection((prev) => resolveRailSelection(next, prev));
    return next;
  }, []);

  // A successful edit supersedes pending reads, including background GETs.
  // Quota events and refresh replies instead merge by each reading's readAt.
  const applySnap = useCallback((next: AccountsSnapshot) => {
    ++snapshotRequest.current;
    applyRead(next);
  }, [applyRead]);

  const showNotice = useCallback((msg: string) => {
    if (msg) toast.success(msg);
  }, []);

  const setErrMsg = useCallback((msg: string) => {
    if (msg) toast.error(msg);
  }, []);

  const loadAccounts = useAccountsLoader({
    initialAdapter, snapshotRequest, pendingProvider, applySnap: applyRead, setSelection, setErrMsg, setLoading, onRequestAddModal,
  });

  const adapters = snap?.adapters ?? [];
  const accounts = snap?.accounts ?? [];
  const providers = snap?.providers ?? [];

  const adapterMap = useMemo(() => {
    const m = new Map<string, AdapterAccountCapability>();
    for (const a of adapters) m.set(a.id, a);
    return m;
  }, [adapters]);

  const adapterLabel = useCallback((id: string) => adapterMap.get(id)?.label || id, [adapterMap]);

  const switchAction = useAccountSwitchAction({
    applySnap, showNotice, setErrMsg, adapterLabel, onAccountsChanged,
  });
  const metaActions = useAccountMetaActions({
    snap, applySnap, showNotice, setErrMsg, adapterLabel, onAccountsChanged,
  });
  const refreshActions = useAccountQuotaRefreshActions({
    snapshotRequest, latestSnap, applyRead, showNotice, setErrMsg,
  });
  const importActions = useAccountImportActions({
    selection, setSelection, applySnap, showNotice, setErrMsg, onAccountsChanged,
  });

  const commitReorder = useCallback(
    async (save: () => Promise<{ snapshot: AccountsSnapshot }>) => {
      if (busyReorder) return;
      setBusyReorder(true);
      try {
        const res = await save();
        applySnap(res.snapshot);
        onAccountsChanged?.();
      } catch (e) {
        toast.error(e instanceof Error ? e.message : String(e));
      } finally {
        setBusyReorder(false);
      }
    },
    [busyReorder, applySnap, onAccountsChanged],
  );

  const handleReorderAccounts = useCallback(
    (adapter: string, ids: string[]) => commitReorder(() => api.reorderAccounts(adapter, ids)),
    [commitReorder],
  );

  const handleReorderProviderKeys = useCallback(
    (providerId: string, ids: string[]) =>
      commitReorder(() => api.reorderAPIProviderKeys(providerId, ids)),
    [commitReorder],
  );

  return {
    snap, loading, selection, setSelection, adapters, accounts, providers, adapterMap,
    setErrMsg, applySnap, showNotice, loadAccounts,
    busyReorder, handleReorderAccounts, handleReorderProviderKeys,
    ...switchAction,
    ...metaActions,
    ...refreshActions,
    ...importActions,
  };
}
