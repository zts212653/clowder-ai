import { useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import type { Locale } from "../../lib/api";
import { createI18nContextValue, useI18n } from "../../lib/i18n";
import { canConfirmReset, clearResetStorage, showResetProgress } from "../../lib/factoryReset";
import { requestFactoryReset, waitForRestartRecovery, type ResetTopic } from "../../lib/desktopSystem";

export function FactoryResetModal({ dir, pid, onCancel, onOpenTopic }: {
  dir: string;
  pid: number;
  onCancel: () => void;
  onOpenTopic?: (id: string) => void;
}) {
  const { L, resolvedLocale } = useI18n();
  const dialog = useRef<HTMLDialogElement>(null);
  const cancel = useRef<HTMLButtonElement>(null);
  const [phrase, setPhrase] = useState("");
  const [pending, setPending] = useState(false);
  const [error, setError] = useState("");
  const [topics, setTopics] = useState<ResetTopic[]>([]);
  useEffect(() => {
    const el = dialog.current!;
    el.showModal();
    cancel.current?.focus();
    return () => el.close();
  }, []);

  async function submit() {
    if (pending || !canConfirmReset(phrase)) return;
    setPending(true);
    setError("");
    setTopics([]);
    try {
      const busy = await requestFactoryReset(phrase, dir);
      if (!busy) {
        showResetProgress(pid, dir, resolvedLocale);
        return;
      }
      setTopics(busy);
      setPhrase("");
    } catch (e) {
      setError(String(e));
    }
    setPending(false);
  }

  return createPortal(<dialog ref={dialog} className="modal factory-reset" aria-labelledby="reset-title"
    onCancel={e => { e.preventDefault(); if (!pending) onCancel(); }}
    onKeyDown={e => {
      e.stopPropagation();
      if (e.key === "Enter" && !e.nativeEvent.isComposing) e.preventDefault();
    }}>
    <h3 id="reset-title">{L("永久清除全部 Clowder 数据？", "Permanently erase all Clowder data?")}</h3>
    <strong style={{ color: "var(--danger)" }}>{L("操作不可撤销。请核对数据目录", "This cannot be undone. Check the data folder")}</strong>
    <code style={{ wordBreak: "break-all" }}>{dir}</code>
    <div className="factory-reset-scope">
      <div><strong>{L("将被永久清除", "Permanently erased")}</strong>
        <div>{L("全部项目记录、话题、记忆、附件、作品、账号副本、插件、设置、日志和本站浏览器数据", "Project records, topics, memory, files, works, account copies, plugins, settings, logs and site data")}</div></div>
      <div><strong>{L("绝对保留", "Preserved")}</strong>
        <div>{L("外部项目文件、Git 分支和工作树、外部 CLI 登录、程序本体和开机自启", "External files, Git branches and worktrees, CLI logins, application and launch at startup")}</div></div>
    </div>
    <div className="general-row-hint">{L("重启后仍会自动检测本机已装 CLI。", "Installed CLIs will still be detected after restart.")}</div>
    {topics.length > 0 && <div role="alert" className="factory-reset-busy">
      {L("话题仍在运行，结束后再试。", "Try again after active topics finish.")}
      {topics.map(t => <div key={t.id}><span>{t.title || t.id}</span>
        <button type="button" className="btn btn-sm" onClick={() => onOpenTopic?.(t.id)}>{L("前往话题 →", "Open topic →")}</button>
      </div>)}
    </div>}
    {error && <div role="alert">{error}</div>}
    <label className="field">{L("输入 RESET 确认永久清除（区分大小写，回车不会提交）", "Type RESET to confirm (case-sensitive, Enter won’t submit)")}
      <input autoComplete="off" spellCheck={false} disabled={pending} value={phrase} onChange={e => setPhrase(e.target.value)} />
    </label>
    <div className="general-row-ctrl" style={{ justifyContent: "flex-end", flexWrap: "wrap" }}>
      <button ref={cancel} type="button" className="btn" disabled={pending} onClick={onCancel}>{L("取消", "Cancel")}</button>
      <button type="button" className="btn danger-fill" disabled={pending || !canConfirmReset(phrase)}
        onClick={() => void submit()}>{L("确认清除并重启", "Erase and restart")}</button>
    </div>
  </dialog>, document.body);
}

export function ResetProgress({ pid, dir, locale }: { pid: number; dir: string; locale: Locale }) {
  const { L } = createI18nContextValue(locale, locale);
  const [timeout, setTimeoutReached] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => {
    void clearResetStorage(localStorage, sessionStorage, indexedDB).catch(e => setError(String(e)));
    void waitForRestartRecovery(pid).then(ok => {
      if (ok) window.location.replace("/");
      else setTimeoutReached(true);
    });
  }, [pid]);
  return <div className="modal-backdrop" style={{ background: "var(--paper)" }}>
    <div className="modal" role="status">
      <h3>{L("正在清除数据并重启…", "Clearing data and restarting…")}</h3>
      <div>{L("已接受清理请求。正在等待旧进程退出、清理完成并重新启动。", "Request accepted. Waiting for shutdown, cleanup and restart.")}</div>
      {error && <div role="alert">{error}</div>}
      {timeout && <>
        {L("尚未检测到重启完成。", "Restart has not been detected yet.")}
        <code style={{ overflowWrap: "anywhere" }}>{dir}</code>
        <p>{L("如果重新加载后仍无响应，请手动重启应用。", "If reloading does not help, restart the app manually.")}</p>
        <button className="btn" onClick={() => window.location.replace("/")}>{L("手动刷新页面", "Refresh page")}</button>
      </>}
    </div>
  </div>;
}
