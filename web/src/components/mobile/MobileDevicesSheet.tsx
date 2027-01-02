import { enableHarmonyNotifications, scanHarmonyQr, useHarmonyStatus } from "../../lib/harmonyBridge";
import { Check, Laptop, Monitor, QrCode, RefreshCw, Server, Trash2, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  checkAndroidUpdate,
  getAndroidHostInfo,
  isAndroidApp,
  openAndroidBatterySettings,
  requestAndroidNotificationPermission,
  requestAndroidQrScan,
  setAndroidKeepAlive,
  setAndroidUpdateChannel,
  startAndroidUpdateInstall,
  subscribeAndroidEvents,
  supportsAndroidSelfUpdate,
  type AndroidUpdateState,
} from "../../lib/androidBridge";
import { relayClient, type RelayHostState } from "../../lib/relayClient";
import { MobileBottomSheet } from "./MobileBottomSheet";
import { useAndroidUpdateState } from "./MobileTabChrome";
import type { ThemeChoice } from "./mobileTypes";
import "./MobileDevicesSheet.css";

function pickHostIcon(name: string) {
  const low = name.toLowerCase();
  if (low.includes("win") || low.includes("server") || low.includes("linux") || low.includes("nas")) {
    return <Server size={15} />;
  }
  if (low.includes("air") || low.includes("book") || low.includes("laptop")) {
    return <Laptop size={15} />;
  }
  return <Monitor size={15} />;
}

export interface MobileDevicesSheetProps {
  open: boolean;
  initialPairError?: string;
  hosts: RelayHostState[];
  activeHost: RelayHostState | undefined;
  themeChoice: ThemeChoice;
  onChangeTheme: (next: ThemeChoice) => void;
  L: (zh: string, en: string) => string;
  onClose: () => void;
  showToast: (msg: string) => void;
}

type BarcodeDetectorCtor = new (opts: { formats: string[] }) => {
  detect: (src: ImageBitmapSource) => Promise<Array<{ rawValue?: string }>>;
};

function useQrCameraScanner(
  L: (zh: string, en: string) => string,
  onDetected: (raw: string) => Promise<void>,
  onError: (msg: string) => void,
) {
  const harmony = useHarmonyStatus();
  const [scanning, setScanning] = useState(false);
  const videoRef = useRef<HTMLVideoElement | null>(null);
  const scanStopRef = useRef<(() => void) | null>(null);

  const stopCameraScan = useCallback(() => {
    if (scanStopRef.current) {
      scanStopRef.current();
      scanStopRef.current = null;
    }
    scanHarmonyQr();
    setScanning(false);
  }, []);

  useEffect(() => () => stopCameraScan(), [stopCameraScan]);

  const startCameraScan = async (gallery = false) => {
    onError("");
    if (harmony !== "absent") {
      scanHarmonyQr((text) => {
        if (text === null && gallery) onError(L("未识别到配对码，请选择清晰的二维码图片。", "No pairing code detected. Choose a clear QR image."));
        else if (text === null) onError(L("系统扫码不可用，请粘贴配对链接。", "Scanner unavailable. Paste a pairing link."));
        else if (text) void onDetected(text);
      }, gallery);
      return;
    }
    if (isAndroidApp()) {
      try {
        const scanned = await requestAndroidQrScan();
        if (scanned) await onDetected(scanned);
      } catch (err) {
        onError(
          err instanceof Error && err.message
            ? err.message
            : L("无法打开相机扫码，请检查相机权限。", "Could not open camera scanner. Check camera permission."),
        );
      }
      return;
    }
    const DetectorCtor = (window as unknown as { BarcodeDetector?: BarcodeDetectorCtor })
      .BarcodeDetector;
    if (!DetectorCtor || !navigator.mediaDevices?.getUserMedia) {
      onError(
        L(
          "当前浏览器不支持网页直扫，请直接用手机系统相机扫二维码，或粘贴配对链接。",
          "In-browser QR scanning is not supported here. Scan the QR code with your phone's camera app or paste the pairing link.",
        ),
      );
      return;
    }
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { facingMode: "environment" },
        audio: false,
      });
      setScanning(true);
      const detector = new DetectorCtor({ formats: ["qr_code"] });
      let alive = true;
      scanStopRef.current = () => {
        alive = false;
        stream.getTracks().forEach((tr) => tr.stop());
      };

      window.setTimeout(() => {
        const video = videoRef.current;
        if (!video || !alive) return;
        video.srcObject = stream;
        void video.play();
        const tick = async () => {
          if (!alive || !videoRef.current) return;
          try {
            if (videoRef.current.readyState >= 2) {
              const codes = await detector.detect(videoRef.current);
              const hit = codes.find((c) => c.rawValue && c.rawValue.includes("#pair="));
              if (hit?.rawValue) {
                stopCameraScan();
                await onDetected(hit.rawValue);
                return;
              }
            }
          } catch {
            // keep scanning
          }
          if (alive) window.setTimeout(() => void tick(), 260);
        };
        void tick();
      }, 60);
    } catch {
      onError(
        L(
          "无法打开相机权限，请直接用手机系统相机扫描电脑端二维码。",
          "Could not access camera. Scan the desktop QR code with your phone's camera app instead.",
        ),
      );
      setScanning(false);
    }
  };

  return { scanning, videoRef, startCameraScan, stopCameraScan };
}

