import { AlertCircle, Bell, BellOff, BellRing, Settings, Volume2 } from "lucide-react";
import { useMemo } from "react";
import { getDesktopPlatform } from "../../lib/desktopBridge";
import { useI18n } from "../../lib/i18n";
import {
  playAlertSound,
  type NotificationKind,
  type NotificationPrefs,
  type SoundVolume,
  type TrayFriendAlertStyle,
} from "../../lib/notifications";
import { useDesktopNotifications } from "./useDesktopNotifications";
import { Checkbox } from "../../ui/Checkbox";

export interface NotificationsSectionProps {
  notificationPrefs: NotificationPrefs;
  onRetryBadge?: () => void;
  onChangeNotificationPrefs: (next: NotificationPrefs) => void;
}

interface DesktopNotificationRowProps {
  desk: ReturnType<typeof useDesktopNotifications>;
  notificationPrefs: NotificationPrefs;
  onChangeNotificationPrefs: (next: NotificationPrefs) => void;
}

function DesktopNotificationRow({
  desk,
  notificationPrefs,
  onChangeNotificationPrefs,
}: DesktopNotificationRowProps) {
  const { L } = useI18n();
  return (
    <div className="general-inset-row">
      <div className="general-row-copy" title={desk.desktopSubtext}>
        <div className="general-row-inline">
          <span className="general-row-title">
            {desk.desktopApp ? L("系统桌面通知", "Desktop notifications") : L("浏览器桌面通知", "Browser notifications")}
          </span>
          <span className="general-row-hint">{desk.desktopCompactSubtext}</span>
        </div>
        {desk.testNoticeMsg && <div className="general-row-feedback">{desk.testNoticeMsg}</div>}
      </div>
      <div className="general-row-ctrl">
        {desk.desktopPerm === "granted" ? (
          <>
            {notificationPrefs.desktopEnabled && (
              <button
                type="button"
                className={`btn notify-test-btn${desk.testSent ? " is-sent" : ""}`}
                onClick={() => void desk.handleTestDesktop()}
              >
                {desk.testSent ? (
                  <BellRing key={desk.testRingKey} size={12} className="notify-test-bell is-ringing" />
                ) : (
                  <Bell size={12} className="notify-test-bell" />
                )}
                <span>{desk.testSent ? L("已发出", "Sent") : L("测试", "Test")}</span>
              </button>
            )}
            <div className="seg">
              <button
                type="button"
                className={`seg-btn${notificationPrefs.desktopEnabled ? " is-active" : ""}`}
                onClick={() => onChangeNotificationPrefs({ ...notificationPrefs, desktopEnabled: true })}
              >
                <span>{L("开启", "On")}</span>
              </button>
              <button
                type="button"
                className={`seg-btn${!notificationPrefs.desktopEnabled ? " is-active" : ""}`}
                onClick={() => onChangeNotificationPrefs({ ...notificationPrefs, desktopEnabled: false })}
              >
                <span>{L("关闭", "Off")}</span>
              </button>
            </div>
          </>
        ) : desk.desktopPerm === "default" ? (
          <button type="button" className="btn btn-sm primary" onClick={() => void desk.handleEnableDesktop()}>
            <Bell size={12} />
            <span>{L("授权并开启", "Allow & enable")}</span>
          </button>
        ) : desk.desktopPerm === "denied" && desk.desktopApp && desk.canOpenDesktopSettings ? (
          <button type="button" className="btn btn-sm" onClick={() => void desk.handleOpenDesktopSettings()}>
            <Settings size={12} />
            <span>{L("打开系统设置", "Open System Settings")}</span>
          </button>
        ) : (
          <span className="notify-perm-tag">
            {desk.desktopPerm === "denied"
              ? desk.desktopApp
                ? L("系统已关闭", "Disabled in OS")
                : L("已拦截", "Blocked")
              : L("不可用", "Unavailable")}
          </span>
        )}
      </div>
    </div>
  );
}

