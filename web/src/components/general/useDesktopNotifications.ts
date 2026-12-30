import { useEffect, useRef, useState } from "react";
import {
  getDesktopBridgeInfo,
  isDesktopApp,
  openDesktopNotificationSettings,
} from "../../lib/desktopBridge";
import { useI18n } from "../../lib/i18n";
import {
  getDesktopPermissionState,
  playAlertSound,
  refreshDesktopPermissionState,
  requestDesktopPermission,
  sendPreviewDesktopNotification,
  subscribeDesktopPermissionChange,
  type DesktopPermissionState,
  type NotificationPrefs,
} from "../../lib/notifications";

type TranslateFn = ReturnType<typeof useI18n>["L"];

function formatDesktopSubtext(
  perm: DesktopPermissionState,
  enabled: boolean,
  desktopApp: boolean,
  L: TranslateFn,
): string {
  switch (perm) {
    case "granted":
      return enabled
        ? L(
            "已授权，后台触发提醒时弹出系统通知，点击直达对应话题",
            "Allowed — sends desktop notifications in the background and jumps to the topic on click",
          )
        : desktopApp
          ? L("已获系统通知授权，当前已关闭桌面弹窗", "System permission granted; popups are currently off")
          : L("已获浏览器授权，当前已关闭桌面弹窗", "Browser permission granted; popups are currently off");
    case "default":
      return desktopApp
        ? L(
            "首次开启时将请求系统通知权限，未授权前仅播放提示音",
            "Will ask for system permission when enabled; only alert sounds play until granted",
          )
        : L(
            "首次开启时请求浏览器权限，未授权前仅播放提示音与标题角标",
            "Will ask for browser permission when enabled; sounds and tab badge still work",
          );
    case "denied":
      return desktopApp
        ? L(
            "系统已关闭 Clowder AI 通知权限，请在系统设置中重新允许",
            "Notifications are disabled for Clowder in system settings",
          )
        : L(
            "已被浏览器拦截，请在地址栏左侧站点设置中重新允许通知",
            "Blocked by browser — re-enable in site settings from the address bar",
          );
    case "insecure":
      return L(
        "当前为非 HTTPS / 非 localhost 访问，浏览器禁用桌面通知（提示音与标题角标仍可用）",
        "Disabled on non-HTTPS / non-localhost origins (sounds and tab badge still work)",
      );
    default:
      return desktopApp
        ? L(
            "当前运行方式不支持系统通知，请通过已安装的桌面应用打开",
            "System notifications require the installed desktop app",
          )
        : L("当前浏览器不支持桌面通知 API", "This browser does not support desktop notifications");
  }
}

function formatDesktopCompactSubtext(
  perm: DesktopPermissionState,
  enabled: boolean,
  desktopApp: boolean,
  L: TranslateFn,
): string {
  switch (perm) {
    case "granted":
      return enabled
        ? L("已授权 · 点击通知直达话题", "Allowed · click to jump to topic")
        : L("已获授权 · 当前已关闭弹窗", "Allowed · popups off");
    case "default":
      return L("首次开启时请求权限", "Prompts on first enable");
    case "denied":
      return desktopApp ? L("系统已关闭通知权限", "Blocked in system settings") : L("浏览器已拦截通知", "Blocked by browser");
    case "insecure":
      return L("非 HTTPS / localhost 已禁用", "Requires HTTPS or localhost");
    default:
      return desktopApp ? L("仅桌面应用可用", "Desktop app only") : L("当前浏览器不支持", "Not supported");
  }
}

function formatDeniedNotice(desktopApp: boolean, canOpenDesktopSettings: boolean, L: TranslateFn): string {
  if (!desktopApp) {
    return L(
      "浏览器已拦截通知权限，请点地址栏左侧图标重新允许",
      "Browser blocked notifications. Click the icon in the address bar to allow.",
    );
  }
  return canOpenDesktopSettings
    ? L(
        "系统通知权限未开启，请点右侧「打开系统设置」重新允许",
        "System notification permission is off. Click Open System Settings to allow.",
      )
    : L(
        "系统通知权限已关闭，请在系统设置中允许 Clowder AI 发送通知",
        "System notifications are off. Allow Clowder in your OS notification settings.",
      );
}

function useDesktopPermissionSync(desktopApp: boolean) {
  const [desktopPerm, setDesktopPerm] = useState<DesktopPermissionState>(() => getDesktopPermissionState());

  useEffect(() => {
    const syncPerm = () => {
      if (desktopApp) {
        void refreshDesktopPermissionState().then(setDesktopPerm);
      } else {
        setDesktopPerm(getDesktopPermissionState());
      }
    };
    syncPerm();
    const unsub = subscribeDesktopPermissionChange(setDesktopPerm);
    window.addEventListener("focus", syncPerm);
    document.addEventListener("visibilitychange", syncPerm);
    return () => {
      unsub();
      window.removeEventListener("focus", syncPerm);
      document.removeEventListener("visibilitychange", syncPerm);
    };
  }, [desktopApp]);

  return { desktopPerm, setDesktopPerm };
}

