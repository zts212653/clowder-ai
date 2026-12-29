import { ChevronDown, FolderOpen } from "lucide-react";
import { useState } from "react";
import { useI18n } from "../../lib/i18n";
import { type DesktopSystemState, openLocalSystemPath } from "../../lib/desktopSystem";
import { FactoryResetModal } from "./FactoryResetModal";

export function DeveloperOptionsSection({ state, pid, onOpenTopic, onRequestLegacyMigration }: {
  state: DesktopSystemState | null;
  pid: number;
  onRequestLegacyMigration?: () => void;
  onOpenTopic?: (id: string) => void;
}) {
  const { L } = useI18n();
  const [open, setOpen] = useState(false);
  const [target, setTarget] = useState("");
  const [error, setError] = useState("");
  const dir = state?.dataDir;
  const enabled = state?.mode === "embedded" && state.canFactoryReset && dir;
  return <>
    <div className="inset-div" />
    <button type="button" className="general-inset-row general-migration-toggle" aria-expanded={open}
      onClick={() => setOpen(!open)}>
      <div className="general-row-copy">
        <div className="general-row-inline">
          <span className="general-row-title">{L("开发者选项", "Developer options")}</span>
          <span className="general-row-hint">{L("清除数据，模拟首次使用", "Clear data to simulate first use")}</span>
        </div>
      </div>
      <span className="general-migration-caret" aria-hidden="true">
        <ChevronDown size={14} className={open ? "is-open" : undefined} />
      </span>
    </button>
    {open && <div className="general-inset-row general-runtime-row factory-reset-options">
      <div className="general-row-copy">
        <div className="general-row-title">{L("数据目录", "Data folder")}</div>
        <div className="general-row-hint" style={{ wordBreak: "break-all" }}>{dir || "—"}</div>
        {!enabled && <div className="general-row-hint">{state?.mode === "attached"
          ? L("当前连接外置服务，无法清除数据。", "Reset unavailable while using an external service.")
          : L("仅本机桌面端内置服务可用。", "Requires the local desktop app with its embedded service.")}</div>}
        {error && <div role="alert">{error}</div>}
      </div>
      <div className="general-row-ctrl general-runtime-ctrl">
        {dir && <button type="button" className="btn btn-sm" onClick={() => {
          setError("");
          void openLocalSystemPath("data_dir").catch(e => setError(String(e)));
        }}><FolderOpen size={12} />{L("打开目录", "Open folder")}</button>}
        <button type="button" className="btn btn-sm danger" disabled={!enabled}
          onClick={() => setTarget(dir || "")}>{L("清除全部数据并重启…", "Clear all data and restart…")}</button>
      </div>
    </div>}
    {open && onRequestLegacyMigration && <>
      <div className="inset-div" />
      <div className="general-inset-row general-runtime-row">
        <div className="general-row-copy">
          <div className="general-row-inline">
            <span className="general-row-title">{L("旧版 Clowder AI", "Legacy Clowder AI")}</span>
            <span className="general-row-hint">{L("扫描默认目录或指定路径导入旧版数据", "Scan default folders or pick a path to import legacy data")}</span>
          </div>
        </div>
        <div className="general-row-ctrl general-runtime-ctrl">
          <button type="button" className="btn btn-sm" onClick={onRequestLegacyMigration}>
            <FolderOpen size={12} />{L("从旧版目录搬家…", "Move from legacy folder…")}
          </button>
        </div>
      </div>
    </>}
    {target && <FactoryResetModal dir={target} pid={pid} onCancel={() => setTarget("")} onOpenTopic={onOpenTopic} />}
  </>;
}