interface DesktopBadgeRowProps {
  badgePlatform: "windows" | "darwin";
  notificationPrefs: NotificationPrefs;
  onRetryBadge?: () => void;
  onChangeNotificationPrefs: (next: NotificationPrefs) => void;
}

function DesktopBadgeRow({
  badgePlatform,
  notificationPrefs,
  onRetryBadge,
  onChangeNotificationPrefs,
}: DesktopBadgeRowProps) {
  const { L } = useI18n();
  const badgeHint = L(
    "按未读消息或待办话题合并计数（每话题只计一次），同步控制托盘/菜单栏角标，不影响应用内提醒",
    "Counts topics with unread messages or pending items once; also controls tray/menu bar badge without affecting in-app alerts.",
  );
  return (
    <>
      <div className="general-inset-row">
        <div className="general-row-copy" title={badgeHint}>
          <div className="general-row-inline">
            <span className="general-row-title">
              {badgePlatform === "windows"
                ? L("任务栏提醒角标", "Taskbar alert badge")
                : L("应用图标提醒数", "App icon alert count")}
            </span>
            <span className="general-row-hint">{badgeHint}</span>
          </div>
          {onRetryBadge && (
            <div className="general-style-feedback" role="alert" aria-live="assertive" style={{ marginTop: 6 }}>
              <AlertCircle size={13} aria-hidden="true" className="general-style-feedback-icon" />
              <span className="general-style-feedback-text">
                {L("未能确认桌面角标更新", "Could not confirm the badge update")}
              </span>
              <button type="button" className="general-style-feedback-btn" onClick={onRetryBadge}>
                {L("重试", "Retry")}
              </button>
            </div>
          )}
        </div>
        <div className="general-row-ctrl">
          <div className="seg">
            {[true, false].map((enabled) => (
              <button
                key={String(enabled)}
                type="button"
                aria-pressed={notificationPrefs.desktopBadgeEnabled === enabled}
                className={notificationPrefs.desktopBadgeEnabled === enabled ? "seg-btn is-active" : "seg-btn"}
                onClick={() => onChangeNotificationPrefs({ ...notificationPrefs, desktopBadgeEnabled: enabled })}
              >
                {enabled ? L("开启", "On") : L("关闭", "Off")}
              </button>
            ))}
          </div>
        </div>
      </div>
      <div className="inset-div" />

      <div className="general-inset-row">
        <div
          className="general-row-copy"
          title={L(
            "收到好友或群聊新消息时，托盘图标闪动头像并支持悬停查看未读列表；工作台话题（含自由话题与跨设备事项）继续用数字角标区分",
            "Flashes the sender avatar in the tray on new friend or group messages with a hover unread list; workbench topics keep numeric badges.",
          )}
        >
          <div className="general-row-inline">
            <span className="general-row-title">
              {badgePlatform === "windows"
                ? L("托盘好友消息提醒", "Tray friend alerts")
                : L("菜单栏好友消息提醒", "Menu bar friend alerts")}
            </span>
            <span className="general-row-hint">
              {L(
                "悬停查看未读列表，与工作数字角标分开",
                "Hover for unread list, separate from work counts",
              )}
            </span>
          </div>
        </div>
        <div className="general-row-ctrl">
          <div className="seg">
            {(
              [
                { id: "avatar", label: L("头像闪动", "Avatar flash") },
                { id: "dot", label: L("红点轻闪", "Red dot") },
                { id: "off", label: L("关闭", "Off") },
              ] as const
            ).map((opt: { id: TrayFriendAlertStyle; label: string }) => (
              <button
                key={opt.id}
                type="button"
                aria-pressed={notificationPrefs.trayFriendStyle === opt.id}
                className={notificationPrefs.trayFriendStyle === opt.id ? "seg-btn is-active" : "seg-btn"}
                onClick={() => onChangeNotificationPrefs({ ...notificationPrefs, trayFriendStyle: opt.id })}
              >
                <span>{opt.label}</span>
              </button>
            ))}
          </div>
        </div>
      </div>
      <div className="inset-div" />
    </>
  );
}

