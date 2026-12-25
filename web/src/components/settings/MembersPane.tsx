import { providerHint } from "../../lib/onboardingState";
import { refreshHarnessesThenNotify } from "../../lib/harnessRefresh";
import { Check, Trash2, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import type React from "react";
import type {
  AccountsSnapshot,
  Agent,
  CatCafePreset,
  CompanionSnapshot,
  DetectedHarness,
  Locale,
  UIStyle,
} from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import {
  AgentProfilePane,
  hasAgentProfileContent,
  type AgentProfileGuardHandle,
  type AgentProfileGuardState,
} from "./AgentProfilePane";
import type { HarnessLoginRequest } from "../../ui/HarnessLoginModal";
import type { SettingsTab } from "../../lib/settingsTypes";
import { MemberEmptyState } from "./MemberEmptyState";
import { MemberHeroHeader } from "./MemberHeroHeader";
import { MemberListSidebar } from "./MemberListSidebar";
import { MemberRuntimeCard } from "./MemberRuntimeCard";
import type { useMembersDraft } from "./useMembersDraft";

export interface MembersLeaveGuardHandle {
  requestLeave: (label: string, run: () => void) => boolean;
}

export interface MembersPaneProps {
  members: ReturnType<typeof useMembersDraft>;
  agents: Agent[];
  companion: CompanionSnapshot | null;
  harnesses: DetectedHarness[];
  accountsSnap: AccountsSnapshot | null;
  presets: CatCafePreset[];
  uiStyle: UIStyle;
  resolvedLocale: Locale;
  initialMemberId?: string;
  initialOpenRoleTemplates?: boolean;
  leaveGuardRef?: React.RefObject<MembersLeaveGuardHandle | null>;
  scanning: boolean;
  memberAddRef: React.RefObject<HTMLButtonElement | null>;
  emptyMembersLabel: string;
  addMemberLabel: string;
  memberProfileTabLabel: string;
  loadHarnesses: (refresh?: boolean) => Promise<boolean>;
  onAgentsChanged: () => Promise<void> | void;
  onSelectTab: (tab: SettingsTab, focusAdapter?: string) => void;
  onRequestHarnessLogin?: (req: HarnessLoginRequest) => void;
  onOrganizeCompanion?: () => Promise<void> | void;
  onEnableCompanionAutoOrganize?: () => Promise<void> | void;
  onOpenCompanionSettings?: () => void;
}

function MemberDetailTabs({
  activeTab, memberProfileTabLabel, hasProfile, onSelectConfig, onSelectProfile,
}: {
  activeTab: "config" | "profile";
  memberProfileTabLabel: string;
  hasProfile: boolean;
  onSelectConfig: () => void;
  onSelectProfile: () => void;
}) {
  const { L } = useI18n();
  return (
    <div className="member-detail-tabs" role="tablist" aria-label={L("成员详情页签", "Member detail tabs")}>
      <button
        type="button" role="tab" aria-selected={activeTab === "config"}
        className={`member-detail-tab${activeTab === "config" ? " is-active" : ""}`}
        onClick={onSelectConfig}
      >
        <span>{L("运行配置", "Runtime")}</span>
      </button>
      <button
        type="button" role="tab" aria-selected={activeTab === "profile"}
        className={`member-detail-tab${activeTab === "profile" ? " is-active" : ""}`}
        onClick={onSelectProfile}
      >
        <span>{memberProfileTabLabel}</span>
        {hasProfile && <span className="member-detail-tab-dot" aria-hidden="true" />}
      </button>
    </div>
  );
}

function MemberDetailFooter({
  memberName, isLastMember, savingMember, memberNotice, deleting, deleteError, onClearDeleteError, onDelete,
}: {
  memberName: string;
  isLastMember: boolean;
  savingMember: boolean;
  memberNotice: string;
  deleting: boolean;
  deleteError: string;
  onClearDeleteError: () => void;
  onDelete: () => Promise<boolean>;
}) {
  const { L } = useI18n();
  const [confirming, setConfirming] = useState(false);
  const deleteBtnRef = useRef<HTMLButtonElement | null>(null);
  const cancelBtnRef = useRef<HTMLButtonElement | null>(null);
  const restoreFocusRef = useRef(false);

  useEffect(() => {
    if (!confirming) {
      if (restoreFocusRef.current) {
        restoreFocusRef.current = false;
        deleteBtnRef.current?.focus();
      }
      return;
    }
    cancelBtnRef.current?.focus();
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      e.stopPropagation();
      if (deleting) return;
      restoreFocusRef.current = true;
      setConfirming(false);
    };
    window.addEventListener("keydown", onKey, true);
    return () => window.removeEventListener("keydown", onKey, true);
  }, [confirming, deleting]);

  if (confirming) {
    const msg = isLastMember
      ? L(
          `删除最后一位成员「${memberName}」后，需重新添加才能对话`,
          `Deleting the last member "${memberName}" means you'll need to add one before chatting.`,
        )
      : L(
          `删除「${memberName}」将清除配置与画像，历史对话保留`,
          `Deleting "${memberName}" removes its config and profile; chat history is kept.`,
        );
    return (
      <div className="member-detail-foot">
        <div className="member-delete-confirm">
          <span className="member-delete-confirm-text">{msg}</span>
          <div className="member-delete-confirm-actions">
            <button
              ref={cancelBtnRef}
              type="button"
              className="btn ghost btn-sm"
              disabled={deleting}
              onClick={() => { restoreFocusRef.current = true; setConfirming(false); }}
            >
              {L("取消", "Cancel")}
            </button>
            <button
              type="button"
              className="btn danger btn-sm"
              disabled={deleting}
              onClick={async () => {
                const ok = await onDelete();
                if (!ok) setConfirming(false);
              }}
            >
              {deleting ? L("删除中...", "Deleting...") : L("确认删除", "Delete")}
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="member-detail-foot">
      <button
        ref={deleteBtnRef}
        type="button"
        className="btn danger-ghost btn-sm"
        disabled={deleting}
        onClick={() => { onClearDeleteError(); setConfirming(true); }}
      >
        <Trash2 size={14} />
        <span>{L("删除成员", "Delete member")}</span>
      </button>
      {deleteError ? (
        <div className="member-foot-error" role="alert">
          <span className="member-foot-error-text">{deleteError}</span>
          <button
            type="button"
            className="member-foot-error-close"
            aria-label={L("关闭错误提示", "Dismiss error")}
            onClick={onClearDeleteError}
          >
            <X size={12} />
          </button>
        </div>
      ) : (
        <div className="member-autosave-meta" aria-live="polite">
          {savingMember ? (
            <span className="member-autosave-saving">{L("保存中...", "Saving...")}</span>
          ) : memberNotice ? (
            <span className="member-autosave-saved">
              <Check size={12} />
              <span>{memberNotice}</span>
            </span>
          ) : null}
        </div>
      )}
    </div>
  );
}

function MemberDetailPanel({
  draft, members, agents, companion, harnesses, accountsSnap, presets, uiStyle, resolvedLocale,
  initialOpenRoleTemplates, scanning, memberProfileTabLabel, loadHarnesses, onAgentsChanged, onSelectTab,
  onRequestHarnessLogin, onOrganizeCompanion, onEnableCompanionAutoOrganize, onOpenCompanionSettings,
  profileGuardRef, guardState, onGuardStateChange, pendingLeaveLabel, switchBusy, switchError,
  onSelectConfigTab, onConfirmSaveLeave, onConfirmDiscardLeave, onCancelLeave,
}: Omit<MembersPaneProps, "initialMemberId" | "memberAddRef" | "emptyMembersLabel" | "addMemberLabel" | "leaveGuardRef"> & {
  draft: Agent;
  profileGuardRef: React.RefObject<AgentProfileGuardHandle | null>;
  guardState: AgentProfileGuardState;
  onGuardStateChange: (state: AgentProfileGuardState) => void;
  pendingLeaveLabel: string | null;
  switchBusy: boolean;
  switchError: string;
  onSelectConfigTab: () => void;
  onConfirmSaveLeave: () => void;
  onConfirmDiscardLeave: () => void;
  onCancelLeave: () => void;
}) {
  const { L } = useI18n();
  const { selectedAgent } = members;
  const activeProfileAgent = selectedAgent ?? draft;
  const currentHarness = harnesses.find((h) => h.id === draft.adapter);
  const hint = !draft.accountId && providerHint(currentHarness, L);

  return (
    <div className="member-detail">
      <div className="member-detail-scroll">
        {members.memberErr && (
          <div className="msg-error" style={{ marginLeft: 0 }}>{members.memberErr}</div>
        )}

        {selectedAgent?.runtimeUnavailable && (
          <div className="member-unready-banner" role="status">
            <span className="member-unready-text">
              {L("已从默认成员中隐藏：", "Hidden from default members: ")}
              {hint || selectedAgent.runtimeUnavailableReason || L("未登录或缺少有效凭证", "Not signed in or missing valid credentials")}
            </span>
            <span style={{ display: "flex", gap: 10 }}>
              {hint && (
                <button type="button" className="member-unready-action" disabled={scanning}
                  onClick={() => void refreshHarnessesThenNotify(() => loadHarnesses(true), onAgentsChanged)}>
                  {L("重新检测", "Check again")}
                </button>
              )}
              <button
                type="button" className="member-unready-action"
                onClick={() => onSelectTab(currentHarness?.installed === false ? "cli" : "accounts", draft.adapter)}
              >
                {hint ? L("账号设置", "Accounts") : currentHarness?.installed === false ? L("去安装", "Install") : L("去配置", "Configure")}
              </button>
            </span>
          </div>
        )}

        <MemberHeroHeader
          draft={draft} aliasesText={members.aliasesText} presets={presets} uiStyle={uiStyle}
          resolvedLocale={resolvedLocale} openPop={members.openPop} setOpenPop={members.setOpenPop}
          avatarGroup={members.avatarGroup} setAvatarGroup={members.setAvatarGroup}
          isComposingRef={members.isComposingRef} updateMemberDraft={members.updateMemberDraft}
          flushPendingMemberSave={members.flushPendingMemberSave}
          onUploadAvatar={(file) => void members.handleUploadAvatar(file)}
          onResetDefaultName={() => void members.handleResetDefaultName()}
        />

        <MemberDetailTabs
          activeTab={members.memberDetailTab}
          memberProfileTabLabel={memberProfileTabLabel}
          hasProfile={hasAgentProfileContent(selectedAgent?.profile ?? draft.profile)}
          onSelectConfig={onSelectConfigTab}
          onSelectProfile={() => { members.flushPendingMemberSave(); members.setOpenPop("none"); members.setMemberDetailTab("profile"); }}
        />

        {pendingLeaveLabel && (
          <div className="agent-profile-switch-guard" role="alertdialog" aria-label={L("离开当前画像前确认", "Confirm leaving profile")}>
            <span>
              {L(
                `当前画像有未保存修改或冲突，${pendingLeaveLabel}前请选择处理方式`,
                `Current profile has unsaved changes or a conflict before ${pendingLeaveLabel}`,
              )}
              {switchError ? `：${switchError}` : ""}
            </span>
            <div className="agent-profile-switch-actions">
              <button type="button" className="btn subtle btn-sm" disabled={switchBusy || guardState.saving} onClick={onCancelLeave}>
                {L("留在本页", "Stay here")}
              </button>
              <button type="button" className="btn subtle btn-sm" disabled={switchBusy || guardState.saving} onClick={onConfirmDiscardLeave}>
                {L("放弃草稿并离开", "Discard & leave")}
              </button>
              <button
                type="button" className="btn primary btn-sm"
                disabled={switchBusy || guardState.saving || guardState.conflict}
                onClick={onConfirmSaveLeave}
              >
                {switchBusy ? L("保存中…", "Saving…") : L("保存并离开", "Save & leave")}
              </button>
            </div>
          </div>
        )}

        {members.memberDetailTab === "profile" ? (
          <AgentProfilePane
            key={activeProfileAgent.id}
            agent={activeProfileAgent} agents={agents} companion={companion}
            initialOpenRoleTemplates={initialOpenRoleTemplates}
            guardRef={profileGuardRef}
            onGuardStateChange={onGuardStateChange}
            onProfileSaved={members.handleProfileSaved} onFeedback={members.handleProfileFeedback}
            onOrganizeNow={onOrganizeCompanion} onEnableAutoOrganize={onEnableCompanionAutoOrganize}
            onOpenCompanionSettings={onOpenCompanionSettings}
          />
        ) : (
          <MemberRuntimeCard
            draft={draft} selectedAgent={selectedAgent} aliasesText={members.aliasesText}
            harnesses={harnesses} installedHarnesses={members.installedHarnesses}
            missingHarnesses={members.missingHarnesses} accountsSnap={accountsSnap}
            openPop={members.openPop} setOpenPop={members.setOpenPop} scanning={scanning}
            isComposingRef={members.isComposingRef} updateMemberDraft={members.updateMemberDraft}
            flushPendingMemberSave={members.flushPendingMemberSave} loadHarnesses={loadHarnesses}
            onAgentsChanged={onAgentsChanged} onRequestHarnessLogin={onRequestHarnessLogin}
            onOpenAccountsTab={(adapter) => onSelectTab("accounts", adapter)}
          />
        )}
      </div>

      <MemberDetailFooter
        key={draft.id}
        memberName={draft.displayName || draft.name}
        isLastMember={agents.length <= 1}
        savingMember={members.savingMember}
        memberNotice={members.memberNotice}
        deleting={Boolean(members.deletingMemberId)}
        deleteError={members.deleteMemberErr}
        onClearDeleteError={members.clearDeleteMemberErr}
        onDelete={() => members.handleDeleteMember(draft.id)}
      />
    </div>
  );
}

export function MembersPane({
  members, agents, companion, harnesses, accountsSnap, presets, uiStyle, resolvedLocale,
  initialMemberId, initialOpenRoleTemplates, leaveGuardRef, scanning, memberAddRef, emptyMembersLabel, addMemberLabel,
  memberProfileTabLabel, loadHarnesses, onAgentsChanged, onSelectTab,
  onRequestHarnessLogin, onOrganizeCompanion, onEnableCompanionAutoOrganize, onOpenCompanionSettings,
}: MembersPaneProps) {
  const { L } = useI18n();
  const { draft } = members;
  const profileGuardRef = useRef<AgentProfileGuardHandle | null>(null);
  const [guardState, setGuardState] = useState<AgentProfileGuardState>({ blocked: false, saving: false, conflict: false });
  const [pendingLeave, setPendingLeave] = useState<{ label: string; run: () => void } | null>(null);
  const [switchBusy, setSwitchBusy] = useState(false);
  const [switchError, setSwitchError] = useState("");

  useEffect(() => {
    if (initialOpenRoleTemplates) {
      members.setMemberDetailTab("profile");
    }
  }, [initialOpenRoleTemplates, initialMemberId, members.setMemberDetailTab]);

  useEffect(() => {
    if (members.memberDetailTab !== "profile" && pendingLeave) setPendingLeave(null);
  }, [members.memberDetailTab, pendingLeave]);

  useEffect(() => {
    if (!guardState.blocked && !switchBusy && pendingLeave) {
      setPendingLeave(null);
      setSwitchError("");
    }
  }, [guardState.blocked, switchBusy, pendingLeave]);

  const requestLeaveProfile = useCallback((label: string, run: () => void): boolean => {
    if (members.memberDetailTab === "profile" && (guardState.blocked || profileGuardRef.current?.isBlocked())) {
      setSwitchError("");
      setPendingLeave({ label, run });
      return false;
    }
    setPendingLeave(null);
    run();
    return true;
  }, [members.memberDetailTab, guardState.blocked]);

  useEffect(() => {
    if (!leaveGuardRef) return;
    leaveGuardRef.current = { requestLeave: requestLeaveProfile };
    return () => { if (leaveGuardRef.current) leaveGuardRef.current = null; };
  }, [leaveGuardRef, requestLeaveProfile]);

  const requestSelectMember = (id: string) => {
    if (id === members.selectedId) return;
    const targetName = agents.find((a) => a.id === id)?.displayName || id;
    requestLeaveProfile(L(`切换到「${targetName}」`, `switching to "${targetName}"`), () => members.handleSelectMember(id));
  };

  const handleSelectConfigTab = () => {
    if (members.memberDetailTab === "config") return;
    requestLeaveProfile(L("切换到「运行配置」", "switching to Runtime"), () => {
      members.setOpenPop("none");
      members.setMemberDetailTab("config");
    });
  };

  const handleConfirmSaveLeave = async () => {
    const pending = pendingLeave;
    if (!pending || !profileGuardRef.current) return;
    setSwitchBusy(true);
    setSwitchError("");
    const ok = await profileGuardRef.current.saveDraft();
    setSwitchBusy(false);
    if (!ok) {
      setSwitchError(L("保存失败或存在冲突，请处理后再离开", "Save failed or conflicted — resolve before leaving"));
      return;
    }
    setPendingLeave(null);
    pending.run();
  };

  const handleConfirmDiscardLeave = () => {
    const pending = pendingLeave;
    profileGuardRef.current?.discardDraft();
    setPendingLeave(null);
    setSwitchError("");
    pending?.run();
  };

  return (
    <div className="member-split">
      <MemberListSidebar
        agents={agents} displayedAgents={members.displayedAgents} harnesses={harnesses}
        readyInstalledHarnesses={members.readyInstalledHarnesses}
        unauthInstalledHarnesses={members.unauthInstalledHarnesses}
        missingHarnesses={members.missingHarnesses}
        unaddedInstalledHarnesses={members.unaddedInstalledHarnesses}
        selectedId={members.selectedId} initialMemberId={initialMemberId}
        openPop={members.openPop} setOpenPop={members.setOpenPop} scanning={scanning}
        syncingDetected={members.syncingDetected} dragState={members.dragState}
        memberScrollRef={members.memberScrollRef} memberAddRef={memberAddRef}
        suppressClickRef={members.suppressClickRef} emptyMembersLabel={emptyMembersLabel}
        addMemberLabel={addMemberLabel} onPointerDownMember={members.handleMemberPointerDown}
        onSelectMember={requestSelectMember}
        onCommitOrder={(ids) => void members.commitAgentOrder(ids)}
        onSyncDetected={(adapters) => void members.handleSyncDetected(adapters)}
        onAddFromHarness={(h) => void members.handleAddFromHarness(h)}
        onRescanHarnesses={() => void loadHarnesses(true)}
      />

      {draft ? (
        <MemberDetailPanel
          draft={draft} members={members} agents={agents} companion={companion} harnesses={harnesses}
          accountsSnap={accountsSnap} presets={presets} uiStyle={uiStyle} resolvedLocale={resolvedLocale}
          initialOpenRoleTemplates={initialOpenRoleTemplates}
          scanning={scanning} memberProfileTabLabel={memberProfileTabLabel}
          loadHarnesses={loadHarnesses} onAgentsChanged={onAgentsChanged} onSelectTab={onSelectTab}
          onRequestHarnessLogin={onRequestHarnessLogin} onOrganizeCompanion={onOrganizeCompanion}
          onEnableCompanionAutoOrganize={onEnableCompanionAutoOrganize}
          onOpenCompanionSettings={onOpenCompanionSettings}
          profileGuardRef={profileGuardRef}
          guardState={guardState}
          onGuardStateChange={setGuardState}
          pendingLeaveLabel={pendingLeave?.label ?? null}
          switchBusy={switchBusy}
          switchError={switchError}
          onSelectConfigTab={handleSelectConfigTab}
          onConfirmSaveLeave={() => void handleConfirmSaveLeave()}
          onConfirmDiscardLeave={handleConfirmDiscardLeave}
          onCancelLeave={() => { setPendingLeave(null); setSwitchError(""); }}
        />
      ) : (
        <MemberEmptyState
          unaddedInstalledHarnesses={members.unaddedInstalledHarnesses}
          unauthInstalledHarnesses={members.unauthInstalledHarnesses}
          scanning={scanning} syncingDetected={members.syncingDetected}
          scanFeedback={members.scanFeedback} memberErr={members.memberErr}
          onSyncDetected={() => void members.handleSyncDetected()}
          onRescanHarnesses={() => void loadHarnesses(true)}
          onOpenCLITools={() => onSelectTab("cli")}
          onOpenAccounts={(adapter) => onSelectTab("accounts", adapter)}
          onRequestHarnessLogin={onRequestHarnessLogin}
        />
      )}
    </div>
  );
}
