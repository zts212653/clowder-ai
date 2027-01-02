import { selectAppearance } from "../lib/appearance";
import {
  Cat,
  HardDrive,
  KeyRound,
  Puzzle,
  Send,
  Settings,
  Smartphone,
  Terminal,
  Users,
  Webhook,
} from "lucide-react";
import { Suspense, lazy, useCallback, useEffect, useRef, useState, useSyncExternalStore } from "react";
import {
  api,
  formatUIStyleSaveError,
  type AccountsSnapshot,
  type Agent,
  type CompanionSnapshot,
  type DetectedHarness,
  type Locale,
  type LocalePref,
  type Project,
  type ProviderFocus,
  type Topic,
  type UIStyle,
} from "../lib/api";
import {
  getCLIUpdateBadgeCount,
  getCLIUpdateState,
  subscribeCLIUpdateState,
} from "../lib/cliUpdate";
import { useI18n, type StaticMessageKey } from "../lib/i18n";
import { relayClient } from "../lib/relayClient";
import type { ReplyFoldMode } from "../lib/messageFold";
import type { FeedbackDraft } from "../lib/feedback";
import type { NewTopicButtonPosition } from "../lib/newTopicPrefs";
import type { NotificationPrefs } from "../lib/notifications";
import { getStyleCopy, useUIStyle } from "../lib/uiStyle";
import { hasBlockingOverlay } from "../lib/dialogFocus";
import { useDialogFocusTrap } from "../lib/useDialogFocusTrap";
import { VIEW_CACHE_KEYS, fetchCached, getCached, setCached, subscribeCached, type HostRelayPolicyCache } from "../lib/viewCache";
import { AccountsSettingsTab } from "./AccountsSettingsTab";
import { syncDetectedHarnesses } from "../ui/AgentAvatar";
import { CLIToolsSettingsTab } from "./CLIToolsSettingsTab";
import { DevicesSettingsTab } from "./DevicesSettingsTab";
import { GeneralSettingsTab } from "./GeneralSettingsTab";
import type { HarnessLoginRequest } from "../ui/HarnessLoginModal";
import { IngressSettingsTab } from "./IngressSettingsTab";
import { PluginsSettingsTab } from "./PluginsSettingsTab";
import { SettingsHeader } from "../ui/SettingsHeader";
import { StorageSettingsTab } from "./StorageSettingsTab";
import { MembersPane, type MembersLeaveGuardHandle } from "./settings/MembersPane";
import { useMembersDraft } from "./settings/useMembersDraft";
import "./SettingsModal.css";
import "./settings/MemberListSidebar.css";
import "./settings/MembersPane.css";

const FeedbackView = lazy(() =>
  import("./FeedbackView").then((m) => ({ default: m.FeedbackView })),
);

import type { SettingsTab, ThemePref } from "../lib/settingsTypes";
export type { SettingsTab, ThemePref };

interface SettingsModalProps {
  onMigrationStarted: (topic: Topic) => void;
  agents: Agent[];
  projects?: Project[];
  companion?: CompanionSnapshot | null;
  themePref: ThemePref;
  uiStyle: UIStyle;
  localePref: LocalePref;
  resolvedLocale: Locale;
  newTopicButtonPosition: NewTopicButtonPosition;
  replyFoldMode: ReplyFoldMode;
  onRetryBadge?: () => void;
  notificationPrefs: NotificationPrefs;
  onOpenTrend?: (id: string) => void;
  initialProvider?: ProviderFocus;
  initialTab?: SettingsTab;
  initialFocusAdapter?: string;
  initialPluginId?: string;
  initialMemberId?: string;
  initialMemberDetailTab?: "config" | "profile";
  initialFocusMemberAdd?: boolean;
  initialOpenRoleTemplates?: boolean;
  initialFeedbackDraft?: FeedbackDraft | null;
  onConsumeInitialFeedbackDraft?: () => void;
  harnessesRefreshTick?: number;
  onChangeTheme: (pref: ThemePref) => void;
  onChangeUIStyle: (style: UIStyle) => Promise<void> | void;
  onChangeLocale: (locale: LocalePref) => Promise<void> | void;
  onChangeNewTopicButtonPosition: (pos: NewTopicButtonPosition) => void;
  onChangeReplyFoldMode: (mode: ReplyFoldMode) => void;
  onChangeNotificationPrefs: (next: NotificationPrefs) => void;
  onAgentsChanged: (nextAgents?: Agent[]) => Promise<void> | void;
  onHarnessesLoaded?: (harnesses: DetectedHarness[]) => void;
  onRequestHarnessLogin?: (req: HarnessLoginRequest) => void;
  onOrganizeCompanion?: () => Promise<void> | void;
  onEnableCompanionAutoOrganize?: () => Promise<void> | void;
  onOpenCompanionSettings?: () => void;
  onRegisterProject: (path: string) => Promise<unknown>;
  onOpenWorks: () => void;
  onFeedbackOpenTopic: (topicId: string) => void;
  onFeedbackCreateAnalysisTopic: (input: {
    projectIds?: string[];
    agentId: string;
    title: string;
    prompt: string;
  }) => Promise<{ id: string; title: string }>;
  onClose: () => void;
}

