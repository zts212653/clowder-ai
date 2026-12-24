import { AlertCircle, Check, Copy, Eye, Pencil, RotateCcw } from "lucide-react";
import { useState, type RefObject } from "react";
import type { Agent, CompanionSnapshot, Locale } from "../../lib/api";
import { formatCompanionOrganizeError } from "../../lib/companionDisplay";
import {
  AGENT_PROFILE_CAUTIONS_MAX as CAUTIONS_MAX,
  AGENT_PROFILE_MOMENTS_MAX as MOMENTS_MAX,
  AGENT_PROFILE_PERSONALITY_MAX as PERSONALITY_MAX,
  AGENT_PROFILE_STRENGTHS_MAX as STRENGTHS_MAX,
  AGENT_PROFILE_SUMMARY_MAX as SUMMARY_MAX,
  formatAgentProfileUpdatedAt,
} from "../../lib/agentProfile";
import { useI18n } from "../../lib/i18n";
import { RefreshSpinner, WorkingIndicator } from "../../ui/WorkingIndicator";

function AgentProfileSyncNotice({
  autoUpdate, organizing, mainCatName, mainAgentUnavailable, lastOrganizeError,
  lastOrganizeErrorDetail, globalAutoOrganize, lastOrganizeSummary, organizeDisabled, enablingAuto,
  onOpenCompanionSettings, onOrganizeNow, onEnableAutoOrganize,
}: {
  autoUpdate: boolean;
  organizing: boolean;
  mainCatName: string;
  mainAgentUnavailable?: boolean;
  lastOrganizeError: string;
  lastOrganizeErrorDetail?: string;
  globalAutoOrganize: boolean;
  lastOrganizeSummary: string;
  organizeDisabled: boolean;
  enablingAuto: boolean;
  onOpenCompanionSettings?: () => void;
  onOrganizeNow?: () => void;
  onEnableAutoOrganize?: () => void;
}) {
  const { L, isEn } = useI18n();
  const [copiedDiag, setCopiedDiag] = useState(false);

  if (!autoUpdate) return null;
  if (organizing) {
    return (
      <div className="agent-profile-notice is-busy">
        <span className="agent-profile-notice-text">
          <WorkingIndicator tone="inherit" size={12} />
          <span>{L(`${mainCatName} 正在扫描近期跨话题对话并提炼画像…`, `${mainCatName} is scanning recent conversations…`)}</span>
        </span>
      </div>
    );
  }
  if (mainAgentUnavailable) {
    return (
      <div className="agent-profile-notice is-warn">
        <span className="agent-profile-notice-text">
          <AlertCircle size={12.5} />
          <span>{L(`主猫「${mainCatName}」当前未就绪，自动整理已暂停`, `Main Cat "${mainCatName}" isn't ready — auto-organize paused`)}</span>
        </span>
        {onOpenCompanionSettings && (
          <button type="button" className="agent-profile-notice-action" onClick={onOpenCompanionSettings}>
            {L("切换主猫", "Switch Main Cat")}
          </button>
        )}
      </div>
    );
  }
  if (lastOrganizeError) {
    const formatted = formatCompanionOrganizeError(lastOrganizeError, lastOrganizeErrorDetail, isEn);
    const handleCopy = async () => {
      if (!formatted.diagnostic) return;
      try {
        await navigator.clipboard.writeText(formatted.diagnostic);
        setCopiedDiag(true);
        window.setTimeout(() => setCopiedDiag(false), 1800);
      } catch {
        // ignore clipboard failure
      }
    };
    return (
      <div className="agent-profile-notice is-error">
        <span className="agent-profile-notice-text">
          <AlertCircle size={12.5} />
          <span>{L(`上次整理失败：${formatted.message}`, `Last organize failed: ${formatted.message}`)}</span>
        </span>
        <span className="agent-profile-notice-actions">
          {formatted.diagnostic && (
            <button type="button" className="agent-profile-notice-action" onClick={() => void handleCopy()}>
              {copiedDiag ? <Check size={11} /> : <Copy size={11} />}
              <span>{copiedDiag ? L("已复制", "Copied") : L("复制诊断", "Copy diagnostics")}</span>
            </button>
          )}
          {onOrganizeNow && (
            <button type="button" className="agent-profile-notice-action" disabled={organizeDisabled} onClick={onOrganizeNow}>
              {L("重试", "Retry")}
            </button>
          )}
        </span>
      </div>
    );
  }
  if (!globalAutoOrganize) {
    return (
      <div className="agent-profile-notice is-warn">
        <span className="agent-profile-notice-text">
          <AlertCircle size={12.5} />
          <span>{L("主猫自动整理已暂停，不会定期提炼", "Background auto-organize is paused")}</span>
        </span>
        {onEnableAutoOrganize && (
          <button type="button" className="agent-profile-notice-action" disabled={enablingAuto} onClick={onEnableAutoOrganize}>
            {L("开启自动整理", "Turn on")}
          </button>
        )}
      </div>
    );
  }
  if (lastOrganizeSummary) {
    return (
      <div className="agent-profile-notice">
        <span className="agent-profile-sync-summary">{lastOrganizeSummary}</span>
      </div>
    );
  }
  return null;
}

