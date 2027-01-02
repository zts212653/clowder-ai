import { Download } from "lucide-react";
import { useCallback, useMemo, useState } from "react";
import type { APIProviderView, AccountView, Agent, ProviderFocus } from "../lib/api";
import { useI18n } from "../lib/i18n";
import { toggleQuotaDisplay, useQuotaDisplay } from "../lib/quotaDisplay";
import { APIProviderWorkspace } from "./accounts/APIProviderWorkspace";
import { SettingsHeader } from "../ui/SettingsHeader";
import { RefreshSpinner } from "../ui/WorkingIndicator";
import { AccountsRail } from "./accounts/AccountsRail";
import { AddAccountModal } from "./accounts/AddAccountModal";
import { PlatformAccountsWorkspace } from "./accounts/PlatformAccountsWorkspace";
import {
  accountSections,
  canAddAccount,
  platformAdapters,
  type AddEntityKind,
  type AddModalRequest,
  type AddTabMode,
} from "./accounts/accountUtils";
import { useAccountsSnapshot } from "./accounts/useAccountsSnapshot";
import "./AccountsSettingsTab.css";
import "./accounts/AccountCard.css";
import "../ui/HarnessLoginModal.css";

interface AccountsSettingsTabProps {
  agents: Agent[];
  onOpenTrend?: (id: string) => void;
  initialProvider?: ProviderFocus;
  initialAdapter?: string;
  onFinishSetup?: () => void;
  onOpenCLITools: (id: string) => void;
  onClose: () => void;
  onAccountsChanged?: () => void;
}

function useAccountsViewModel(state: ReturnType<typeof useAccountsSnapshot>, agents: Agent[]) {
  const { adapters, providers, adapterMap, selection } = state;
  const { visible: accounts, previous } = useMemo(() => accountSections(state.accounts, agents), [state.accounts, agents]);

  const accountsByAdapter = useMemo(() => {
    const m = new Map<string, AccountView[]>();
    for (const acc of accounts) {
      const list = m.get(acc.adapter);
      if (list) list.push(acc);
      else m.set(acc.adapter, [acc]);
    }
    return m;
  }, [accounts]);

  const dismissedLive = state.snap?.dismissedLive;
  const nativeAdapters = useMemo(
    () => platformAdapters(adapters, accounts, dismissedLive),
    [adapters, accounts, dismissedLive],
  );

  const loggedAdapters = useMemo(
    () => nativeAdapters.filter((a) => (accountsByAdapter.get(a.id)?.length ?? 0) > 0),
    [nativeAdapters, accountsByAdapter],
  );

  const unloggedAdapters = useMemo(() => {
    const list = nativeAdapters.filter(
      (a) => a.installed && (accountsByAdapter.get(a.id)?.length ?? 0) === 0,
    );
    if (loggedAdapters.length === 0 && list.length === 0) {
      return nativeAdapters;
    }
    return list;
  }, [nativeAdapters, accountsByAdapter, loggedAdapters.length]);

  const addableAdapters = useMemo(
    () => nativeAdapters.filter(canAddAccount).sort((a, b) => Number(b.installed) - Number(a.installed)),
    [nativeAdapters],
  );

  const currentProvider = useMemo(
    () => (selection.kind === "provider" ? providers.find((p) => p.id === selection.id) ?? null : null),
    [selection, providers],
  );

  const currentAdapterId =
    selection.kind === "adapter"
      ? selection.id || loggedAdapters[0]?.id || unloggedAdapters[0]?.id || ""
      : "";
  const currentCap = currentAdapterId ? adapterMap.get(currentAdapterId) : undefined;
  const platformAccounts = useMemo(
    () => accountsByAdapter.get(currentAdapterId) ?? [],
    [accountsByAdapter, currentAdapterId],
  );

  return {
    accountsByAdapter,
    loggedAdapters,
    unloggedAdapters,
    addableAdapters,
    currentProvider,
    currentAdapterId,
    currentCap,
    platformAccounts,
    previousLogins: previous.filter(a => a.adapter === currentAdapterId),
  };
}

function AccountsHeaderActions({
  remaining,
  magpieImportCount,
  busyImport,
  busyRefreshAll,
  refreshDisabled,
  onImport,
  onRefreshAll,
}: {
  remaining: boolean;
  magpieImportCount: number;
  busyImport: boolean;
  busyRefreshAll: boolean;
  refreshDisabled: boolean;
  onImport: () => void;
  onRefreshAll: () => void;
}) {
  const { L } = useI18n();
  return (
    <>
      <button type="button" className="btn ghost btn-sm" onClick={toggleQuotaDisplay}>
        {remaining ? L("显示剩余", "Remaining") : L("显示已用", "Used")}
      </button>
      <button
        type="button"
        className="btn ghost btn-sm"
        disabled={busyImport}
        onClick={onImport}
        title={L(
          "从本机 ~/.config/magpie/logins.json 导入所有受支持 CLI 账号",
          "Import all supported CLI accounts from ~/.config/magpie/logins.json",
        )}
      >
        <Download size={12} />
        <span>
          {L("导入", "Import")}
          {magpieImportCount > 0 ? ` (${magpieImportCount})` : ""}
        </span>
      </button>
      <button
        type="button"
        className="btn ghost btn-sm"
        disabled={busyRefreshAll || refreshDisabled}
        onClick={onRefreshAll}
        title={L(
          "并发刷新所有账号额度与 API 服务商余额",
          "Refresh all account quotas and API provider balances",
        )}
      >
        <RefreshSpinner active={busyRefreshAll} size={12} />
        <span>{L("全部刷新", "Refresh all")}</span>
      </button>
    </>
  );
}