async function runPreviewDesktopNotification(
  notificationPrefs: NotificationPrefs,
  desktopApp: boolean,
  testSentTimerRef: React.RefObject<number | null>,
  setTestSent: React.Dispatch<React.SetStateAction<boolean>>,
  setTestRingKey: React.Dispatch<React.SetStateAction<number>>,
  setTestNoticeMsg: React.Dispatch<React.SetStateAction<string>>,
  setDesktopPerm: React.Dispatch<React.SetStateAction<DesktopPermissionState>>,
  L: TranslateFn,
) {
  const ok = await sendPreviewDesktopNotification({
    title: L("测试通知 · Clowder AI", "Test notification · Clowder"),
    body: L(
      "Claude @了你：这是一条桌面通知预览，点击可回到猫咖窗口",
      "Claude pinged you: this is a desktop notification preview. Click to return to Clowder.",
    ),
  });
  if (testSentTimerRef.current !== null) {
    window.clearTimeout(testSentTimerRef.current);
    testSentTimerRef.current = null;
  }
  if (ok) {
    if (notificationPrefs.soundEnabled) playAlertSound("ping", notificationPrefs.soundVolume);
    setTestSent(true);
    setTestRingKey((k) => k + 1);
    testSentTimerRef.current = window.setTimeout(() => {
      setTestSent(false);
      testSentTimerRef.current = null;
    }, 2200);
  } else {
    setTestSent(false);
    if (desktopApp) void refreshDesktopPermissionState().then(setDesktopPerm);
    setTestNoticeMsg(
      desktopApp
        ? L("发送失败，请检查系统通知设置是否允许 Clowder AI 提醒", "Failed to send. Check that system notifications are allowed for Clowder.")
        : L("发送失败，请检查系统通知中心是否开启了浏览器提醒", "Failed to send. Check that your OS allows notifications from this browser."),
    );
  }
}

export function useDesktopNotifications(
  notificationPrefs: NotificationPrefs,
  onChangeNotificationPrefs: (next: NotificationPrefs) => void,
) {
  const { L } = useI18n();
  const desktopApp = isDesktopApp();
  const canOpenDesktopSettings = Boolean(getDesktopBridgeInfo()?.canOpenSettings);
  const { desktopPerm, setDesktopPerm } = useDesktopPermissionSync(desktopApp);
  const [testNoticeMsg, setTestNoticeMsg] = useState("");
  const [testSent, setTestSent] = useState(false);
  const [testRingKey, setTestRingKey] = useState(0);
  const testSentTimerRef = useRef<number | null>(null);

  useEffect(() => () => {
    if (testSentTimerRef.current !== null) window.clearTimeout(testSentTimerRef.current);
  }, []);

  useEffect(() => {
    if (!notificationPrefs.desktopEnabled) {
      if (testSentTimerRef.current !== null) {
        window.clearTimeout(testSentTimerRef.current);
        testSentTimerRef.current = null;
      }
      setTestSent(false);
    }
  }, [notificationPrefs.desktopEnabled]);

  const handleEnableDesktop = async () => {
    setTestNoticeMsg("");
    const res = await requestDesktopPermission();
    setDesktopPerm(res);
    if (res === "granted") {
      onChangeNotificationPrefs({ ...notificationPrefs, desktopEnabled: true, muted: false });
      await sendPreviewDesktopNotification({
        title: L("Clowder AI 桌面通知已开启", "Clowder desktop notifications enabled"),
        body: L(
          "当成员 @你、运行出错或后台任务完成时，会在这里提醒你。",
          "You'll be notified here when a member pings you, hits an error, or finishes a turn.",
        ),
        autoCloseMs: 4500,
      });
    } else if (res === "denied") {
      setTestNoticeMsg(formatDeniedNotice(desktopApp, canOpenDesktopSettings, L));
    }
  };

  const handleOpenDesktopSettings = async () => {
    setTestNoticeMsg("");
    const ok = await openDesktopNotificationSettings();
    setTestNoticeMsg(
      ok
        ? L(
            "已打开系统通知设置，允许 Clowder AI 后返回窗口即自动生效",
            "Opened system notification settings. Allow Clowder and return here to take effect.",
          )
        : L(
            "无法自动打开系统设置，请手动前往「系统设置 → 通知 → Clowder AI」开启",
            "Could not open system settings automatically. Enable Clowder under System Settings → Notifications.",
          ),
    );
  };

  const handleTestDesktop = async () => {
    setTestNoticeMsg("");
    if (desktopPerm !== "granted") return;
    await runPreviewDesktopNotification(
      notificationPrefs, desktopApp, testSentTimerRef, setTestSent, setTestRingKey, setTestNoticeMsg, setDesktopPerm, L,
    );
  };

  return {
    desktopApp, desktopPerm, canOpenDesktopSettings, testNoticeMsg, testSent, testRingKey,
    desktopSubtext: formatDesktopSubtext(desktopPerm, notificationPrefs.desktopEnabled, desktopApp, L),
    desktopCompactSubtext: formatDesktopCompactSubtext(desktopPerm, notificationPrefs.desktopEnabled, desktopApp, L),
    handleEnableDesktop, handleOpenDesktopSettings, handleTestDesktop,
  };
}
