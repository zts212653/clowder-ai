import { X } from "lucide-react";
import type { Dispatch, SetStateAction } from "react";
import type { LibraryImportMagpieResult } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { tildePath } from "./helpers";

export interface MagpieModalState {
  preview: LibraryImportMagpieResult | null;
  takeover: boolean;
}

interface MagpieImportModalProps {
  magpieModal: MagpieModalState | null;
  setMagpieModal: Dispatch<SetStateAction<MagpieModalState | null>>;
  onConfirm: () => Promise<void>;
}

export function MagpieImportModal({
  magpieModal,
  setMagpieModal,
  onConfirm,
}: MagpieImportModalProps) {
  const { L } = useI18n();
  const handleConfirmMagpieImport = onConfirm;
  return (
    <>
  {/* Magpie Import & Takeover Confirmation Modal */}
  {magpieModal && (
    <div className="modal-backdrop" onClick={() => setMagpieModal(null)}>
      <div
        className="lib-modal"
        style={{ width: "min(480px, 100%)" }}
        onClick={(e) => e.stopPropagation()}
      >
        <div className="modal-head lib-modal-head">
          <span className="modal-title">{L("从 Magpie 导入并接管资源库", "Import & Take Over Library from Magpie")}</span>
          <button type="button" className="lib-icon-btn" onClick={() => setMagpieModal(null)}>
            <X size={15} />
          </button>
        </div>
        <div className="modal-body lib-modal-body" style={{ display: "flex", flexDirection: "column", gap: 12 }}>
          <div style={{ fontSize: "0.92857rem" }}>
            {L(
              <>已扫描 <span className="lib-mono">{tildePath(magpieModal.preview?.sourceDir)}</span>：</>,
              <>Scanned <span className="lib-mono">{tildePath(magpieModal.preview?.sourceDir)}</span>:</>,
            )}
          </div>
          <div className="lib-summary-box">
            <div>{L(`• 指令集：${magpieModal.preview?.setsImported ?? 0} 套`, `• Instruction sets: ${magpieModal.preview?.setsImported ?? 0}`)}</div>
            <div>{L(`• MCP 服务器：${magpieModal.preview?.mcpImported ?? 0} 个`, `• MCP servers: ${magpieModal.preview?.mcpImported ?? 0}`)}</div>
            <div>{L(`• Skills：${magpieModal.preview?.skillsImported ?? 0} 个`, `• Skills: ${magpieModal.preview?.skillsImported ?? 0}`)}</div>
            <div>{L(`• 项目配置：${magpieModal.preview?.projectsImported ?? 0} 个`, `• Project configs: ${magpieModal.preview?.projectsImported ?? 0}`)}</div>
          </div>
          <label className="lib-check-label" style={{ alignItems: "flex-start" }}>
            <input
              type="checkbox"
              style={{ marginTop: 3 }}
              checked={magpieModal.takeover}
              onChange={(e) =>
                setMagpieModal((prev) => (prev ? { ...prev, takeover: e.target.checked } : null))
              }
            />
            <span>
              {L(
                "导入后立即执行一次接管同步（原地替换旧的 Magpie 标记块与软链，保留各 Agent 自有配置，修改前自动备份）",
                "Run a takeover sync right after import (replaces old Magpie marker blocks and symlinks in place while preserving each agent's own settings, backed up first)",
              )}
            </span>
          </label>
        </div>
        <div className="modal-foot lib-modal-foot">
          <button type="button" className="btn ghost btn-sm" onClick={() => setMagpieModal(null)}>
            {L("取消", "Cancel")}
          </button>
          <button
            type="button"
            className="btn primary btn-sm"
            onClick={() => void handleConfirmMagpieImport()}
          >
            {L("确认导入", "Confirm import")}
          </button>
        </div>
      </div>
    </div>
  )}
    </>
  );
}