const TAB_TITLE_KEYS: Record<SettingsTab, StaticMessageKey> = {
  general: "settings.tab.general",
  members: "settings.tab.members",
  accounts: "settings.tab.accounts",
  cli: "settings.tab.cli",
  plugins: "settings.tab.plugins",
  events: "settings.tab.events",
  devices: "settings.tab.devices",
  storage: "settings.tab.storage",
  feedback: "settings.tab.feedback",
};

interface UIStyleErrorState {
  message: string;
  retryStyle?: UIStyle;
  retryLocale?: LocalePref;
}

function useSettingsModalData(
  harnessesRefreshTick: number,
  onHarnessesLoaded?: (harnesses: DetectedHarness[]) => void,
) {
  const [harnesses, setHarnesses] = useState<DetectedHarness[]>(
    () => getCached<DetectedHarness[]>(VIEW_CACHE_KEYS.harnesses) ?? [],
  );
  const [accountsSnap, setAccountsSnap] = useState<AccountsSnapshot | null>(
    () => getCached<AccountsSnapshot>(VIEW_CACHE_KEYS.accounts) ?? null,
  );
  const [hostRelayPolicy, setHostRelayPolicy] = useState<HostRelayPolicyCache>(
    () =>
      getCached<HostRelayPolicyCache>(VIEW_CACHE_KEYS.hostRelayPolicy) ?? {
        remoteDevicesDisabled: false,
        publicRelayDisabled: false,
      },
  );
  const [scanning, setScanning] = useState(false);

  const loadAccountsSnap = useCallback(async (force = false) => {
    try {
      const snap = await fetchCached(VIEW_CACHE_KEYS.accounts, () => api.listAccounts(force), {
        force,
      });
      setAccountsSnap(snap);
    } catch {
      // keep existing snapshot
    }
  }, []);

  const loadHarnesses = useCallback(
    async (refresh = false): Promise<boolean> => {
      setScanning(true);
      try {
        const list = await fetchCached(VIEW_CACHE_KEYS.harnesses, () => api.listHarnesses(refresh), {
          force: refresh,
        });
        syncDetectedHarnesses(list);
        setHarnesses(list);
        onHarnessesLoaded?.(list);
        return true;
      } catch {
        return false;
      } finally {
        setScanning(false);
      }
    },
    [onHarnessesLoaded],
  );

  useEffect(() => {
    return subscribeCached<DetectedHarness[]>(VIEW_CACHE_KEYS.harnesses, (next) => {
      syncDetectedHarnesses(next);
      setHarnesses(next);
      onHarnessesLoaded?.(next);
    });
  }, [onHarnessesLoaded]);

  useEffect(() => {
    return subscribeCached<AccountsSnapshot>(VIEW_CACHE_KEYS.accounts, (next) => {
      setAccountsSnap(next);
    });
  }, []);

  useEffect(() => {
    const unsub = subscribeCached<HostRelayPolicyCache>(VIEW_CACHE_KEYS.hostRelayPolicy, (next) => {
      setHostRelayPolicy(next);
    });
    if (!getCached<HostRelayPolicyCache>(VIEW_CACHE_KEYS.hostRelayPolicy)) {
      void api
        .getHealth()
        .then((h) => {
          setCached<HostRelayPolicyCache>(VIEW_CACHE_KEYS.hostRelayPolicy, {
            remoteDevicesDisabled: Boolean(h.remoteDevicesDisabled),
            publicRelayDisabled: Boolean(h.publicRelayDisabled),
          });
        })
        .catch(() => {
          // keep default policy
        });
    }
    return unsub;
  }, []);

  useEffect(() => {
    const cached = getCached<DetectedHarness[]>(VIEW_CACHE_KEYS.harnesses);
    if (!cached || cached.length === 0) {
      void loadHarnesses(false);
    }
    void loadAccountsSnap(false);
  }, [loadHarnesses, loadAccountsSnap]);

  useEffect(() => {
    if (harnessesRefreshTick > 0) {
      // Harnesses refresh for harnessesRefreshTick is issued once by useCompanionAndExtras
      // and broadcast here via VIEW_CACHE_KEYS.harnesses, preventing duplicate force requests.
      void loadAccountsSnap(true);
    }
  }, [harnessesRefreshTick, loadAccountsSnap]);

  return {
    harnesses,
    accountsSnap,
    scanning,
    remoteDevicesDisabled: hostRelayPolicy.remoteDevicesDisabled,
    loadHarnesses,
  };
}

