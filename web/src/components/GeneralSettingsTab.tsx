import type { Agent, Locale, LocalePref, Topic, UIStyle } from "../lib/api";
import type { ReplyFoldMode } from "../lib/messageFold";
import type { NewTopicButtonPosition } from "../lib/newTopicPrefs";
import type { NotificationPrefs } from "../lib/notifications";
import type { ThemePref } from "./SettingsModal";
import { AppearanceSection } from "./general/AppearanceSection";
import { ChatArchiveSection } from "./general/ChatArchiveSection";
import { NotificationsSection } from "./general/NotificationsSection";
import { SystemSection } from "./general/SystemSection";
import { UserProfileSection } from "./general/UserProfileSection";
import "./GeneralSettingsTab.css";
import "./general/AppearanceSection.css";

interface GeneralSettingsTabProps {
  migrationAgents: Agent[];
  onMigrationStarted: (topic: Topic) => void;
  onOpenMigrationTopic?: (topicId: string) => void;
  onConfigureMembers: () => void;
  themePref: ThemePref;
  uiStyle: UIStyle;
  localePref: LocalePref;
  resolvedLocale: Locale;
  newTopicButtonPosition: NewTopicButtonPosition;
  replyFoldMode: ReplyFoldMode;
  switchingStyle: boolean;
  uiStyleError: {
    message: string;
    retryStyle?: UIStyle;
    retryLocale?: LocalePref;
  } | null;
  onRetryBadge?: () => void;
  notificationPrefs: NotificationPrefs;
  onChangeTheme: (pref: ThemePref) => void;
  onSelectUIStyle: (style: UIStyle) => Promise<void> | void;
  onSelectLocale: (locale: LocalePref) => Promise<void> | void;
  onChangeNewTopicButtonPosition: (pos: NewTopicButtonPosition) => void;
  onChangeReplyFoldMode: (mode: ReplyFoldMode) => void;
  onDismissUIStyleError: () => void;
  onChangeNotificationPrefs: (next: NotificationPrefs) => void;
}

export function GeneralSettingsTab({
  migrationAgents,
  onMigrationStarted,
  onOpenMigrationTopic,
  onConfigureMembers,
  themePref,
  uiStyle,
  localePref,
  resolvedLocale,
  newTopicButtonPosition,
  replyFoldMode,
  switchingStyle,
  uiStyleError,
  onRetryBadge,
  notificationPrefs,
  onChangeTheme,
  onSelectUIStyle,
  onSelectLocale,
  onChangeNewTopicButtonPosition,
  onChangeReplyFoldMode,
  onDismissUIStyleError,
  onChangeNotificationPrefs,
}: GeneralSettingsTabProps) {
  return (
    <div className="settings-body">
      <UserProfileSection />

      <AppearanceSection
        themePref={themePref}
        uiStyle={uiStyle}
        newTopicButtonPosition={newTopicButtonPosition}
        switchingStyle={switchingStyle}
        uiStyleError={uiStyleError}
        onChangeTheme={onChangeTheme}
        onSelectUIStyle={onSelectUIStyle}
        onSelectLocale={onSelectLocale}
        onChangeNewTopicButtonPosition={onChangeNewTopicButtonPosition}
        onDismissUIStyleError={onDismissUIStyleError}
      />

      <ChatArchiveSection
        replyFoldMode={replyFoldMode}
        onChangeReplyFoldMode={onChangeReplyFoldMode}
      />

      <NotificationsSection
        notificationPrefs={notificationPrefs}
        onRetryBadge={onRetryBadge}
        onChangeNotificationPrefs={onChangeNotificationPrefs}
      />

      <SystemSection
        migrationAgents={migrationAgents}
        localePref={localePref}
        resolvedLocale={resolvedLocale}
        switchingStyle={switchingStyle}
        onSelectLocale={onSelectLocale}
        onMigrationStarted={onMigrationStarted}
        onOpenMigrationTopic={onOpenMigrationTopic}
        onConfigureMembers={onConfigureMembers}
      />
    </div>
  );
}