interface AccountsMainWorkspaceProps {
  state: ReturnType<typeof useAccountsSnapshot>;
  vm: ReturnType<typeof useAccountsViewModel>;
  agents: Agent[];
  initialProvider?: ProviderFocus;
  onOpenTrend?: (id: string) => void;
  onOpenCLITools: (id: string) => void;
  onAccountsChanged?: () => void;
  openAddModal: (
    adapterId?: string,
    mode?: AddTabMode,
    presetAlias?: string,
    entityKind?: AddEntityKind,
    keyTargetProvider?: APIProviderView | null,
    lockAdapter?: boolean,
  ) => void;
}

function AccountsMainWorkspace({
  state,
  vm,
  agents,
  initialProvider,
  onOpenTrend,
  onOpenCLITools,
  onAccountsChanged,
  openAddModal,
}: AccountsMainWorkspaceProps) {
  const { L } = useI18n();
  const providerTargets = state.snap?.providerTargets ?? [];
  const noopClear = () => {};

  if (state.loading) {
    return <div className="empty-stage">{L("正在读取本机账号...", "Loading local accounts...")}</div>;
  }
  if (vm.currentProvider) {
    return (
      <APIProviderWorkspace
        onOpenCLITools={onOpenCLITools}
        provider={vm.currentProvider}
        targets={providerTargets}
        agents={agents}
        onClearNotice={noopClear}
        onNotice={state.showNotice}
        onError={state.setErrMsg}
        onSnapshot={state.applySnap}
        busyReorder={state.busyReorder}
        onReorderKeys={(ids) => void state.handleReorderProviderKeys(vm.currentProvider!.id, ids)}
        onOpenAddKey={(prov) => openAddModal(undefined, undefined, "", "provider", prov)}
        onProviderDeleted={(nextSnap) => {
          state.applySnap(nextSnap);
          const nextProvs = nextSnap.providers ?? [];
          if (nextProvs.length > 0) {
            state.setSelection({ kind: "provider", id: nextProvs[0].id });
          } else if (vm.loggedAdapters.length > 0) {
            state.setSelection({ kind: "adapter", id: vm.loggedAdapters[0].id });
          } else {
            state.setSelection({ kind: "adapter", id: vm.unloggedAdapters[0]?.id ?? "" });
          }
        }}
        onAccountsChanged={onAccountsChanged}
      />
    );
  }
  if (!vm.currentCap) {
    return (
      <div className="empty-stage">
        <div className="empty-stage-title">{L("暂无受支持的 CLI", "No supported CLIs")}</div>
      </div>
    );
  }
  return (
    <PlatformAccountsWorkspace
      snap={state.snap}
      cap={vm.currentCap}
      platformAccounts={vm.platformAccounts}
      previousLogins={vm.previousLogins}
      agents={agents}
      initialFocusAccountId={initialProvider?.kind === "account" ? initialProvider.id : undefined}
      switchTick={state.switchTick}
      busySwitchId={state.busySwitchId}
      busyRefreshAll={state.busyRefreshAll}
      busyRefreshIds={state.busyRefreshIds}
      busyRediscover={state.busyRediscover}
      busyImport={state.busyImport}
      onOpenAdd={(adapterId, mode, alias) =>
        openAddModal(adapterId, mode, alias ?? "", "account", null, true)
      }
      onToggleAutoSwitch={(adapter) => void state.handleToggleAutoSwitch(adapter)}
      onRediscoverLive={(adapter) => void state.handleRediscoverLive(adapter)}
      onImportMagpie={() => void state.importMagpie(false).catch(() => {})}
      onSwitch={(id) => void state.handleSwitch(id)}
      onRefreshOne={(id) => void state.handleRefreshOne(id)}
      onOpenTrend={onOpenTrend}
      onCommitAlias={state.handleCommitAlias}
      onToggleInPool={state.handleToggleInPool}
      onDelete={state.handleDelete}
      busyReorder={state.busyReorder}
      onReorder={(ids) => void state.handleReorderAccounts(vm.currentCap!.id, ids)}
    />
  );
}