function MobilePairedHostsList({
  hosts,
  activeHostId,
  confirmRemoveHostId,
  L,
  onSelectHost,
  onRequestRemove,
  onCancelRemove,
  onConfirmRemove,
}: {
  hosts: RelayHostState[];
  activeHostId: string | undefined;
  confirmRemoveHostId: string;
  L: (zh: string, en: string) => string;
  onSelectHost: (deviceId: string) => void;
  onRequestRemove: (deviceId: string) => void;
  onCancelRemove: () => void;
  onConfirmRemove: (deviceId: string) => void;
}) {
  if (hosts.length === 0) return null;
  return (
    <>
      <div className="m-bs-sec">
        <span>{L("已配对电脑", "Paired computers")}</span>
        <span>{L(`${hosts.length} 台`, `${hosts.length}`)}</span>
      </div>
      <div className="m-bs-group">
        {hosts.map((h, idx) => (
          <div key={h.deviceId}>
            {idx > 0 && <div className="m-bs-div" />}
            <div className={`m-dev-row${h.deviceId === activeHostId ? " is-selected" : ""}`}>
              <button
                type="button"
                className="m-dev-row-main"
                onClick={() => onSelectHost(h.deviceId)}
              >
                <span className="m-dev-row-ico">{pickHostIcon(h.deviceName)}</span>
                <span className="m-bs-row-main">
                  <span className="m-dev-row-title">
                    <span className={`m-dot ${h.online ? "is-on" : "is-idle"}`} />
                    <span>{h.deviceName}</span>
                  </span>
                  <span className="m-dev-fp">
                    {h.fingerprint}
                    {h.online && h.via
                      ? ` · ${h.via === "lan" ? L("局域网直连", "LAN") : L("中继", "Relay")}`
                      : ""}
                  </span>
                </span>
                {h.deviceId === activeHostId && <Check size={14} className="m-check-ico" />}
              </button>
              {confirmRemoveHostId === h.deviceId ? (
                <div className="m-dev-rm-confirm">
                  <button
                    type="button"
                    className="btn btn-sm m-btn-danger"
                    onClick={() => onConfirmRemove(h.deviceId)}
                  >
                    {L("确认移除", "Remove")}
                  </button>
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label={L("取消移除", "Cancel removal")}
                    onClick={onCancelRemove}
                  >
                    <X size={13} />
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  className="icon-btn m-dev-rm-btn"
                  title={L("移除此电脑", "Remove computer")}
                  aria-label={L(`移除 ${h.deviceName}`, `Remove ${h.deviceName}`)}
                  onClick={() => onRequestRemove(h.deviceId)}
                >
                  <Trash2 size={14} />
                </button>
              )}
            </div>
          </div>
        ))}
      </div>
    </>
  );
}

