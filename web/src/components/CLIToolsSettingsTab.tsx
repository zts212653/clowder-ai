import { ChevronDown } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import type { Agent, CLIUpdateStatus, CLIWorkingTopicRef } from "../lib/api";
import {
  cancelOneCLI,
  checkCLIUpdatesNow,
  fetchCLIUpdatesOnce,
  getCLIUpdateState,
  installOneCLI,
  setCLIAutoCheck,
  subscribeCLIUpdateState,
  upgradeAllCLIsNow,
  upgradeOneCLI,
} from "../lib/cliUpdate";
import { useI18n } from "../lib/i18n";
import {
  CLIBatchSummaryBanners,
  CLIInstalledRow,
  CLIMissingRow,
} from "./CLIToolsSettingsParts";
import { SettingsHeader } from "../ui/SettingsHeader";
import { RefreshSpinner } from "../ui/WorkingIndicator";
import "./CLIToolsSettingsTab.css";

interface CLIToolsSettingsTabProps {
  focusAdapter?: string;
  agents: Agent[];
  onClose: () => void;
  onUpgraded?: () => void;
}

function useCLIToolsActions(autoCheck: boolean, setShowMissing: (v: boolean) => void) {
  const [savingAuto, setSavingAuto] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [installConfirmId, setInstallConfirmId] = useState<string | null>(null);
  const [cancellingIds, setCancellingIds] = useState<Set<string>>(() => new Set());
  const cancellingIdsRef = useRef<Set<string>>(new Set());
  const [warnConfirm, setWarnConfirm] = useState<{ id: string; topics: CLIWorkingTopicRef[] } | null>(null);

  const handleToggleAutoCheck = async () => {
    setSavingAuto(true);
    try { await setCLIAutoCheck(!autoCheck); }
    finally { setSavingAuto(false); }
  };

  const handleUpgradeOne = async (c: CLIUpdateStatus, force = false) => {
    if (!force && c.workingTopics && c.workingTopics.length > 0) {
      setWarnConfirm({ id: c.id, topics: c.workingTopics });
      return;
    }
    setWarnConfirm(null);
    const res = await upgradeOneCLI(c.id, force);
    if (!res.ok && res.workingTopics.length > 0) {
      setWarnConfirm({ id: c.id, topics: res.workingTopics });
    }
  };

  const handleCopy = (id: string, text: string) => {
    if (!text) return;
    navigator.clipboard?.writeText(text).catch(() => {});
    setCopiedId(id);
    window.setTimeout(() => setCopiedId((cur) => (cur === id ? null : cur)), 1500);
  };

  const handleInstallOne = async (id: string) => {
    setInstallConfirmId(null);
    setShowMissing(true);
    await installOneCLI(id);
  };

  const handleCancelOne = async (id: string) => {
    if (cancellingIdsRef.current.has(id)) return;
    cancellingIdsRef.current.add(id);
    setCancellingIds(new Set(cancellingIdsRef.current));
    try { await cancelOneCLI(id); }
    finally {
      cancellingIdsRef.current.delete(id);
      setCancellingIds(new Set(cancellingIdsRef.current));
    }
  };

  return {
    savingAuto, copiedId, installConfirmId, setInstallConfirmId, cancellingIds,
    warnConfirm, setWarnConfirm, handleToggleAutoCheck, handleUpgradeOne,
    handleCopy, handleInstallOne, handleCancelOne,
  };
}

function CLIToolsHeaderActions({
  autoCheck, checking, savingAuto, onToggleAuto, onCheckAgain,
}: {
  autoCheck: boolean;
  checking: boolean;
  savingAuto: boolean;
  onToggleAuto: () => void;
  onCheckAgain: () => void;
}) {
  const { L } = useI18n();
  return (
    <>
      <button
        type="button" className="btn ghost btn-sm" disabled={savingAuto}
        title={L("开启后后台每 15 分钟静默检测本机 CLI 新版本，仅提醒不自动升级", "Silently checks local CLIs for updates every 15 minutes (notifies only, never auto-upgrades)")}
        onClick={onToggleAuto}
      >
        <span className={`cli-autocheck-dot${autoCheck ? " is-on" : ""}`} aria-hidden="true" />
        <span>{L(`自动检测：${autoCheck ? "开" : "关"}`, `Auto-check: ${autoCheck ? "On" : "Off"}`)}</span>
      </button>
      <button type="button" className="btn ghost btn-sm" disabled={checking} onClick={onCheckAgain}>
        <RefreshSpinner active={checking} size={12} />
        <span>{checking ? L("检测中…", "Checking…") : L("重新检测", "Check again")}</span>
      </button>
    </>
  );
}