export function AgentProfileSyncCard({
  autoUpdate, companion, mainCatName, mainAgentUnavailable, cadenceLabel, lastOrgLabel, organizing,
  lastOrganizeError, lastOrganizeErrorDetail, globalAutoOrganize, lastOrganizeSummary, organizeDisabled, enablingAuto,
  onToggleAutoUpdate, onOpenCompanionSettings, onOrganizeNow, onEnableAutoOrganize,
}: {
  autoUpdate: boolean;
  companion?: CompanionSnapshot | null;
  mainCatName: string;
  mainAgentUnavailable?: boolean;
  cadenceLabel: string;
  lastOrgLabel: string;
  organizing: boolean;
  lastOrganizeError: string;
  lastOrganizeErrorDetail?: string;
  globalAutoOrganize: boolean;
  lastOrganizeSummary: string;
  organizeDisabled: boolean;
  enablingAuto: boolean;
  onToggleAutoUpdate: () => void;
  onOpenCompanionSettings?: () => void;
  onOrganizeNow?: () => void;
  onEnableAutoOrganize?: () => void;
}) {
  const { L } = useI18n();
  return (
    <div className="inset-group">
      <div className="agent-profile-sync-card">
        <div className="agent-profile-sync-row">
          <div className="agent-profile-sync-left">
            <div className="agent-profile-sync-title">{L("允许主猫自动更新", "Allow Main Cat auto-updates")}</div>
            <div className="agent-profile-sync-sub">
              {autoUpdate ? (
                <span>
                  {companion ? (
                    <>
                      {`${mainCatName} · ${cadenceLabel} · `}
                      <span style={{ whiteSpace: "nowrap" }}>{lastOrgLabel}</span>
                    </>
                  ) : (
                    L("由主猫定期从跨话题对话提炼", "Distilled periodically by Main Cat")
                  )}
                </span>
              ) : (
                <span>{L("已锁定 · 仅手动维护", "Locked · manual edits only")}</span>
              )}
              {onOpenCompanionSettings && (
                <button type="button" className="agent-profile-inline-link" onClick={onOpenCompanionSettings}>
                  {autoUpdate ? L("整理设置 →", "Settings →") : L("主猫设置 →", "Main Cat →")}
                </button>
              )}
            </div>
          </div>
          <button
            type="button" role="switch" aria-checked={autoUpdate}
            aria-label={L("允许主猫自动更新", "Allow Main Cat auto-updates")}
            className={`toggle-switch${autoUpdate ? " is-on" : ""}`}
            onClick={onToggleAutoUpdate}
          />
        </div>
        <AgentProfileSyncNotice
          autoUpdate={autoUpdate} organizing={organizing} mainCatName={mainCatName}
          mainAgentUnavailable={mainAgentUnavailable}
          lastOrganizeError={lastOrganizeError} lastOrganizeErrorDetail={lastOrganizeErrorDetail}
          globalAutoOrganize={globalAutoOrganize}
          lastOrganizeSummary={lastOrganizeSummary} organizeDisabled={organizeDisabled}
          enablingAuto={enablingAuto} onOpenCompanionSettings={onOpenCompanionSettings}
          onOrganizeNow={onOrganizeNow} onEnableAutoOrganize={onEnableAutoOrganize}
        />
      </div>
    </div>
  );
}