function useSettingsStyleSwitch(params: {
  uiStyle: UIStyle;
  localePref: LocalePref;
  onChangeUIStyle: (style: UIStyle) => Promise<void> | void;
  onChangeLocale: (locale: LocalePref) => Promise<void> | void;
  members: ReturnType<typeof useMembersDraft>;
}) {
  const { uiStyle, localePref, onChangeUIStyle, onChangeLocale, members } = params;
  const [switchingStyle, setSwitchingStyle] = useState(false);
  const [uiStyleError, setUIStyleError] = useState<UIStyleErrorState | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  useEffect(() => {
    if (uiStyleError?.retryStyle && uiStyle === uiStyleError.retryStyle) setUIStyleError(null);
    if (uiStyleError?.retryLocale && localePref === uiStyleError.retryLocale) setUIStyleError(null);
  }, [uiStyle, localePref, uiStyleError]);

  const handleSelectUIStyle = async (next: UIStyle) => {
    if (switchingStyle) return;
    if (next === uiStyle) {
      void selectAppearance();
      setUIStyleError(null);
      return;
    }
    members.flushPendingMemberSave();
    members.clearMemberSaveTimer();
    setUIStyleError(null);
    setSwitchingStyle(true);
    try {
      await onChangeUIStyle(next);
      void selectAppearance();
      members.clearMemberDraftAfterStyleSwitch();
    } catch (e) {
      if (mountedRef.current) {
        setUIStyleError({ message: formatUIStyleSaveError(e), retryStyle: next });
      }
    } finally {
      if (mountedRef.current) setSwitchingStyle(false);
    }
  };

  const handleSelectLocale = async (next: LocalePref) => {
    if (switchingStyle) return;
    if (next === localePref) {
      setUIStyleError(null);
      return;
    }
    members.flushPendingMemberSave();
    members.clearMemberSaveTimer();
    setUIStyleError(null);
    setSwitchingStyle(true);
    try {
      await onChangeLocale(next);
      members.clearMemberDraftAfterStyleSwitch();
    } catch (e) {
      if (mountedRef.current) {
        setUIStyleError({ message: formatUIStyleSaveError(e), retryLocale: next });
      }
    } finally {
      if (mountedRef.current) setSwitchingStyle(false);
    }
  };

  return { switchingStyle, uiStyleError, setUIStyleError, handleSelectUIStyle, handleSelectLocale };
}