function formatApkSize(bytes?: number): string {
  if (!bytes || bytes <= 0) return "";
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function computeDownloadPct(state: AndroidUpdateState | null): number | null {
  if (!state || state.status !== "downloading") return null;
  if (!state.totalBytes || state.totalBytes <= 0 || !state.downloadedBytes) return null;
  return Math.min(100, Math.round((state.downloadedBytes * 100) / state.totalBytes));
}

function formatUpdateSubtitle(
  appVersion: string,
  state: AndroidUpdateState | null,
  pct: number | null,
  L: (zh: string, en: string) => string,
): { text: string; isError?: boolean } {
  if (!state) return { text: `v${appVersion}` };
  const cur = `v${state.currentVersion || appVersion}`;
  const latest = state.latestVersion ? `v${state.latestVersion}` : "";
  const size = formatApkSize(state.totalBytes);
  switch (state.status) {
    case "checking":
      return { text: L(`${cur} · 正在检查更新…`, `${cur} · Checking for updates…`) };
    case "up_to_date":
      return { text: L(`${cur} · 已是最新版本`, `${cur} · Up to date`) };
    case "available":
      return {
        text: L(
          `${cur} → 发现新版 ${latest}${size ? ` (${size})` : ""}`,
          `${cur} → ${latest} available${size ? ` (${size})` : ""}`,
        ),
      };
    case "downloading": {
      const dl = formatApkSize(state.downloadedBytes);
      return {
        text: L(
          `正在下载 ${latest}${pct !== null ? ` · ${pct}%` : ""}${dl && size ? ` (${dl}/${size})` : ""}`,
          `Downloading ${latest}${pct !== null ? ` · ${pct}%` : ""}${dl && size ? ` (${dl}/${size})` : ""}`,
        ),
      };
    }
    case "ready":
      return { text: L(`${latest} 已校验就绪，覆盖安装保留配对与密钥`, `${latest} verified · keeps paired hosts & keys`) };
    case "awaiting_permission":
      return {
        text: L(
          "请在系统设置中允许安装未知应用，返回后自动继续",
          "Allow unknown app installs in Settings, then return to continue",
        ),
      };
    case "error":
      return { text: state.error || L("更新失败，请稍后重试", "Update failed"), isError: true };
    default:
      return { text: cur };
  }
}

function MobileAndroidUpdateRows({
  appVersion,
  L,
}: {
  appVersion: string;
  L: (zh: string, en: string) => string;
}) {
  const canSelfUpdate = supportsAndroidSelfUpdate();
  const updateState = useAndroidUpdateState();

  if (!canSelfUpdate) {
    return (
      <div className="m-dev-row">
        <span className="m-dev-label">{L("安卓客户端版本", "Android app")}</span>
        <span className="m-dev-fp">v{appVersion}</span>
      </div>
    );
  }

  const status = updateState?.status ?? "idle";
  const channel = updateState?.channel ?? "stable";
  const busy = status === "checking" || status === "downloading";
  const canInstall =
    Boolean(updateState?.latestVersion) &&
    (status === "available" || status === "ready" || status === "awaiting_permission" || status === "error");
  const pct = computeDownloadPct(updateState);
  const subtitle = formatUpdateSubtitle(appVersion, updateState, pct, L);
  const highlights = updateState?.highlights ?? [];

  const actionLabel =
    status === "checking"
      ? L("检查中…", "Checking…")
      : status === "downloading"
        ? pct !== null
          ? `${pct}%`
          : L("下载中…", "Downloading…")
        : status === "ready"
          ? L("立即安装", "Install")
          : status === "awaiting_permission"
            ? L("继续安装", "Continue")
            : status === "available"
              ? L("更新", "Update")
              : status === "error"
                ? L("重试", "Retry")
                : L("检查更新", "Check");

  return (
    <>
      <div className="m-dev-row">
        <span className="m-bs-row-main">
          <span className="m-dev-label">{L("安卓客户端版本", "Android app")}</span>
          <span className={`m-dev-fp${subtitle.isError ? " is-err" : ""}`}>{subtitle.text}</span>
        </span>
        <span className="m-dev-rm-confirm">
          {canInstall && !busy && (
            <button
              type="button"
              className="icon-btn"
              aria-label={L("重新检查更新", "Re-check for updates")}
              title={L("重新检查更新", "Re-check for updates")}
              onClick={() => checkAndroidUpdate(true)}
            >
              <RefreshCw size={13} />
            </button>
          )}
          <button
            type="button"
            className={`btn btn-sm ${canInstall && status !== "error" ? "primary" : "subtle"}`}
            disabled={busy}
            onClick={() => (canInstall ? startAndroidUpdateInstall() : checkAndroidUpdate(true))}
          >
            {actionLabel}
          </button>
        </span>
      </div>
      {pct !== null && (
        <div className="m-dev-update-progress" aria-hidden="true">
          <div className="m-dev-update-progress-bar" style={{ width: `${pct}%` }} />
        </div>
      )}
      {highlights.length > 0 && status !== "idle" && status !== "up_to_date" && (
        <ul className="m-dev-update-notes">
          {highlights.map((line, i) => (
            <li key={i}>{line}</li>
          ))}
        </ul>
      )}
      <div className="m-bs-div" />
      <div className="m-dev-row">
        <span className="m-dev-label">{L("更新通道", "Update channel")}</span>
        <span className="seg">
          <button
            type="button"
            className={`seg-btn${channel === "stable" ? " is-active" : ""}`}
            disabled={busy}
            onClick={() => setAndroidUpdateChannel("stable")}
          >
            {L("正式版", "Stable")}
          </button>
          <button
            type="button"
            className={`seg-btn${channel === "beta" ? " is-active" : ""}`}
            disabled={busy}
            onClick={() => setAndroidUpdateChannel("beta")}
          >
            {L("测试版", "Beta")}
          </button>
        </span>
      </div>
    </>
  );
}

function MobileAndroidBackgroundSection({
  L,
}: {
  L: (zh: string, en: string) => string;
}) {
  const [info, setInfo] = useState(() => getAndroidHostInfo());

  useEffect(() => {
    if (!isAndroidApp()) return;
    setInfo(getAndroidHostInfo());
    return subscribeAndroidEvents((ev) => {
      if (ev.type === "state_changed") {
        setInfo((prev) =>
          prev
            ? {
                ...prev,
                keepAliveEnabled: ev.keepAliveEnabled,
                notificationsGranted: ev.notificationsGranted,
              }
            : getAndroidHostInfo(),
        );
      }
    });
  }, []);

  if (!info) return null;

  return (
    <>
      <div className="m-bs-sec">
        <span>{L("安卓后台守护与通知", "Android Background & Alerts")}</span>
      </div>
      <div className="m-bs-group">
        <div className="m-dev-row">
          <span className="m-bs-row-main">
            <span className="m-dev-label">{L("后台常驻收通知", "Keep alive for alerts")}</span>
            <span className="m-dev-fp">
              {L(
                "锁屏时保持加密长连，及时弹出猫猫呼唤与拍板提醒",
                "Maintain encrypted connection when locked for pings & approvals",
              )}
            </span>
          </span>
          <span className="seg">
            <button
              type="button"
              className={`seg-btn${info.keepAliveEnabled ? " is-active" : ""}`}
              onClick={() => {
                setAndroidKeepAlive(true);
                setInfo((prev) => (prev ? { ...prev, keepAliveEnabled: true } : prev));
              }}
            >
              {L("开", "On")}
            </button>
            <button
              type="button"
              className={`seg-btn${!info.keepAliveEnabled ? " is-active" : ""}`}
              onClick={() => {
                setAndroidKeepAlive(false);
                setInfo((prev) => (prev ? { ...prev, keepAliveEnabled: false } : prev));
              }}
            >
              {L("关", "Off")}
            </button>
          </span>
        </div>
        {!info.notificationsGranted && (
          <>
            <div className="m-bs-div" />
            <div className="m-dev-row">
              <span className="m-dev-label">{L("系统通知权限", "Notification permission")}</span>
              <button
                type="button"
                className="btn btn-sm subtle"
                onClick={() => requestAndroidNotificationPermission()}
              >
                {L("去开启", "Allow")}
              </button>
            </div>
          </>
        )}
        <div className="m-bs-div" />
        <div className="m-dev-row">
          <span className="m-dev-label">{L("省电策略白名单", "Battery optimization")}</span>
          <button
            type="button"
            className="btn btn-sm subtle"
            onClick={() => openAndroidBatterySettings()}
          >
            {L("系统设置", "Settings")}
          </button>
        </div>
        <div className="m-bs-div" />
        <MobileAndroidUpdateRows appVersion={info.appVersion} L={L} />
      </div>
    </>
  );
}

function MobileAppearanceSection({
  themeChoice,
  onChangeTheme,
  L,
}: {
  themeChoice: ThemeChoice;
  onChangeTheme: (next: ThemeChoice) => void;
  L: (zh: string, en: string) => string;
}) {
  return (
    <>
      <div className="m-bs-sec">
        <span>{L("外观与安全", "Appearance & Security")}</span>
      </div>
      <div className="m-bs-group">
        <div className="m-dev-row">
          <span className="m-dev-label">{L("外观主题", "Theme")}</span>
          <span className="seg">
            <button
              type="button"
              className={`seg-btn${themeChoice === "system" ? " is-active" : ""}`}
              onClick={() => onChangeTheme("system")}
            >
              {L("自动", "Auto")}
            </button>
            <button
              type="button"
              className={`seg-btn${themeChoice === "light" ? " is-active" : ""}`}
              onClick={() => onChangeTheme("light")}
            >
              {L("浅色", "Light")}
            </button>
            <button
              type="button"
              className={`seg-btn${themeChoice === "dark" ? " is-active" : ""}`}
              onClick={() => onChangeTheme("dark")}
            >
              {L("深色", "Dark")}
            </button>
          </span>
        </div>
        <div className="m-bs-div" />
        <div className="m-dev-row">
          <span className="m-dev-label">{L("端到端加密", "End-to-end encryption")}</span>
          <span className="m-dev-fp">ECDH P-256 · AES-GCM</span>
        </div>
      </div>
    </>
  );
}

function MobilePairScannerSection({
  pairError,
  pairBusy,
  scanning,
  videoRef,
  pairInput,
  L,
  onToggleScan,
  onAlbum,
  onPairInputChange,
  onPairSubmit,
}: {
  pairError: string;
  pairBusy: boolean;
  scanning: boolean;
  videoRef: React.RefObject<HTMLVideoElement | null>;
  pairInput: string;
  L: (zh: string, en: string) => string;
  onToggleScan: () => void;
  onAlbum?: () => void;
  onPairInputChange: (val: string) => void;
  onPairSubmit: () => void;
}) {
  return (
    <>
      {pairError && <div className="msg-error">{pairError}</div>}

      <button
        type="button"
        className="btn primary m-scan-btn"
        disabled={pairBusy}
        onClick={onToggleScan}
      >
        <QrCode size={15} />
        <span>
          {scanning
            ? L("停止扫码", "Stop scanning")
            : L("扫描电脑端配对二维码", "Scan desktop pairing QR code")}
        </span>
      </button>

      {onAlbum && (
        <button type="button" className="btn subtle m-scan-btn" disabled={pairBusy} onClick={onAlbum}>
          {L("从相册识别二维码", "Read QR code from photos")}
        </button>
      )}
      {scanning && (
        <div className="m-scan-preview">
          <video ref={videoRef} playsInline muted />
        </div>
      )}

      <div className="m-paste-pair">
        <input
          type="text"
          placeholder={L(
            "或粘贴电脑端复制的配对链接（含 #pair=）…",
            "Or paste pairing link (with #pair=)…",
          )}
          value={pairInput}
          onChange={(e) => onPairInputChange(e.target.value)}
        />
        <button
          type="button"
          className="btn subtle"
          disabled={!pairInput.trim() || pairBusy}
          onClick={onPairSubmit}
        >
          {pairBusy ? L("配对中…", "Pairing…") : L("绑定", "Pair")}
        </button>
      </div>
    </>
  );
}

function useMobileDevicePairing({
  open,
  initialPairError,
  L,
  onClose,
  showToast,
}: Pick<MobileDevicesSheetProps, "open" | "initialPairError" | "L" | "onClose" | "showToast">) {
  const [pairInput, setPairInput] = useState("");
  const [pairBusy, setPairBusy] = useState(false);
  const [pairError, setPairError] = useState(initialPairError ?? "");
  const [confirmRemoveHostId, setConfirmRemoveHostId] = useState("");
  const stopScanRef = useRef<() => void>(() => {});

  const handleClose = useCallback(() => {
    stopScanRef.current();
    setConfirmRemoveHostId("");
    setPairError("");
    onClose();
  }, [onClose]);

  const handlePairSubmit = useCallback(
    async (raw: string) => {
      const text = raw.trim();
      if (!text) return;
      setPairBusy(true);
      setPairError("");
      try {
        const host = await relayClient.pairFromPayload(text);
        setPairInput("");
        handleClose();
        showToast(L(`已加密配对：${host.deviceName}`, `Paired (E2EE): ${host.deviceName}`));
      } catch (e) {
        setPairError(e instanceof Error ? e.message : String(e));
      } finally {
        setPairBusy(false);
      }
    },
    [handleClose, showToast, L],
  );

  const scanner = useQrCameraScanner(L, handlePairSubmit, setPairError);
  stopScanRef.current = scanner.stopCameraScan;

  useEffect(() => {
    if (!open) {
      scanner.stopCameraScan();
      setConfirmRemoveHostId("");
    }
  }, [open, scanner.stopCameraScan]);

  return {
    pairInput, setPairInput, pairBusy, pairError, confirmRemoveHostId, setConfirmRemoveHostId,
    handleClose, handlePairSubmit, ...scanner,
  };
}

export function MobileDevicesSheet({
  open,
  initialPairError,
  hosts,
  activeHost,
  themeChoice,
  onChangeTheme,
  L,
  onClose,
  showToast,
}: MobileDevicesSheetProps) {
  const harmony = useHarmonyStatus();
  const pairing = useMobileDevicePairing({ open, initialPairError, L, onClose, showToast });

  return (
    <MobileBottomSheet
      open={open}
      onClose={pairing.handleClose}
      dismissible={hosts.length > 0}
      ariaLabel={L("设备与设置", "Devices & Settings")}
      header={
        <>
          <h3>{L("设备与设置", "Devices & Settings")}</h3>
          {hosts.length > 0 && (
            <button
              type="button"
              className="icon-btn"
              onClick={pairing.handleClose}
              aria-label={L("关闭", "Close")}
            >
              <X size={16} />
            </button>
          )}
        </>
      }
    >
      <MobilePairScannerSection
        pairError={pairing.pairError}
        pairBusy={pairing.pairBusy}
        scanning={pairing.scanning}
        videoRef={pairing.videoRef}
        pairInput={pairing.pairInput}
        L={L}
        onAlbum={harmony === "absent" ? undefined : () => void pairing.startCameraScan(true)}
        onToggleScan={() =>
          pairing.scanning ? pairing.stopCameraScan() : void pairing.startCameraScan()
        }
        onPairInputChange={pairing.setPairInput}
        onPairSubmit={() => void pairing.handlePairSubmit(pairing.pairInput)}
      />

      <MobilePairedHostsList
        hosts={hosts}
        activeHostId={activeHost?.deviceId}
        confirmRemoveHostId={pairing.confirmRemoveHostId}
        L={L}
        onSelectHost={(deviceId) => {
          relayClient.setActiveHost(deviceId);
          pairing.handleClose();
        }}
        onRequestRemove={pairing.setConfirmRemoveHostId}
        onCancelRemove={() => pairing.setConfirmRemoveHostId("")}
        onConfirmRemove={(deviceId) => {
          pairing.setConfirmRemoveHostId("");
          void relayClient.removeHost(deviceId);
        }}
      />

      <MobileAppearanceSection
        themeChoice={themeChoice}
        onChangeTheme={onChangeTheme}
        L={L}
      />

      {harmony !== "absent" && (
        <div className="m-bs-group">
          <div className="m-dev-row">
            <span className="m-dev-label">{L("后台通知", "Background alerts")}</span>
            {harmony === "enabled" ? L("已开启", "Enabled") : (
              <button type="button" className="btn btn-sm subtle" onClick={enableHarmonyNotifications}>
                {L("开启通知", "Enable alerts")}
              </button>
            )}
          </div>
          <div className="m-bs-sec">{L("后台连接时提醒新消息和待办。解锁后可显示摘要，锁屏隐藏正文。暂停或退出后无法提醒。",
            "Alerts require a live background connection. Previews are hidden on the lock screen.")}</div>
        </div>
      )}
      <MobileAndroidBackgroundSection L={L} />
    </MobileBottomSheet>
  );
}