function useCLIToolsViewModel(
  clis: CLIUpdateStatus[],
  batch: ReturnType<typeof getCLIUpdateState>["snapshot"]["batch"],
  agents: Agent[],
  showMissing: boolean,
  onUpgraded?: () => void,
) {
  const prevBusyRef = useRef(false);
  const busyCLIs = useMemo(
    () => clis.filter((c) => c.state === "installing" || c.state === "updating" || c.state === "verifying"),
    [clis],
  );
  const anyBusy = Boolean(batch?.running) || busyCLIs.length > 0;
  useEffect(() => {
    if (prevBusyRef.current && !anyBusy) onUpgraded?.();
    prevBusyRef.current = anyBusy;
  }, [anyBusy, onUpgraded]);

  const agentsByAdapter = useMemo(() => {
    const map = new Map<string, Agent[]>();
    for (const a of agents) {
      const list = map.get(a.adapter) ?? [];
      list.push(a);
      map.set(a.adapter, list);
    }
    return map;
  }, [agents]);

  const installed = useMemo(() => clis.filter((c) => c.installed), [clis]);
  const missing = useMemo(() => clis.filter((c) => !c.installed), [clis]);
  const anyMissingActive = useMemo(
    () => missing.some((c) => c.state === "installing" || c.state === "verifying" || c.state === "error"),
    [missing],
  );
  const isMissingExpanded = showMissing || installed.length === 0 || anyMissingActive;
  const updatable = useMemo(
    () => installed.filter((c) => c.updateAvailable && c.state !== "installing" && c.state !== "updating" && c.state !== "verifying"),
    [installed],
  );

  const showBatchRunning = Boolean(batch?.running);
  const showBatchResult = !showBatchRunning && Boolean(
    batch && ((batch.changed && batch.changed.length > 0) || (batch.skipped && batch.skipped.length > 0) || (batch.failed && batch.failed.length > 0)),
  );
  const showBatchPrompt = !showBatchRunning && !showBatchResult && updatable.length >= 2;
  const hasTopPrimaryCTA = showBatchPrompt || (showBatchResult && updatable.length >= 2);

  return {
    busyCLIs, anyBusy, agentsByAdapter, installed, missing, isMissingExpanded,
    updatable, showBatchRunning, showBatchResult, showBatchPrompt, hasTopPrimaryCTA,
  };
}