function SettingsNav({
  tab,
  uiStyle,
  membersNavLabel,
  cliUpdatableCount,
  remoteDevicesDisabled,
  onSelectTab,
}: {
  tab: SettingsTab;
  uiStyle: UIStyle;
  membersNavLabel: string;
  cliUpdatableCount: number;
  remoteDevicesDisabled: boolean;
  onSelectTab: (nextTab: SettingsTab) => void;
}) {
  const { t } = useI18n();
  const relaySnap = useSyncExternalStore(
    (cb) => relayClient.subscribe(cb),
    () => relayClient.getSnapshot(),
  );
  const remoteHostName =
    !relaySnap.relayShell && relaySnap.activeHostId
      ? relaySnap.hosts.find((h) => h.deviceId === relaySnap.activeHostId)?.deviceName || relaySnap.activeHostId
      : "";
  const allItems = [
    ["general", Settings, t("settings.tab.general")],
    ["members", uiStyle === "catcafe" ? Cat : Users, membersNavLabel],
    ["accounts", KeyRound, t("settings.tab.accounts")],
    ["cli", Terminal, t("settings.tab.cli")],
    ["plugins", Puzzle, t("settings.tab.plugins")],
    ["events", Webhook, t("settings.tab.events")],
    ["devices", Smartphone, t("settings.tab.devices")],
    ["storage", HardDrive, t("settings.tab.storage")],
    ["feedback", Send, t("settings.tab.feedback")],
  ] as const;
  const items = remoteDevicesDisabled ? allItems.filter(([id]) => id !== "devices") : allItems;

  return (
    <nav className="settings-nav" aria-label={t("settings.title")}>
      <div className="settings-nav-title">
        {remoteHostName ? `${t("settings.title")} · ${remoteHostName}` : t("settings.title")}
      </div>
      {items.map(([id, Icon, label]) => (
        <button
          key={id}
          type="button"
          className={`settings-nav-item${tab === id ? " is-active" : ""}`}
          onClick={() => onSelectTab(id)}
        >
          <Icon size={15} />
          <span>{label}</span>
          {id === "cli" && cliUpdatableCount > 0 && (
            <span className="settings-nav-badge" aria-label={`${cliUpdatableCount}`}>
              {cliUpdatableCount}
            </span>
          )}
        </button>
      ))}
    </nav>
  );
}

interface SettingsTabContentProps {
  tab: SettingsTab;
  props: SettingsModalProps;
  styleCopy: ReturnType<typeof getStyleCopy>;
  presets: ReturnType<typeof useUIStyle>["presets"];
  members: ReturnType<typeof useMembersDraft>;
  harnesses: DetectedHarness[];
  accountsSnap: AccountsSnapshot | null;
  scanning: boolean;
  remoteDevicesDisabled: boolean;
  cliFocusAdapter?: string;
  accountsFocusAdapter: string;
  switchingStyle: boolean;
  uiStyleError: UIStyleErrorState | null;
  memberAddRef: React.RefObject<HTMLButtonElement | null>;
  membersLeaveGuardRef: React.RefObject<MembersLeaveGuardHandle | null>;
  onAgentsChangedRef: React.RefObject<SettingsModalProps["onAgentsChanged"]>;
  loadHarnesses: (refresh?: boolean) => Promise<boolean>;
  handleCloseModal: () => void;
  handleSelectTab: (nextTab: SettingsTab, focusAdapter?: string) => void;
  handleSelectUIStyle: (next: UIStyle) => Promise<void>;
  handleSelectLocale: (next: LocalePref) => Promise<void>;
  onDismissUIStyleError: () => void;
}