interface SoundAndScopeRowsProps {
  notificationPrefs: NotificationPrefs;
  onChangeNotificationPrefs: (next: NotificationPrefs) => void;
}

function SoundAndScopeRows({ notificationPrefs, onChangeNotificationPrefs }: SoundAndScopeRowsProps) {
  const { L } = useI18n();
  const handleSoundSelect = (val: "off" | SoundVolume) => {
    if (val === "off") {
      onChangeNotificationPrefs({ ...notificationPrefs, soundEnabled: false });
      return;
    }
    onChangeNotificationPrefs({ ...notificationPrefs, soundEnabled: true, soundVolume: val });
    playAlertSound("ping", val);
  };

  return (
    <>
      <div className="general-inset-row">
        <div
          className="general-row-copy"
          title={L(
            "「木音」用拇指琴、竖琴等乐器实录区分 @你、报错、完工与交稿",
            "Recorded instruments including kalimba and harp distinguish mentions, errors, completions, and new works",
          )}
        >
          <div className="general-row-inline">
            <span className="general-row-title">{L("提示音", "Alert sound")}</span>
            <span className="general-row-hint">
              {L("区分 @你 / 报错 / 完工 / 交稿", "Distinct tones per event type")}
            </span>
          </div>
        </div>
        <div className="seg">
          {(
            [
              { id: "off", label: L("关闭", "Off") },
              { id: "low", label: L("轻", "Low") },
              { id: "medium", label: L("中", "Med") },
              { id: "high", label: L("响", "High") },
            ] as const
          ).map((opt) => {
            const active =
              opt.id === "off"
                ? !notificationPrefs.soundEnabled
                : notificationPrefs.soundEnabled && notificationPrefs.soundVolume === opt.id;
            return (
              <button
                key={opt.id}
                type="button"
                className={`seg-btn${active ? " is-active" : ""}`}
                onClick={() => handleSoundSelect(opt.id)}
              >
                <span>{opt.label}</span>
              </button>
            );
          })}
        </div>
      </div>

      <div className="inset-div" />

      <div className="general-inset-row">
        <div
          className="general-row-copy"
          title={L(
            "默认正盯着当前话题时不打扰，切到别的话题或别的窗口时提醒",
            "By default stays quiet while you're viewing the active topic, and alerts when you switch away",
          )}
        >
          <div className="general-row-inline">
            <span className="general-row-title">{L("提醒时机", "When to notify")}</span>
            <span className="general-row-hint">
              {notificationPrefs.scope === "unfocused"
                ? L("切出当前话题时触发", "Only when away from the topic")
                : L("当前与后台均提醒", "Always, including active topic")}
            </span>
          </div>
        </div>
        <div className="seg">
          <button
            type="button"
            className={`seg-btn${notificationPrefs.scope === "unfocused" ? " is-active" : ""}`}
            onClick={() => onChangeNotificationPrefs({ ...notificationPrefs, scope: "unfocused" })}
          >
            <span>{L("未聚焦时", "When unfocused")}</span>
          </button>
          <button
            type="button"
            className={`seg-btn${notificationPrefs.scope === "always" ? " is-active" : ""}`}
            onClick={() => onChangeNotificationPrefs({ ...notificationPrefs, scope: "always" })}
          >
            <span>{L("始终响铃", "Always")}</span>
          </button>
        </div>
      </div>
    </>
  );
}

