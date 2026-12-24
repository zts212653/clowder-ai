import { FolderPlus } from "lucide-react";
import { api } from "../../lib/api";
import { useI18n } from "../../lib/i18n";

interface SkillImportPanelProps {
  skillSource: string;
  pendingReplace: { source: string; existing: string[] } | null;
  backupPath: string;
  busy: boolean;
  existingScopeText: string;
  existingScopeItems?: { name: string; scope: string }[];
  onSourceChange: (value: string) => void;
  onImport: (source: string, replaceNames?: string[]) => void;
  onCancelPending: () => void;
  onClose: () => void;
}

export function SkillImportPanel({
  skillSource,
  pendingReplace,
  backupPath,
  busy,
  existingScopeText,
  existingScopeItems,
  onSourceChange,
  onImport,
  onCancelPending,
  onClose,
}: SkillImportPanelProps) {
  const { L } = useI18n();
  const isLongExisting = Boolean(pendingReplace && pendingReplace.existing.length > 3);

  return (
    <div className="lib-card lib-import-card">
      <div className="lib-find-row">
        <input
          className="lib-find-input"
          autoFocus
          value={skillSource}
          onChange={(e) => onSourceChange(e.target.value)}
          placeholder={L(
            "输入本地技能目录路径 或 GitHub 仓库（如 owner/repo）...",
            "Enter a local skill directory or GitHub repo (e.g. owner/repo)...",
          )}
        />
        <button
          type="button"
          className="btn ghost btn-sm"
          onClick={async () => {
            try {
              const r = await api.pickFolder();
              if (r.path) onSourceChange(r.path);
            } catch {
              // user cancelled
            }
          }}
        >
          <FolderPlus size={13} />
          <span>{L("选目录", "Browse")}</span>
        </button>
        <button
          type="button"
          className="btn primary btn-sm"
          disabled={busy || !skillSource.trim() || Boolean(pendingReplace)}
          onClick={() => onImport(skillSource)}
        >
          {L("导入", "Import")}
        </button>
        {!pendingReplace && (
          <button
            type="button"
            className="btn ghost btn-sm"
            onClick={onClose}
          >
            {L("取消", "Cancel")}
          </button>
        )}
      </div>

      <p className="lib-import-hint">
        {L(
          "技能名称须以英文字母或数字开头，仅允许 ASCII 字母、数字、.、-、_（1–64 字符）。",
          "Skill names must start with an ASCII letter or digit and use only ASCII letters, digits, ., -, or _ (1–64 chars).",
        )}
      </p>

      {pendingReplace && (
        <div className="lib-banner is-warn is-stack lib-import-confirm">
          <b>
            {isLongExisting
              ? L(
                  `库内已有 ${pendingReplace.existing.length} 个同名技能，本批尚未导入`,
                  `${pendingReplace.existing.length} skills already exist in the library; nothing was imported`,
                )
              : L(
                  `库内已有 ${pendingReplace.existing.join("、")}，本批尚未导入`,
                  `${pendingReplace.existing.join(", ")} already exist in the library; nothing was imported`,
                )}
          </b>
          {isLongExisting && (
            <details className="lib-conflict-details">
              <summary>{L("查看名称和原分发范围", "Show names and scopes")}</summary>
              <div className="lib-conflict-list lib-import-list">
                {(existingScopeItems ?? []).map((item) => (
                  <div key={item.name} className="lib-import-list-row">
                    <span>{item.name}</span>
                    <span className="lib-conflict-hint">{item.scope}</span>
                  </div>
                ))}
              </div>
            </details>
          )}
          <div className="lib-conflict-desc">
            {L("旧版将备份到 ", "Existing version will be backed up to ")}
            <code>{backupPath}</code>
            {isLongExisting
              ? L(
                  "，保留原分发范围。只替换库内版本，不接管 CLI 里的同名目录。",
                  ", keeping their distribution scopes. Only replaces library copies — CLI unmanaged folders stay untouched.",
                )
              : L(
                  `，保留原分发范围（${existingScopeText}）。只替换库内版本，不接管 CLI 里的同名目录。`,
                  `, keeping its distribution scope (${existingScopeText}). Only replaces the library copy — CLI unmanaged folders stay untouched.`,
                )}
          </div>
          <div className="lib-banner-line lib-conflict-actions">
            <button
              type="button"
              className="btn btn-sm"
              disabled={busy}
              onClick={() => onImport(pendingReplace.source, pendingReplace.existing)}
            >
              {L("备份并覆盖", "Back up & overwrite")}
            </button>
            <button
              type="button"
              className="btn ghost btn-sm"
              disabled={busy}
              onClick={onCancelPending}
            >
              {L("取消", "Cancel")}
            </button>
          </div>
        </div>
      )}
    </div>
  );
}