function SettingsFramedTabContent(c: SettingsTabContentProps) {
  const { t } = useI18n();
  const { tab, props, styleCopy, presets, members, harnesses, accountsSnap, scanning } = c;
  const companion = props.companion ?? null;
  return (
    <>
      <SettingsHeader
        title={tab === "members" ? styleCopy.membersTitle : t(TAB_TITLE_KEYS[tab])}
        onClose={c.handleCloseModal}
      />

      {tab === "members" ? (
        <MembersPane
          members={members}
          agents={props.agents}
          companion={companion}
          harnesses={harnesses}
          accountsSnap={accountsSnap}
          presets={presets}
          uiStyle={props.uiStyle}
          resolvedLocale={props.resolvedLocale}
          initialMemberId={props.initialMemberId}
          initialOpenRoleTemplates={props.initialOpenRoleTemplates}
          leaveGuardRef={c.membersLeaveGuardRef}
          scanning={scanning}
          memberAddRef={c.memberAddRef}
          emptyMembersLabel={styleCopy.emptyMembersLabel}
          addMemberLabel={styleCopy.addMemberLabel}
          memberProfileTabLabel={styleCopy.memberProfileTabLabel}
          loadHarnesses={c.loadHarnesses}
          onAgentsChanged={() => c.onAgentsChangedRef.current()}
          onSelectTab={c.handleSelectTab}
          onRequestHarnessLogin={props.onRequestHarnessLogin}
          onOrganizeCompanion={props.onOrganizeCompanion}
          onEnableCompanionAutoOrganize={props.onEnableCompanionAutoOrganize}
          onOpenCompanionSettings={props.onOpenCompanionSettings}
        />
      ) : tab === "feedback" ? (
        <Suspense fallback={null}>
          <FeedbackView
            agents={props.agents}
            initialDraft={props.initialFeedbackDraft}
            onConsumeInitialDraft={props.onConsumeInitialFeedbackDraft}
            onOpenTopic={props.onFeedbackOpenTopic}
            onOpenMemberSettings={() => c.handleSelectTab("members")}
            onCreateAnalysisTopic={props.onFeedbackCreateAnalysisTopic}
          />
        </Suspense>
      ) : (
        <GeneralSettingsTab
          migrationAgents={props.agents}
          onMigrationStarted={props.onMigrationStarted}
          onOpenMigrationTopic={props.onFeedbackOpenTopic}
          onConfigureMembers={() => c.handleSelectTab("members")}
          themePref={props.themePref}
          uiStyle={props.uiStyle}
          localePref={props.localePref}
          resolvedLocale={props.resolvedLocale}
          newTopicButtonPosition={props.newTopicButtonPosition}
          replyFoldMode={props.replyFoldMode}
          switchingStyle={c.switchingStyle}
          uiStyleError={c.uiStyleError}
          onRetryBadge={props.onRetryBadge}
          notificationPrefs={props.notificationPrefs}
          onChangeTheme={props.onChangeTheme}
          onSelectUIStyle={c.handleSelectUIStyle}
          onSelectLocale={c.handleSelectLocale}
          onChangeNewTopicButtonPosition={props.onChangeNewTopicButtonPosition}
          onChangeReplyFoldMode={props.onChangeReplyFoldMode}
          onDismissUIStyleError={c.onDismissUIStyleError}
          onChangeNotificationPrefs={props.onChangeNotificationPrefs}
        />
      )}
    </>
  );
}

function SettingsTabContent(c: SettingsTabContentProps) {
  const { tab, props, cliFocusAdapter, accountsFocusAdapter, onAgentsChangedRef, loadHarnesses, handleCloseModal, handleSelectTab } = c;
  const projects = props.projects ?? [];

  if (tab === "storage") {
    return (
      <StorageSettingsTab
        projects={projects}
        onAnalyze={props.onFeedbackCreateAnalysisTopic}
        onMembers={() => handleSelectTab("members")}
        agents={props.agents}
        onRegisterProject={props.onRegisterProject}
        onClose={handleCloseModal}
        onWorks={props.onOpenWorks}
        onPlugins={() => handleSelectTab("plugins")}
        onTopic={props.onFeedbackOpenTopic}
      />
    );
  }
  if (tab === "devices" && !c.remoteDevicesDisabled) return <DevicesSettingsTab onClose={handleCloseModal} />;
  if (tab === "events") {
    return <IngressSettingsTab agents={props.agents} projects={projects} onClose={handleCloseModal} />;
  }
  if (tab === "plugins") {
    return (
      <PluginsSettingsTab
        initialPluginId={props.initialPluginId}
        onClose={handleCloseModal}
        onChanged={() => void loadHarnesses(true)}
      />
    );
  }
  if (tab === "cli") {
    return (
      <CLIToolsSettingsTab
        focusAdapter={cliFocusAdapter}
        agents={props.agents}
        onClose={handleCloseModal}
        onUpgraded={() => void loadHarnesses(true)}
      />
    );
  }
  if (tab === "accounts") {
    return (
      <AccountsSettingsTab
        onOpenTrend={props.onOpenTrend}
        onOpenCLITools={(id) => handleSelectTab("cli", id)}
        agents={props.agents}
        initialProvider={accountsFocusAdapter ? undefined : props.initialProvider}
        initialAdapter={accountsFocusAdapter || undefined}
        onFinishSetup={props.initialTab === "accounts" ? handleCloseModal : () => handleSelectTab("members")}
        onClose={handleCloseModal}
        onAccountsChanged={() => {
          void loadHarnesses(true);
          void onAgentsChangedRef.current();
        }}
      />
    );
  }

  return <SettingsFramedTabContent {...c} />;
}

