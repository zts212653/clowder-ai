import { createContext, useContext, useSyncExternalStore } from "react";
import { api, type Agent, type StorageEntry, type WorktreeCleanupResult } from "../lib/api";
import { useI18n } from "../lib/i18n";
import { branchReceipt } from "../ui/WorktreePRHint";
import { canRevealStorage, type buildCleanupReceipt, type createCleanupStore } from "../lib/storage";
import { AgentAvatar, AVATAR_SIZE } from "../ui/AgentAvatar";

export type Failure = WorktreeCleanupResult & { path: string; bytes: number };
export type Receipt = ReturnType<typeof buildCleanupReceipt>;
export const CleanupContext = createContext<{
  store: ReturnType<typeof createCleanupStore>;
  failures: Map<string, Failure>;
  dismiss: (path?: string) => void;
  scan: () => void;
  scanUntracked?: () => void;
  error: (message: string) => void;
}>(null!);

function locate(path?: string) {
  if (path) document.querySelector<HTMLElement>('[data-storage-path="' + CSS.escape(path) + '"]')?.scrollIntoView({ block: "center" });
}

export function useCleanupRow(path: string) {
  const { store, failures } = useContext(CleanupContext);
  const phase = useSyncExternalStore(store.subscribe, () => {
    const p = store.get();
    return p?.currentPath === path ? p.phase : undefined;
  });
  const { L } = useI18n();
  const label = phase === "checking" ? L("正在检查…", "Checking…")
    : phase === "removing" ? L("正在清理…", "Removing…")
    : phase === "diagnosing" ? L("正在诊断…", "Diagnosing…")
    : "";
  return { label, failure: failures.get(path) };
}

export function CleanupBar({ receipt, busy, onLocate }: {
  receipt?: Receipt; busy: boolean; onLocate: (path: string) => void;
}) {
  const { store, dismiss, scan, scanUntracked, error } = useContext(CleanupContext);
  const p = useSyncExternalStore(store.subscribe, store.get);
  const { L } = useI18n();
  const current = p?.currentPath;
  const name = current?.split(/[\\/]/).pop();
  const first = receipt?.skipped.find(r => r.path);
  const hasPartial = Boolean(receipt?.skipped.some(r => r.reason === "partial_removed"));
  if (!p && !receipt) return null;
  return <div className="storage-receipt storage-sticky" role="status">
    {p ? <>
      <div className="storage-line">
        <span>{L("已处理", "Processed")} {p.completed}/{p.total}</span>
        <span>{L("已清理 " + p.removed + " 项", "Removed " + p.removed)}{!!p.skipped && L(" · 跳过 " + p.skipped + " 项", " · Skipped " + p.skipped)}</span>
      </div>
      <div className="storage-meter" aria-hidden="true">
        <span style={{ width: 100 * p.removed / p.total + "%", background: "var(--green)" }} />
        <span style={{ width: 100 * p.skipped / p.total + "%", background: "var(--amber)" }} />
      </div>
      <div className="storage-line">
        {p.completed < p.total && <span title={current}>{p.phase === "checking" ? L("正在检查", "Checking") : p.phase === "diagnosing" ? L("正在诊断", "Diagnosing") : L("正在清理", "Removing")}{name && " · " + name}</span>}
      {p.completed + 1 < p.total && <button className="storage-link" disabled={p.stopping}
        onClick={() => void api.stopStorageCleanup().catch(err => error(String(err)))}>
        {p.stopping ? L("当前项完成后停止", "Stopping after this item") : L("停止后续清理", "Stop after this item")}
      </button>}
      </div>
    </> : receipt && <>
      <div className="storage-line">
        {receipt.uncertain ? <span>{L("连接中断 · 清理结果待核验", "Disconnected · Result unverified")}</span> : <span>
          {receipt.remaining ? L("已停止 · 共 " + receipt.total + " 项", "Stopped · Total " + receipt.total) : L("已处理 ", "Processed ") + receipt.total + "/" + receipt.total}
          {L(" · 已清理 " + receipt.removed + " 项", " · Removed " + receipt.removed)}
          {!!receipt.skipped.length && L(" · 跳过 " + receipt.skipped.length + " 项", " · Skipped " + receipt.skipped.length)}
          {!!receipt.remaining && L(" · 未开始 " + receipt.remaining + " 项", " · Not started " + receipt.remaining)}</span>}
        {first && <button className="storage-link" onClick={() => onLocate(first.path)}>{L("定位跳过项", "First failure")}</button>}
        {hasPartial && scanUntracked && <button className="storage-link" disabled={busy} onClick={scanUntracked}>{L("扫描未登记目录", "Scan unregistered")}</button>}
        <button className="storage-link" disabled={busy} onClick={scan}>{L("重新扫描", "Rescan")}</button>
        {!receipt.uncertain && <button onClick={() => dismiss()}>{L("收起", "Dismiss")}</button>}
      </div>
      {receipt.kept.map((line, i) => <div key={i}>{line.name && line.name + " · "}{branchReceipt(line.result)}</div>)}
    </>}
  </div>;
}

export function CleanupFailure({ failure: r, entry, reasons, agents, busy, onTopic, onReveal }: {
  failure: Failure; entry: StorageEntry; reasons: Record<string, string>; agents: Agent[];
  busy: boolean; onTopic: (id: string) => void; onReveal: () => void;
}) {
  const { scan, scanUntracked, dismiss, store } = useContext(CleanupContext);
  const { L } = useI18n();
  return <div className="storage-failure" role="status">
    <div>{reasons[r.reason ?? ""] ?? reasons.check_failed} {r.file} {r.process} {r.pid}
      {r.probeUnavailable && L("（未安装 lsof）", " (lsof unavailable)")}</div>
    <div className="storage-line">
      {agents.filter(a => r.agentIds?.includes(a.id)).map(a => <AgentAvatar key={a.id} agent={a} size={AVATAR_SIZE.compact} />)}
      {r.topicId && <button className="storage-link" onClick={() => onTopic(r.topicId!)}>{L("前往话题", "Open topic")}</button>}
      {r.reason === "cleaning_busy" && store.get()?.currentPath && <button className="storage-link" onClick={() => locate(store.get()?.currentPath)}>{L("查看当前任务", "Current task")}</button>}
      {r.reason === "partial_removed" && scanUntracked && <button className="storage-link" disabled={busy} onClick={scanUntracked}>{L("扫描未登记目录", "Scan unregistered")}</button>}
      {r.pathExists !== false && canRevealStorage(entry) && <button className="storage-link" disabled={busy} onClick={onReveal}>{L("在文件夹中显示", "Show in folder")}</button>}
      <button className="storage-link" disabled={busy} onClick={scan}>{L("重新扫描", "Rescan")}</button>
      <button onClick={() => dismiss(entry.path)}>{L("收起", "Dismiss")}</button>
    </div>
  </div>;
}