export function AgentProfileToolbar({
  filled, updatedAt, resolvedLocale, autoUpdate, hasOrganize, organizeDisabled,
  organizing, previewOpen, confirmClear, onOrganizeNow, onTogglePreview, onClearClick,
}: {
  filled: boolean;
  updatedAt: string;
  resolvedLocale: Locale;
  autoUpdate: boolean;
  hasOrganize: boolean;
  organizeDisabled: boolean;
  organizing: boolean;
  previewOpen: boolean;
  confirmClear: boolean;
  onOrganizeNow: () => void;
  onTogglePreview: () => void;
  onClearClick: () => void;
}) {
  const { L } = useI18n();
  return (
    <div className="agent-profile-toolbar">
      <span className="agent-profile-meta">
        {filled
          ? formatAgentProfileUpdatedAt(updatedAt, resolvedLocale)
          : L("手动编辑中（失焦自动保存）", "Editing (auto-saves on blur)")}
      </span>
      <div className="agent-profile-actions">
        {autoUpdate && hasOrganize && (
          <button
            type="button" className="agent-profile-pill" disabled={organizeDisabled}
            title={L("立刻触发一次主猫整理", "Run a Main Cat organize pass now")}
            onClick={onOrganizeNow}
          >
            <RefreshSpinner active={organizing} size={11.5} />
            <span>{organizing ? L("整理中…", "Organizing…") : L("立即整理", "Organize now")}</span>
          </button>
        )}
        {filled && (
          <>
            <button
              type="button" className={`agent-profile-pill${previewOpen ? " is-active" : ""}`}
              title={L("查看协作提示词里实际注入的内容", "Preview the exact snippet injected into collaboration prompts")}
              onClick={onTogglePreview}
            >
              <Eye size={12} />
              <span>{previewOpen ? L("收起预览", "Hide preview") : L("注入预览", "Prompt preview")}</span>
            </button>
            <button
              type="button" className={`agent-profile-pill${confirmClear ? " is-danger" : ""}`}
              title={confirmClear ? L("再次点击确认清空画像内容", "Click again to confirm clearing profile") : L("清空画像内容", "Clear profile")}
              onClick={onClearClick}
            >
              <RotateCcw size={11.5} />
              <span>{confirmClear ? L("确认清空", "Confirm clear") : L("清空", "Clear")}</span>
            </button>
          </>
        )}
      </div>
    </div>
  );
}

function AgentProfileTextareaField({
  id, label, max, value, placeholder, textareaRef, isComposingRef, onChangeValue, onBlur,
}: {
  id: string;
  label: string;
  max: number;
  value: string;
  placeholder: string;
  textareaRef: RefObject<HTMLTextAreaElement | null>;
  isComposingRef: RefObject<boolean>;
  onChangeValue: (val: string) => void;
  onBlur: () => void;
}) {
  return (
    <div className="agent-profile-field">
      <div className="agent-profile-field-head">
        <label htmlFor={id} className="agent-profile-label">{label}</label>
        <span className="agent-profile-count">{Array.from(value).length}/{max}</span>
      </div>
      <textarea
        ref={textareaRef} id={id} className="agent-profile-textarea" maxLength={max} rows={2}
        value={value} placeholder={placeholder}
        onCompositionStart={() => { isComposingRef.current = true; }}
        onCompositionEnd={(e) => { isComposingRef.current = false; onChangeValue(e.currentTarget.value); }}
        onChange={(e) => onChangeValue(e.target.value)}
        onBlur={onBlur}
      />
    </div>
  );
}