function useSettingsModalNavigation({
  dialogRef,
  initialTab,
  initialFocusAdapter,
  remoteDevicesDisabled,
  members,
  membersLeaveGuardRef,
  onClose,
}: {
  dialogRef: React.RefObject<HTMLDivElement | null>;
  initialTab: SettingsTab;
  initialFocusAdapter?: string;
  remoteDevicesDisabled: boolean;
  members: ReturnType<typeof useMembersDraft>;
  membersLeaveGuardRef: React.RefObject<MembersLeaveGuardHandle | null>;
  onClose: () => void;
}) {
  const { L } = useI18n();
  const [tab, setTab] = useState<SettingsTab>(
    remoteDevicesDisabled && initialTab === "devices" ? "general" : initialTab,
  );
  const [cliFocusAdapter, setCliFocusAdapter] = useState<string | undefined>(() =>
    initialTab === "cli" ? initialFocusAdapter : undefined,
  );
  const [accountsFocusAdapter, setAccountsFocusAdapter] = useState<string>(() =>
    initialTab === "accounts" ? initialFocusAdapter ?? "" : "",
  );
  const { flushPendingMemberSave, openPop, setOpenPop } = members;

  useEffect(() => {
    if (remoteDevicesDisabled && tab === "devices") {
      setTab("general");
    }
  }, [remoteDevicesDisabled, tab]);

  useEffect(() => {
    if (initialTab === "cli") {
      setCliFocusAdapter(initialFocusAdapter);
    } else if (initialTab === "accounts") {
      setAccountsFocusAdapter(initialFocusAdapter ?? "");
    }
  }, [initialTab, initialFocusAdapter]);

  const handleCloseModal = useCallback(() => {
    const closeNow = () => {
      flushPendingMemberSave();
      onClose();
    };
    if (tab === "members" && membersLeaveGuardRef.current) {
      membersLeaveGuardRef.current.requestLeave(L("关闭设置", "closing settings"), closeNow);
      return;
    }
    closeNow();
  }, [flushPendingMemberSave, L, membersLeaveGuardRef, onClose, tab]);

  const handleSelectTab = useCallback(
    (nextTab: SettingsTab, focusAdapter?: string) => {
      if (remoteDevicesDisabled && nextTab === "devices") return;
      const applyTab = () => {
        if (nextTab === "cli") {
          setCliFocusAdapter(focusAdapter);
        } else if (focusAdapter !== undefined) {
          setAccountsFocusAdapter(focusAdapter);
        } else if (nextTab === "accounts") {
          setAccountsFocusAdapter("");
        }
        if (nextTab === tab) return;
        flushPendingMemberSave();
        setOpenPop("none");
        setTab(nextTab);
      };
      if (nextTab !== tab && tab === "members" && membersLeaveGuardRef.current) {
        membersLeaveGuardRef.current.requestLeave(L("切换设置页", "switching settings tab"), applyTab);
        return;
      }
      applyTab();
    },
    [flushPendingMemberSave, L, membersLeaveGuardRef, remoteDevicesDisabled, setOpenPop, tab],
  );

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.defaultPrevented) return;
      if (e.key === "Escape") {
        if (openPop !== "none") {
          setOpenPop("none");
          return;
        }
        if (dialogRef.current && hasBlockingOverlay(dialogRef.current, document.activeElement)) return;
        handleCloseModal();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [dialogRef, handleCloseModal, openPop, setOpenPop]);

  return {
    tab,
    cliFocusAdapter,
    accountsFocusAdapter,
    handleCloseModal,
    handleSelectTab,
  };
}

