import { ChevronLeft, X } from "lucide-react";
import type { ReactNode } from "react";
import { useI18n } from "../lib/i18n";
import "./SettingsHeader.css";

export interface SettingsHeaderProps {
  /** Primary page title, or current subpage title when `back` is provided. */
  title: ReactNode;
  /** Optional breadcrumb back link for nested settings subpages. */
  back?: {
    label: string;
    onClick: () => void;
  };
  /** Optional inline content immediately after the title (e.g. segmented toggle or status pill). */
  extra?: ReactNode;
  /** Optional action buttons rendered to the left of the unified close button. */
  actions?: ReactNode;
  /** Close settings modal callback. */
  onClose: () => void;
}

export function SettingsHeader({ title, back, extra, actions, onClose }: SettingsHeaderProps) {
  const { t, L } = useI18n();
  return (
    <div className="settings-head">
      <div className="settings-head-left">
        {back && (
          <>
            <button type="button" className="settings-head-back" onClick={back.onClick}>
              <ChevronLeft size={15} />
              <span>{back.label}</span>
            </button>
            <span className="settings-head-sep" aria-hidden="true">/</span>
          </>
        )}
        <span className={back ? "settings-head-crumb" : "settings-head-title"}>{title}</span>
        {extra}
      </div>
      <div className="settings-head-actions">
        {actions}
        <button
          type="button"
          className="icon-btn"
          title={t("common.close")}
          aria-label={L("关闭设置", "Close settings")}
          onClick={onClose}
        >
          <X size={16} />
        </button>
      </div>
    </div>
  );
}