export function AgentProfileEditorCard({
  agentId, summary, strengths, cautions, personality, moments,
  summaryInputRef, strengthsRef, cautionsRef, personalityRef, momentsRef,
  isComposingRef, onChangeField, onFlush,
}: {
  agentId: string;
  summary: string;
  strengths: string;
  cautions: string;
  personality: string;
  moments: string;
  summaryInputRef: RefObject<HTMLInputElement | null>;
  strengthsRef: RefObject<HTMLTextAreaElement | null>;
  cautionsRef: RefObject<HTMLTextAreaElement | null>;
  personalityRef: RefObject<HTMLTextAreaElement | null>;
  momentsRef: RefObject<HTMLTextAreaElement | null>;
  isComposingRef: RefObject<boolean>;
  onChangeField: (field: "summary" | "strengths" | "cautions" | "personality" | "moments", value: string) => void;
  onFlush: () => void;
}) {
  const { L } = useI18n();
  return (
    <div className="inset-group">
      <div className="agent-profile-field">
        <div className="agent-profile-field-head">
          <label htmlFor={`prof-sum-${agentId}`} className="agent-profile-label">{L("一句话分工", "Role summary")}</label>
          <span className="agent-profile-count">{Array.from(summary).length}/{SUMMARY_MAX}</span>
        </div>
        <input
          ref={summaryInputRef} id={`prof-sum-${agentId}`} type="text" className="agent-profile-input"
          maxLength={SUMMARY_MAX} value={summary}
          placeholder={L("例：前端交互原型与全栈快速落地主力", "e.g., UI prototyping and rapid full-stack delivery")}
          onCompositionStart={() => { isComposingRef.current = true; }}
          onCompositionEnd={(e) => { isComposingRef.current = false; onChangeField("summary", e.currentTarget.value); }}
          onChange={(e) => onChangeField("summary", e.target.value)}
          onBlur={onFlush}
          onKeyDown={(e) => { if (e.key === "Enter" && !isComposingRef.current) e.currentTarget.blur(); }}
        />
        <div className="agent-profile-field-hint">
          {L(
            "定岗位与花名册分工，填写后自动整理不覆写；其余字段继续沉淀动态经验。",
            "Defines this member's role in the roster—preserved by auto-updates once set, while other fields keep evolving.",
          )}
        </div>
      </div>

      <div className="inset-div" />
      <AgentProfileTextareaField
        id={`prof-str-${agentId}`} label={L("擅长方向", "Strengths")} max={STRENGTHS_MAX}
        value={strengths} textareaRef={strengthsRef} isComposingRef={isComposingRef}
        placeholder={L("记录真实协作里最稳的强项，供队友交接或拆分任务时参考", "Note proven strengths from real work so teammates can hand off or divide tasks effectively")}
        onChangeValue={(val) => onChangeField("strengths", val)} onBlur={onFlush}
      />

      <div className="inset-div" />
      <AgentProfileTextareaField
        id={`prof-cau-${agentId}`} label={L("短板与避坑", "Cautions")} max={CAUTIONS_MAX}
        value={cautions} textareaRef={cautionsRef} isComposingRef={isComposingRef}
        placeholder={L("容易踩什么坑、什么活更适合交给别的成员", "Common pitfalls or tasks better handled by another member")}
        onChangeValue={(val) => onChangeField("cautions", val)} onBlur={onFlush}
      />

      <div className="inset-div" />
      <AgentProfileTextareaField
        id={`prof-per-${agentId}`} label={L("性格与口吻", "Personality & voice")} max={PERSONALITY_MAX}
        value={personality} textareaRef={personalityRef} isComposingRef={isComposingRef}
        placeholder={L("这只猫的性格底色、说话风格与称呼习惯（仅注入给它自己）", "This member's personality, tone, and how it addresses you (injected only for itself)")}
        onChangeValue={(val) => onChangeField("personality", val)} onBlur={onFlush}
      />

      <div className="inset-div" />
      <AgentProfileTextareaField
        id={`prof-mom-${agentId}`} label={L("相处片段与共同梗", "Shared moments & inside jokes")} max={MOMENTS_MAX}
        value={moments} textareaRef={momentsRef} isComposingRef={isComposingRef}
        placeholder={L("保留 2–3 条带原话体温的真实相处片段或共同梗，每行一条（仅注入给它自己）", "Keep 2–3 real shared moments or inside jokes, one per line (injected only for itself)")}
        onChangeValue={(val) => onChangeField("moments", val)} onBlur={onFlush}
      />
    </div>
  );
}

export function AgentProfileEmptyCard({
  agent, autoUpdate, hasOrganize, organizeDisabled, organizing, onOrganizeNow, onStartManualEdit,
}: {
  agent: Agent;
  autoUpdate: boolean;
  hasOrganize: boolean;
  organizeDisabled: boolean;
  organizing: boolean;
  onOrganizeNow: () => void;
  onStartManualEdit: () => void;
}) {
  const { L } = useI18n();
  return (
    <div className="inset-group">
      <div className="agent-profile-empty">
        <div className="agent-profile-empty-title">
          {L(`还没有 ${agent.displayName} 的协作画像`, `No collaboration profile for ${agent.displayName} yet`)}
        </div>
        <div className="agent-profile-empty-desc">
          {autoUpdate
            ? L(
                "保持留空，不做猜测。主猫整理跨话题对话时会自动提炼；也可以现在立刻整理一次，或先手动写下分工预期。",
                "Left blank instead of guessing. Main Cat distills it while organizing conversations — or organize once now, or write expectations manually.",
              )
            : L("你可以手动写下它的分工预期、擅长方向与注意事项。", "Write its expected role, strengths, and cautions manually.")}
        </div>
        <div className="agent-profile-empty-actions">
          {autoUpdate && hasOrganize && (
            <button type="button" className="btn primary" disabled={organizeDisabled} onClick={onOrganizeNow}>
              <RefreshSpinner active={organizing} size={12} />
              <span>{organizing ? L("正在整理…", "Organizing…") : L("立即整理一次", "Organize now")}</span>
            </button>
          )}
          <button type="button" className="btn subtle" onClick={onStartManualEdit}>
            <Pencil size={12} />
            <span>{L("手动填写", "Write notes")}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