function useSettingsModalController(props: SettingsModalProps) {
  const {
    agents, uiStyle, localePref, resolvedLocale, initialTab = "general",
    initialFocusAdapter,
    initialMemberId, initialMemberDetailTab, initialFocusMemberAdd = false, harnessesRefreshTick = 0,
    onChangeUIStyle, onChangeLocale, onAgentsChanged, onHarnessesLoaded, onClose,
  } = props;
  const { presets } = useUIStyle();
  const { L } = useI18n();
  const styleCopy = getStyleCopy(uiStyle, resolvedLocale);

  const dialogRef = useRef<HTMLDivElement>(null);
  const memberAddRef = useRef<HTMLButtonElement>(null);
  const membersLeaveGuardRef = useRef<MembersLeaveGuardHandle | null>(null);
  const onAgentsChangedRef = useRef(onAgentsChanged);
  onAgentsChangedRef.current = onAgentsChanged;

  useDialogFocusTrap(dialogRef, {
    initialFocusRef: initialTab === "members" && initialFocusMemberAdd ? memberAddRef : undefined,
  });

  const cliUpdateView = useSyncExternalStore(
    subscribeCLIUpdateState, getCLIUpdateState, getCLIUpdateState,
  );
  const cliUpdatableCount = getCLIUpdateBadgeCount(cliUpdateView);

  const { harnesses, accountsSnap, scanning, remoteDevicesDisabled, loadHarnesses } = useSettingsModalData(
    harnessesRefreshTick, onHarnessesLoaded,
  );

  useEffect(() => {
    if (initialTab === "members" && initialFocusMemberAdd) {
      memberAddRef.current?.focus();
    }
  }, [initialTab, initialFocusMemberAdd]);

  const members = useMembersDraft({
    agents, harnesses, presets, uiStyle, initialMemberId, initialMemberDetailTab, onAgentsChanged, loadHarnesses, L,
  });

  const styleSwitch = useSettingsStyleSwitch({
    uiStyle, localePref, onChangeUIStyle, onChangeLocale, members,
  });

  const nav = useSettingsModalNavigation({
    dialogRef,
    initialTab,
    initialFocusAdapter,
    remoteDevicesDisabled,
    members,
    membersLeaveGuardRef,
    onClose,
  });

  return {
    dialogRef, presets, styleCopy, memberAddRef, membersLeaveGuardRef, onAgentsChangedRef, cliUpdatableCount,
    harnesses, accountsSnap, scanning, remoteDevicesDisabled, loadHarnesses, members, styleSwitch, nav,
  };
}

export function SettingsModal(props: SettingsModalProps) {
  const { t } = useI18n();
  const c = useSettingsModalController(props);

  return (
    <div
      className="modal-backdrop"
      onClick={() => {
        if (c.members.openPop !== "none") {
          c.members.setOpenPop("none");
          return;
        }
        c.nav.handleCloseModal();
      }}
    >
      <div
        ref={c.dialogRef}
        className={`settings-modal${c.nav.tab === "feedback" ? " is-feedback" : ""}`}
        onClick={(e) => {
          e.stopPropagation();
          if (c.members.openPop !== "none") c.members.setOpenPop("none");
        }}
        role="dialog"
        aria-modal="true"
        aria-label={t("settings.title")}
        tabIndex={-1}
      >
        <SettingsNav
          tab={c.nav.tab}
          uiStyle={props.uiStyle}
          membersNavLabel={c.styleCopy.membersNavLabel}
          cliUpdatableCount={c.cliUpdatableCount}
          remoteDevicesDisabled={c.remoteDevicesDisabled}
          onSelectTab={c.nav.handleSelectTab}
        />

        <section className="settings-content">
          <SettingsTabContent
            tab={c.nav.tab}
            props={props}
            styleCopy={c.styleCopy}
            presets={c.presets}
            members={c.members}
            harnesses={c.harnesses}
            accountsSnap={c.accountsSnap}
            scanning={c.scanning}
            remoteDevicesDisabled={c.remoteDevicesDisabled}
            cliFocusAdapter={c.nav.cliFocusAdapter}
            accountsFocusAdapter={c.nav.accountsFocusAdapter}
            switchingStyle={c.styleSwitch.switchingStyle}
            uiStyleError={c.styleSwitch.uiStyleError}
            memberAddRef={c.memberAddRef}
            membersLeaveGuardRef={c.membersLeaveGuardRef}
            onAgentsChangedRef={c.onAgentsChangedRef}
            loadHarnesses={c.loadHarnesses}
            handleCloseModal={c.nav.handleCloseModal}
            handleSelectTab={c.nav.handleSelectTab}
            handleSelectUIStyle={c.styleSwitch.handleSelectUIStyle}
            handleSelectLocale={c.styleSwitch.handleSelectLocale}
            onDismissUIStyleError={() => c.styleSwitch.setUIStyleError(null)}
          />
        </section>
      </div>
    </div>
  );
}