function CLIToolsListSections({
  vm, act, focusAdapter, expandedId, setExpandedId, setShowMissing, focusRow,
}: {
  vm: ReturnType<typeof useCLIToolsViewModel>;
  act: ReturnType<typeof useCLIToolsActions>;
  focusAdapter?: string;
  expandedId: string | null;
  setExpandedId: (id: string | null) => void;
  setShowMissing: React.Dispatch<React.SetStateAction<boolean>>;
  focusRow: (row: HTMLDivElement | null) => void;
}) {
  const { L } = useI18n();
  return (
    <>
      <div className="sec-head">
        <span>{L(`已安装（${vm.installed.length}）`, `Installed (${vm.installed.length})`)}</span>
        <span className="sec-head-note">{L("点击条目查看路径与升级命令", "Click a row to view path and upgrade command")}</span>
      </div>

      {vm.installed.length > 0 ? (
        <div className="inset-group">
          {vm.installed.map((c, idx) => (
            <CLIInstalledRow
              key={c.id} c={c} idx={idx} expanded={expandedId === c.id}
              isFocused={focusAdapter === c.id} focusRow={focusRow}
              rowAgents={vm.agentsByAdapter.get(c.id) ?? []} hasTopPrimaryCTA={vm.hasTopPrimaryCTA}
              isCancelling={act.cancellingIds.has(c.id)} copiedId={act.copiedId}
              warnTopics={act.warnConfirm?.id === c.id ? act.warnConfirm.topics : null}
              onToggleExpand={() => setExpandedId(expandedId === c.id ? null : c.id)}
              onCancel={() => void act.handleCancelOne(c.id)}
              onUpgrade={(force) => void act.handleUpgradeOne(c, force)}
              onDismissWarn={() => act.setWarnConfirm(null)} onCopy={act.handleCopy}
            />
          ))}
        </div>
      ) : (
        <div className="cli-empty-note">{L("未检测到本机已安装的内置 CLI", "No built-in CLIs detected on this machine")}</div>
      )}

      {vm.missing.length > 0 && (
        <>
          <button type="button" className="sec-head cli-missing-toggle" aria-expanded={vm.isMissingExpanded} onClick={() => setShowMissing((v) => !v)}>
            <ChevronDown size={12} className={`cli-missing-chev${vm.isMissingExpanded ? " is-open" : ""}`} />
            <span>{L(`未安装（${vm.missing.length}）`, `Not installed (${vm.missing.length})`)}</span>
          </button>

          {vm.isMissingExpanded && (
            <div className="inset-group cli-missing-group">
              {vm.missing.map((c, idx) => {
                const isInstalling = c.state === "installing" || c.state === "verifying";
                return (
                  <CLIMissingRow
                    key={c.id} c={c} idx={idx} isFocused={focusAdapter === c.id} focusRow={focusRow}
                    isCancelling={act.cancellingIds.has(c.id)}
                    isConfirming={act.installConfirmId === c.id && !isInstalling}
                    copiedId={act.copiedId} onCancel={() => void act.handleCancelOne(c.id)}
                    onCopy={act.handleCopy}
                    onToggleConfirm={() => act.setInstallConfirmId(act.installConfirmId === c.id && !isInstalling ? null : c.id)}
                    onCancelConfirm={() => act.setInstallConfirmId(null)}
                    onInstall={() => void act.handleInstallOne(c.id)}
                  />
                );
              })}
            </div>
          )}
        </>
      )}
    </>
  );
}

export function CLIToolsSettingsTab({
  focusAdapter, agents, onClose, onUpgraded,
}: CLIToolsSettingsTabProps) {
  const { L } = useI18n();
  const view = useSyncExternalStore(subscribeCLIUpdateState, getCLIUpdateState, getCLIUpdateState);
  const { snapshot, loaded, actionError } = view;
  const clis = snapshot.clis ?? [];

  const [expandedId, setExpandedId] = useState<string | null>(focusAdapter ?? null);
  const [showMissing, setShowMissing] = useState(Boolean(focusAdapter));
  const focusRow = useCallback((row: HTMLDivElement | null) => {
    if (!row) return;
    row.focus({ preventScroll: true });
    row.scrollIntoView({ block: "center" });
  }, []);
  const act = useCLIToolsActions(Boolean(snapshot.autoCheck), setShowMissing);

  useEffect(() => { void fetchCLIUpdatesOnce(); }, []);

  const vm = useCLIToolsViewModel(clis, snapshot.batch, agents, showMissing, onUpgraded);

  return (
    <div className="cli-tab-wrap">
      <SettingsHeader
        title={L("CLI 工具", "CLI Tools")} onClose={onClose}
        actions={
          <CLIToolsHeaderActions
            autoCheck={Boolean(snapshot.autoCheck)} checking={Boolean(snapshot.checking)}
            savingAuto={act.savingAuto}
            onToggleAuto={() => void act.handleToggleAutoCheck()}
            onCheckAgain={() => void checkCLIUpdatesNow(true)}
          />
        }
      />

      <div className="settings-body">
        <CLIBatchSummaryBanners
          actionError={actionError} batch={snapshot.batch} busyCLIs={vm.busyCLIs} updatable={vm.updatable}
          anyBusy={vm.anyBusy} showBatchRunning={vm.showBatchRunning} showBatchResult={vm.showBatchResult}
          showBatchPrompt={vm.showBatchPrompt} onUpgradeAll={() => void upgradeAllCLIsNow(false)}
        />

        {!loaded && clis.length === 0 ? (
          <div className="cli-empty-note">{L("正在读取本机 CLI 版本信息…", "Loading local CLI versions…")}</div>
        ) : (
          <CLIToolsListSections
            vm={vm} act={act} focusAdapter={focusAdapter}
            expandedId={expandedId} setExpandedId={setExpandedId}
            setShowMissing={setShowMissing} focusRow={focusRow}
          />
        )}
      </div>
    </div>
  );
}