function NotificationEventsBlock({
  notificationPrefs,
  onToggleEvent,
}: {
  notificationPrefs: NotificationPrefs;
  onToggleEvent: (kind: NotificationKind, checked: boolean) => void;
}) {
  const { L } = useI18n();
  const eventRows = useMemo<{ kind: NotificationKind; title: string; desc: string }[]>(
    () => [
      {
        kind: "ping",
        title: L("@我 / 等你回复", "Mentions / Needs reply"),
        desc: L(
          "成员调用 clowder ping 主动 @ 你，或外部事件进入「待我回复」",
          "When a member pings you via `clowder ping` or an external event awaits your reply",
        ),
      },
      {
        kind: "error",
        title: L("运行出错 / 需要重登", "Errors / Re-auth needed"),
        desc: L(
          "成员异常中断、自动重试耗尽或本机 CLI 登录凭证过期",
          "When an agent errors out, exhausts retries, or needs CLI re-authentication",
        ),
      },
      {
        kind: "done",
        title: L("后台任务完成", "Background turn finished"),
        desc: L(
          "话题内整轮所有成员回复收工（手动停止不触发）",
          "When all agents finish a turn in a topic (skipped on manual stop)",
        ),
      },
      {
        kind: "work",
        title: L("新作品交稿", "New work published"),
        desc: L(
          "成员发布新版本交互原型、图表或文档作品",
          "When an agent publishes a new interactive prototype, chart, or document",
        ),
      },
    ],
    [L],
  );

  return (
    <div className="general-events-block">
      <div className="general-events-subhead">{L("触发提醒的场景", "Notify on events")}</div>
      <div className="general-events-grid">
        {eventRows.map((row) => (
          <div key={row.kind} className="general-event-cell">
            <Checkbox
              className="general-event-check"
              title={row.desc}
              checked={notificationPrefs.events[row.kind]}
              onChange={(checked) => onToggleEvent(row.kind, checked)}
            >
              <span className="general-event-title">{row.title}</span>
            </Checkbox>
            <button
              type="button"
              className="icon-btn notify-preview-btn"
              title={L(`试听「${row.title}」提示音`, `Preview "${row.title}" sound`)}
              onClick={() => playAlertSound(row.kind, notificationPrefs.soundVolume)}
            >
              <Volume2 size={13} />
            </button>
          </div>
        ))}
      </div>
    </div>
  );
}

export function NotificationsSection({
  notificationPrefs,
  onRetryBadge,
  onChangeNotificationPrefs,
}: NotificationsSectionProps) {
  const { L } = useI18n();
  const desk = useDesktopNotifications(notificationPrefs, onChangeNotificationPrefs);
  const badgePlatform = desk.desktopApp && getDesktopPlatform();

  const handleToggleEvent = (kind: NotificationKind, checked: boolean) => {
    onChangeNotificationPrefs({
      ...notificationPrefs,
      events: { ...notificationPrefs.events, [kind]: checked },
    });
  };

  return (
    <>
      <div className="general-sec-head general-sec-gap">
        <span>{L("通知与提醒", "Notifications & Alerts")}</span>
        <span className="general-sec-meta">{L("仅当前设备生效", "This device only")}</span>
      </div>

      {notificationPrefs.muted && (
        <div className="notify-muted-banner">
          <BellOff size={14} />
          <span>
            {L(
              "当前处于临时静音，所有桌面通知与提示音已暂停",
              "Temporarily muted — all desktop notifications and sounds are paused",
            )}
          </span>
          <button
            type="button"
            className="btn btn-sm"
            onClick={() => onChangeNotificationPrefs({ ...notificationPrefs, muted: false })}
          >
            {L("恢复提醒", "Unmute")}
          </button>
        </div>
      )}

      <div className="inset-group">
        <DesktopNotificationRow
          desk={desk}
          notificationPrefs={notificationPrefs}
          onChangeNotificationPrefs={onChangeNotificationPrefs}
        />
        <div className="inset-div" />

        {(badgePlatform === "windows" || badgePlatform === "darwin") && (
          <DesktopBadgeRow
            badgePlatform={badgePlatform}
            notificationPrefs={notificationPrefs}
            onRetryBadge={onRetryBadge}
            onChangeNotificationPrefs={onChangeNotificationPrefs}
          />
        )}

        <SoundAndScopeRows
          notificationPrefs={notificationPrefs}
          onChangeNotificationPrefs={onChangeNotificationPrefs}
        />
        <div className="inset-div" />

        <NotificationEventsBlock
          notificationPrefs={notificationPrefs}
          onToggleEvent={handleToggleEvent}
        />
      </div>
    </>
  );
}