function useAccountsRailHandlers(
  state: ReturnType<typeof useAccountsSnapshot>,
  vm: ReturnType<typeof useAccountsViewModel>,
  setAddModal: React.Dispatch<React.SetStateAction<AddModalRequest | null>>,
) {
  const { selection, setSelection } = state;

  const openAddModal = useCallback(
    (
      adapterId?: string,
      mode?: AddTabMode,
      presetAlias = "",
      entityKind?: AddEntityKind,
      keyTargetProvider?: APIProviderView | null,
      lockAdapter = false,
    ) => {
      const preferred = adapterId || vm.currentAdapterId;
      const target = vm.addableAdapters.some((a) => a.id === preferred)
        ? preferred
        : vm.addableAdapters[0]?.id ?? "codex";
      setAddModal({
        adapterId: target,
        mode,
        presetAlias,
        entityKind: entityKind ?? (keyTargetProvider || selection.kind === "provider" ? "provider" : "account"),
        keyTargetProvider: keyTargetProvider ?? null,
        lockAdapter: lockAdapter && !keyTargetProvider,
      });
    },
    [vm.currentAdapterId, vm.addableAdapters, selection.kind, setAddModal],
  );

  const handleSelectAdapter = useCallback(
    (id: string) => {
      setSelection({ kind: "adapter", id });
    },
    [setSelection],
  );

  const handleSelectProvider = useCallback(
    (id: string) => {
      setSelection({ kind: "provider", id });
    },
    [setSelection],
  );

  const handleCloseAddModal = useCallback(() => setAddModal(null), [setAddModal]);

  return { openAddModal, handleSelectAdapter, handleSelectProvider, handleCloseAddModal };
}

export function AccountsSettingsTab({
  agents,
  onOpenTrend,
  initialProvider,
  initialAdapter,
  onFinishSetup,
  onOpenCLITools,
  onClose,
  onAccountsChanged,
}: AccountsSettingsTabProps) {
  const { L } = useI18n();
  const remaining = useQuotaDisplay();
  const [addModal, setAddModal] = useState<AddModalRequest | null>(null);
  const handleRequestAddModal = useCallback((req: AddModalRequest) => setAddModal(req), []);

  const state = useAccountsSnapshot({
    initialProvider,
    initialAdapter,
    onAccountsChanged,
    onRequestAddModal: handleRequestAddModal,
  });
  const vm = useAccountsViewModel(state, agents);
  const { snap, loading, selection, setSelection, accounts, providers, adapterMap } = state;
  const { openAddModal, handleSelectAdapter, handleSelectProvider, handleCloseAddModal } =
    useAccountsRailHandlers(state, vm, setAddModal);

  return (
    <div className="acct-wrap">
      <SettingsHeader
        title={L("账号与密钥", "Accounts & API Keys")}
        onClose={onClose}
        actions={
          <AccountsHeaderActions
            remaining={remaining}
            magpieImportCount={snap?.magpieImportCount ?? 0}
            busyImport={state.busyImport}
            busyRefreshAll={state.busyRefreshAll}
            refreshDisabled={accounts.length === 0 && providers.length === 0}
            onImport={() => void state.importMagpie(false).catch(() => {})}
            onRefreshAll={() => void state.handleRefreshAll()}
          />
        }
      />

      <div className="acct-split">
        <AccountsRail
          loading={loading}
          selection={selection}
          currentAdapterId={vm.currentAdapterId}
          loggedAdapters={vm.loggedAdapters}
          unloggedAdapters={vm.unloggedAdapters}
          accountsByAdapter={vm.accountsByAdapter}
          providers={providers}
          addDisabled={vm.addableAdapters.length === 0}
          onSelectAdapter={handleSelectAdapter}
          onSelectProvider={handleSelectProvider}
          onAddProviderKey={() => openAddModal(undefined, undefined, "", "provider")}
          onAddAny={() => openAddModal(vm.currentCap?.id)}
        />

        <div className={vm.currentProvider ? "acct-main" : "acct-main acct-platform"}>
          <AccountsMainWorkspace
            state={state}
            vm={vm}
            agents={agents}
            initialProvider={initialProvider}
            onOpenTrend={onOpenTrend}
            onOpenCLITools={onOpenCLITools}
            onAccountsChanged={onAccountsChanged}
            openAddModal={openAddModal}
          />
        </div>
      </div>

      {addModal && (
        <AddAccountModal
          request={addModal}
          snap={snap}
          adapterMap={adapterMap}
          addableAdapters={vm.addableAdapters}
          providerPresets={snap?.providerPresets ?? []}
          providerTargets={snap?.providerTargets ?? []}
          onClose={() => {
            handleCloseAddModal();
            if (initialAdapter === "deepseek" && addModal.initialPreset === "deepseek" && addModal.adapterId === "deepseek") onFinishSetup?.();
          }}
          onOpenCLITools={onOpenCLITools}
          onApplySnap={state.applySnap}
          onSelectAdapter={(adapterId) => setSelection({ kind: "adapter", id: adapterId })}
          onSelectProvider={(providerId) => setSelection({ kind: "provider", id: providerId })}
          onReloadAccounts={state.loadAccounts}
          onImportMagpie={() => state.importMagpie(true)}
          onNotice={state.showNotice}
          onAccountsChanged={onAccountsChanged}
        />
      )}
    </div>
  );
}
