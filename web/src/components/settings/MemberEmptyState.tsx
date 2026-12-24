import { KeyRound, Plus, Settings, Terminal } from "lucide-react";
import type { DetectedHarness } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { canLaunchHarnessLogin, providerHint } from "../../lib/onboardingState";
import { HarnessGlyph, getHarnessInfo } from "../../ui/AgentAvatar";
import type { HarnessLoginRequest } from "../../ui/HarnessLoginModal";
import { RefreshSpinner } from "../../ui/WorkingIndicator";

export interface MemberEmptyStateProps {
  unaddedInstalledHarnesses: DetectedHarness[];
  unauthInstalledHarnesses?: DetectedHarness[];
  scanning: boolean;
  syncingDetected: boolean;
  scanFeedback: string;
  memberErr: string;
  onSyncDetected: () => void;
  onRescanHarnesses: () => void;
  onOpenCLITools?: () => void;
  onOpenAccounts?: (adapter?: string) => void;
  onRequestHarnessLogin?: (req: HarnessLoginRequest) => void;
}

export function MemberEmptyState({
  unaddedInstalledHarnesses,
  unauthInstalledHarnesses = [],
  scanning,
  syncingDetected,
  scanFeedback,
  memberErr,
  onSyncDetected,
  onRescanHarnesses,
  onOpenCLITools,
  onOpenAccounts,
  onRequestHarnessLogin,
}: MemberEmptyStateProps) {
  const { L } = useI18n();
  const firstUnauth = unauthInstalledHarnesses[0];
  const hint = providerHint(firstUnauth, L);

  return (
    <div className="member-detail-empty">
      <div className="member-empty-onboarding">
        {unaddedInstalledHarnesses.length > 0 ? (
          <>
            <div className="member-empty-glyphs">
              {unaddedInstalledHarnesses.map((h) => (
                <span key={h.id} className="member-empty-glyph-chip" title={h.label}>
                  <HarnessGlyph adapter={h.id} size={22} />
                </span>
              ))}
            </div>
            <div className="member-empty-title">
              {L(
                `检测到 ${unaddedInstalledHarnesses.length} 个可用 CLI`,
                `Detected ${unaddedInstalledHarnesses.length} ready CLI(s)`,
              )}
            </div>
            <div className="member-empty-desc">
              {L(
                "可直接预置为团队成员，模型与配置默认跟随各 CLI 自身设置。",
                "Add them as team members right away. Models and defaults follow each CLI's own settings.",
              )}
            </div>
            <div className="member-empty-actions">
              <button
                type="button"
                className="btn primary"
                disabled={syncingDetected}
                onClick={onSyncDetected}
              >
                <Plus size={14} />
                <span>
                  {syncingDetected ? L("预置中...", "Adding...") : L("一键预置全部成员", "Add all members")}
                </span>
              </button>
              <button
                type="button"
                className="btn"
                disabled={scanning || syncingDetected}
                onClick={onRescanHarnesses}
              >
                <RefreshSpinner active={scanning} size={13} />
                <span>{L("重新扫描", "Rescan")}</span>
              </button>
            </div>
          </>
        ) : firstUnauth ? (
          <>
            <div className="member-empty-glyphs">
              {unauthInstalledHarnesses.map((h) => (
                <span key={h.id} className="member-empty-glyph-chip" title={h.label}>
                  <HarnessGlyph adapter={h.id} size={22} />
                </span>
              ))}
            </div>
            <div className="member-empty-title">
              {hint ? L("供应商缺少配置", "Provider setup required") : L(
                `检测到 ${unauthInstalledHarnesses.length} 个 CLI，待登录或配置凭证`,
                `Detected ${unauthInstalledHarnesses.length} CLI(s) awaiting sign-in`,
              )}
            </div>
            <div className="member-empty-desc">
              {hint || L(
                "完成登录或配置 API Key 后，即可自动预置并加入当前团队。",
                "Sign in or configure an API key to automatically add them to your team.",
              )}
            </div>
            <div className="member-empty-actions">
              <button
                type="button"
                className="btn primary"
                disabled={Boolean(hint && (scanning || syncingDetected))}
                onClick={() => {
                  if (hint) return onRescanHarnesses();
                  if (canLaunchHarnessLogin(firstUnauth) && onRequestHarnessLogin) {
                    onRequestHarnessLogin({
                      adapter: firstUnauth.id,
                      reason: firstUnauth.authDetail || undefined,
                    });
                  } else {
                    onOpenAccounts?.(firstUnauth.id);
                  }
                }}
              >
                {hint ? <RefreshSpinner active={scanning} size={14} /> : <KeyRound size={14} />}
                <span>
                  {hint ? L("重新检测", "Check again") : canLaunchHarnessLogin(firstUnauth) && onRequestHarnessLogin
                    ? L(`登录 ${getHarnessInfo(firstUnauth.id).label}`, `Sign in to ${getHarnessInfo(firstUnauth.id).label}`)
                    : L(`配置 ${getHarnessInfo(firstUnauth.id).label} 账号`, `Configure ${getHarnessInfo(firstUnauth.id).label}`)}
                </span>
              </button>
              {(hint || (canLaunchHarnessLogin(firstUnauth) && onRequestHarnessLogin)) && onOpenAccounts && (
                <button
                  type="button"
                  className="btn"
                  onClick={() => onOpenAccounts(firstUnauth.id)}
                >
                  <Settings size={13} />
                  <span>{L("账号设置", "Accounts")}</span>
                </button>
              )}
              {!hint && (
                <button
                  type="button"
                  className="btn"
                  disabled={scanning || syncingDetected}
                  onClick={onRescanHarnesses}
                >
                  <RefreshSpinner active={scanning} size={13} />
                  <span>{L("重新扫描", "Rescan")}</span>
                </button>
              )}
            </div>
          </>
        ) : (
          <>
            <div className="member-empty-title">
              {L("尚未检测到本机 AI CLI", "No local AI CLIs detected")}
            </div>
            <div className="member-empty-desc">
              {L(
                "先安装 Claude Code、Codex、DeepSeek (dsh) 等任意 CLI，完成后会自动同步到团队。",
                "Install Claude Code, Codex, DeepSeek (dsh), or another supported CLI first. It will sync to your team automatically.",
              )}
            </div>
            <div className="member-empty-actions">
              {onOpenCLITools ? (
                <button
                  type="button"
                  className="btn primary"
                  onClick={onOpenCLITools}
                >
                  <Terminal size={14} />
                  <span>{L("安装 CLI", "Install CLI")}</span>
                </button>
              ) : (
                <button
                  type="button"
                  className="btn primary"
                  disabled={scanning || syncingDetected}
                  onClick={onSyncDetected}
                >
                  <RefreshSpinner active={scanning || syncingDetected} size={13} />
                  <span>
                    {scanning || syncingDetected
                      ? L("正在扫描...", "Scanning...")
                      : L("扫描本机 CLI", "Scan local CLIs")}
                  </span>
                </button>
              )}
              <button
                type="button"
                className="btn"
                disabled={scanning || syncingDetected}
                onClick={onRescanHarnesses}
              >
                <RefreshSpinner active={scanning} size={13} />
                <span>{L("重新扫描", "Rescan")}</span>
              </button>
            </div>
          </>
        )}
        {scanFeedback && <div className="member-empty-feedback">{scanFeedback}</div>}
        {memberErr && <div className="member-empty-err">{memberErr}</div>}
      </div>
    </div>
  );
}
