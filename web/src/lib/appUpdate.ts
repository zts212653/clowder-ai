import { api, subscribeGlobalEvents, type Locale, type UpdateChannel, type UpdateProgressEvent, type UpdateStatus } from "./api.ts";
import type { UpdateModalMode } from "./changelogView.ts";
import { openWebLink } from "./openRouter.ts";
import {
  applyDesktopUpdate,
  checkDesktopUpdate,
  fetchDesktopUpdateStatus,
  getDesktopBridgeInfo,
  isDesktopApp,
  openDesktopReleasePage,
  restartDesktopUpdate,
  subscribeDesktopUpdateEvents,
} from "./desktopBridge.ts";
import { tr } from "./i18n.ts";
import { relayClient } from "./relayClient.ts";

export interface AppUpdateViewState {
  autoCheck: boolean | null;
  channel: UpdateChannel | null;
  status: UpdateStatus;
  dismissed: boolean;
  modalOpen: boolean;
  modalMode: UpdateModalMode;
  reloadNeeded: boolean;
  reloadVersion: string;
  checking: boolean;
  checkError: string;
  actionError: string;
}

const DEFAULT_STATUS: UpdateStatus = {
  managed: false,
  runtimeKind: "server",
  currentVersion: "",
  state: "idle",
  available: false,
  canSelfUpdate: false,
};

const BG_CHECK_DELAY_MS = 12_000;
const BG_CHECK_INTERVAL_MS = 6 * 60 * 60_000;
const MIN_FOCUS_CHECK_MS = 10 * 60_000;
const MODAL_REFRESH_STALE_MS = 30_000;
const RELOAD_POLL_MS = 900;
const RELOAD_TIMEOUT_MS = 45_000;
const DISMISS_STORAGE_KEY = "clowder-update-dismissed-v1";

function isReleaseSemver(raw: string): boolean {
  const s = raw.trim().replace(/^[vV]/, "").split("+")[0].split("-")[0];
  return /^\d+\.\d+(\.\d+)?$/.test(s);
}

export { BETA_EXPIRY_DAYS, getBetaExpiryInfo, isPrereleaseVersion, type BetaExpiryInfo } from "./updateTypes.ts";

function loadDismissedVersion(): string {
  try {
    return window.sessionStorage.getItem(DISMISS_STORAGE_KEY) || "";
  } catch {
    return "";
  }
}

function saveDismissedVersion(ver: string): void {
  try {
    if (ver) window.sessionStorage.setItem(DISMISS_STORAGE_KEY, ver);
    else window.sessionStorage.removeItem(DISMISS_STORAGE_KEY);
  } catch {
    // ignore storage errors
  }
}

let state: AppUpdateViewState = {
  autoCheck: null,
  channel: null,
  status: DEFAULT_STATUS,
  dismissed: false,
  modalOpen: false,
  modalMode: "update",
  reloadNeeded: false,
  reloadVersion: "",
  checking: false,
  checkError: "",
  actionError: "",
};

const listeners = new Set<() => void>();
let monitorRefs = 0;
let stopMonitorFn: (() => void) | null = null;
let initialServerVersion = "";
let lastCheckedAtMs = 0;
let reloadPollingTimer: number | undefined;
let reloadWatchGen = 0;
let statusFetchSeq = 0;
let monitorHostId = "";

function emit(): void {
  for (const fn of [...listeners]) fn();
}

function setState(patch: Partial<AppUpdateViewState>): void {
  state = { ...state, ...patch };
  emit();
}

function isBusyState(s: UpdateStatus["state"]): boolean {
  return s === "downloading" || s === "installing" || s === "restarting";
}

function clearReloadWatch(): void {
  reloadWatchGen += 1;
  if (reloadPollingTimer !== undefined) {
    if (typeof window !== "undefined") window.clearTimeout(reloadPollingTimer);
    reloadPollingTimer = undefined;
  }
}

function applyIncomingStatus(next: UpdateStatus): void {
  statusFetchSeq += 1;
  const prevState = state.status.state;
  const latest = (next.latestVersion || "").trim();
  const dismissedVer = loadDismissedVersion();
  const isNewError = next.state === "error" && (prevState !== "error" || next.error !== state.status.error);
  const isNewAuthRequired =
    next.state === "auth_required" &&
    next.available &&
    (prevState !== "auth_required" || next.authHint !== state.status.authHint);
  const forceVisible = isBusyState(next.state) || next.state === "waiting_idle" || isNewError || isNewAuthRequired;
  const keepDismissed =
    (next.state === "error" && !isNewError && state.dismissed) ||
    (next.state === "auth_required" && !isNewAuthRequired && state.dismissed);
  const dismissed = Boolean(
    keepDismissed ||
      (!forceVisible && next.available && latest && dismissedVer && dismissedVer === latest),
  );

  if (next.state !== "restarting") {
    clearReloadWatch();
  } else if (!isDesktopApp() && prevState !== "restarting") {
    startReloadWatch(latest);
  }

  const previousCheck = Date.parse(state.status.checkedAt || "") || 0;
  const incomingCheck = Date.parse(next.checkedAt || "") || 0;
  lastCheckedAtMs = Math.max(lastCheckedAtMs, incomingCheck);
  const freshResult =
    !next.error &&
    (next.state === "available" || next.state === "up_to_date") &&
    (incomingCheck > previousCheck ||
      (incomingCheck === previousCheck && next.latestVersion !== state.status.latestVersion));
  const nextChannel =
    state.channel === null && (next.channel === "stable" || next.channel === "beta")
      ? next.channel
      : state.channel;
  setState({
    channel: nextChannel,
    status: next,
    dismissed,
    checkError: freshResult ? "" : state.checkError,
    checking: next.state === "checking",
    actionError: next.state === "error" && next.error ? next.error : "",
  });
}

function applyIncomingProgress(ev: UpdateProgressEvent): void {
  if (!ev || !ev.progress) return;
  const curState = state.status.state;
  // Do not let a late progress event overwrite a terminal or restarting state.
  if (curState === "restarting" || curState === "waiting_idle" || curState === "error") {
    return;
  }
  statusFetchSeq += 1;
  const nextState: UpdateStatus["state"] =
    ev.progress.phase === "installing" ? "installing" : "downloading";
  setState({
    dismissed: false,
    checking: false,
    actionError: "",
    status: {
      ...state.status,
      state: nextState,
      progress: ev.progress,
    },
  });
}

export function getAppUpdateState(): AppUpdateViewState {
  return state;
}

export function subscribeAppUpdateState(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function formatUpdateWaitingIdleBanner(
  latestTag: string,
  workingTopics?: string[],
  supportsHotHandover = true,
  locale?: Locale,
): string {
  const topics = (workingTopics || []).filter((t) => t.trim().length > 0);
  if (topics.length > 0) {
    if (!supportsHotHandover) {
      return tr(
        `新版本 ${latestTag} 已安装完成，当前有 ${topics.length} 个话题正在运行（${topics.join("、")}）。可等待空闲后再更新，或点击下方「立即重启」（将安全保存进度并在新版本启动后自动续接）。`,
        `${latestTag} is installed, and ${topics.length} topic(s) are currently running (${topics.join(", ")}). You can wait until idle or click Restart now below (progress will be safely saved and resumed automatically after restart).`,
        locale,
      );
    }
    return tr(
      `新版本 ${latestTag} 已安装完成，当前有 ${topics.length} 个话题正在运行（${topics.join("、")}）。可等待空闲后再切换，或点击下方「立即重启」（将安全保存进度并在新版本启动后自动续接）。`,
      `${latestTag} is installed, and ${topics.length} topic(s) are currently running (${topics.join(", ")}). You can wait until idle or click Restart now below (progress will be safely saved and resumed automatically after restart).`,
      locale,
    );
  }
  return tr(
    `新版本 ${latestTag} 已安装完成，点击下方「立即重启」或刷新页面即可切换到新版本。`,
    `${latestTag} is installed. Click Restart now or reload to switch to the new version.`,
    locale,
  );
}

export function formatUpdateRestartingBanner(
  isDesktop: boolean,
  supportsHotHandover: boolean,
  locale?: Locale,
): string {
  if (isDesktop) {
    return supportsHotHandover
      ? tr(
          "新版本已安装完成，正在通过无中断热切换重启客户端…",
          "Update installed. Restarting desktop app via seamless handover…",
          locale,
        )
      : tr(
          "新版本已安装完成，正在安全保存运行中进度并重启客户端（启动后将自动续接）…",
          "Update installed. Safely saving active progress and restarting desktop app (will auto-resume after restart)…",
          locale,
        );
  }
  return supportsHotHandover
    ? tr(
        "新版本已安装完成，正在热交接重启并自动刷新页面…",
        "Update installed. Reloading service via seamless handover…",
        locale,
      )
    : tr(
        "新版本已安装完成，正在重启服务并自动刷新页面…",
        "Update installed. Restarting service and reloading page…",
        locale,
      );
}

export function formatUpdateAvailableEmptyHint(
  supportsHotHandover: boolean,
  locale?: Locale,
): string {
  return supportsHotHandover
    ? tr(
        "点击下方按钮将自动下载并校验新版本，然后通过无中断热切换重启生效。",
        "Click below to download, verify, and switch to the new version seamlessly.",
        locale,
      )
    : tr(
        "点击下方按钮将自动下载并校验新版本，然后重启客户端生效（运行中话题将安全保存进度并在启动后自动续接）。",
        "Click below to download, verify, and restart the app to apply the update (active topics will be safely saved and resumed automatically after restart).",
        locale,
      );
}

/** Test-only reset helper. */
export function resetAppUpdateForTest(): void {
  clearReloadWatch();
  initialServerVersion = "";
  lastCheckedAtMs = 0;
  monitorHostId = "";
  state = {
    autoCheck: null,
    channel: null,
    status: DEFAULT_STATUS,
    dismissed: false,
    modalOpen: false,
    modalMode: "update",
    reloadNeeded: false,
    reloadVersion: "",
    checking: false,
    checkError: "",
    actionError: "",
  };
  emit();
}

function shouldUseDesktopBridgeUpdates(): boolean {
  if (relayClient.isRemoteMode()) return false;
  const info = getDesktopBridgeInfo();
  return Boolean(info && info.supportsUpdate !== false);
}

let preferenceRevision = 0;
let channelRevision = 0;

function applyAutoCheck(autoCheck: boolean): void {
  preferenceRevision++;
  setState({ autoCheck });
}

function applyUpdateChannel(channel: UpdateChannel): void {
  channelRevision++;
  const prevChannel = state.channel;
  const resetStale =
    prevChannel !== null &&
    prevChannel !== channel &&
    !isBusyState(state.status.state) &&
    state.status.state !== "waiting_idle";
  if (resetStale) {
    saveDismissedVersion("");
    setState({
      channel,
      checkError: "",
      dismissed: false,
      actionError: "",
      status: {
        ...state.status,
        channel,
        state: "idle",
        available: false,
        latestVersion: "",
        latestPrerelease: false,
        releaseName: "",
        releaseBody: "",
        releaseUrl: "",
        publishedAt: "",
        releases: undefined,
        canSelfUpdate: false,
        unsupportedReason: "",
        error: "",
      },
    });
    return;
  }
  setState({ channel });
}

async function loadAutoCheck(): Promise<void> {
  const revision = preferenceRevision;
  try {
    const { enabled } = await api.getAutoCheck();
    if (revision === preferenceRevision) applyAutoCheck(enabled);
  } catch {
    // Stay manual-only until the preference is known.
    if (revision === preferenceRevision) setState({ autoCheck: null });
  }
}

async function loadUpdateChannel(): Promise<void> {
  const revision = channelRevision;
  try {
    const { channel } = await api.getUpdateChannel();
    if (revision === channelRevision && (channel === "stable" || channel === "beta")) {
      applyUpdateChannel(channel);
    }
  } catch {
    if (revision === channelRevision) setState({ channel: null });
  }
}

export async function setAutoCheck(enabled: boolean): Promise<void> {
  const saved = await api.setAutoCheck(enabled);
  applyAutoCheck(saved.enabled);
}

export async function setUpdateChannel(channel: UpdateChannel): Promise<void> {
  const saved = await api.setUpdateChannel(channel);
  const next: UpdateChannel = saved.channel === "beta" ? "beta" : "stable";
  applyUpdateChannel(next);
  if (state.autoCheck) {
    void checkForAppUpdate({ silent: true });
  }
}

export async function refreshAppUpdateStatus(): Promise<void> {
  await fetchStatusOnce();
}

async function fetchStatusOnce(): Promise<void> {
  const seq = ++statusFetchSeq;
  if (shouldUseDesktopBridgeUpdates()) {
    const desk = await fetchDesktopUpdateStatus();
    if (seq !== statusFetchSeq) return;
    if (desk) {
      applyIncomingStatus(desk);
      return;
    }
  }
  try {
    const srv = await api.getUpdateStatus();
    if (seq !== statusFetchSeq) return;
    applyIncomingStatus(srv);
  } catch {
    // ignore transient offline/startup errors
  }
}

async function checkServerVersionDrift(): Promise<void> {
  try {
    const health = await api.getHealth();
    const ver = (health.version || "").trim();
    if (!ver) return;
    if (!initialServerVersion) {
      initialServerVersion = ver;
      return;
    }
    if (ver !== initialServerVersion && !isDesktopApp()) {
      setState({
        reloadNeeded: true,
        reloadVersion: ver,
        dismissed: false,
      });
    }
  } catch {
    // ignore transient errors during handover
  }
}

function startReloadWatch(targetVersion: string): void {
  if (typeof window === "undefined") return;
  clearReloadWatch();
  const gen = reloadWatchGen;
  const deadline = Date.now() + RELOAD_TIMEOUT_MS;
  let sawDowntime = false;

  const tick = async () => {
    if (gen !== reloadWatchGen) return;
    try {
      const health = await api.getHealth();
      if (gen !== reloadWatchGen) return;
      const ver = (health.version || "").trim();
      const switched =
        (targetVersion && ver && ver === targetVersion) ||
        (initialServerVersion && ver && ver !== initialServerVersion) ||
        sawDowntime;
      if (switched) {
        window.location.reload();
        return;
      }
    } catch {
      if (gen !== reloadWatchGen) return;
      sawDowntime = true;
    }
    if (gen !== reloadWatchGen) return;
    if (Date.now() < deadline) {
      reloadPollingTimer = window.setTimeout(() => void tick(), RELOAD_POLL_MS);
    } else {
      setState({
        actionError: tr(
          "更新包已安装，如页面未自动刷新，请手动刷新页面或重启客户端。",
          "Update installed. If the page does not reload automatically, please refresh or restart the app.",
        ),
      });
    }
  };

  reloadPollingTimer = window.setTimeout(() => void tick(), RELOAD_POLL_MS);
}

function checkFailure(error: string): string {
  return state.status.available
    ? tr(`检查更新失败，仍显示上次结果：${error}`, `Update check failed. Showing the previous result: ${error}`)
    : tr(`检查更新失败：${error}`, `Update check failed: ${error}`);
}

export async function checkForAppUpdate(options?: {
  silent?: boolean;
  openModalOnAvailable?: boolean;
}): Promise<UpdateStatus | null> {
  if (options?.silent && !state.autoCheck) return null;
  lastCheckedAtMs = Date.now();
  if (!options?.silent) {
    saveDismissedVersion("");
    setState({ checking: true, checkError: "", actionError: "", dismissed: false });
  }
  try {
    let next: UpdateStatus | null = null;
    if (shouldUseDesktopBridgeUpdates()) {
      next = await checkDesktopUpdate(Boolean(options?.silent));
    } else {
      next = await api.checkUpdate(options?.silent);
    }
    if (next) {
      applyIncomingStatus(next);
      if (!options?.silent && next.error) {
        setState({ checkError: checkFailure(next.error) });
      } else if (!next.error) {
        setState({ checkError: "" });
      }
      if (next.available && options?.openModalOnAvailable) {
        setState({ modalOpen: true, modalMode: "update" });
      }
      return next;
    }
    setState({ checking: false });
    return null;
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    setState({
      checking: false,
      ...(!options?.silent && { checkError: checkFailure(msg) }),
    });
    return null;
  }
}

/**
 * Silently refreshes cached update metadata when opening the update modal,
 * so consecutive releases (e.g. v2.0.27 -> v2.0.28) are picked up immediately
 * without violating the auto-check opt-out or duplicating a recent check.
 */
export async function refreshAppUpdateIfStale(
  maxAgeMs = MODAL_REFRESH_STALE_MS,
): Promise<UpdateStatus | null> {
  if (!state.autoCheck) return null;
  if (
    state.checking ||
    state.reloadNeeded ||
    isBusyState(state.status.state) ||
    state.status.state === "waiting_idle" ||
    state.status.state === "error" ||
    state.status.state === "auth_required"
  ) {
    return null;
  }
  const parsedCheckedAt = state.status.checkedAt ? Date.parse(state.status.checkedAt) : NaN;
  const checkedAtMs = Math.max(
    lastCheckedAtMs,
    Number.isFinite(parsedCheckedAt) ? parsedCheckedAt : 0,
  );
  if (checkedAtMs > 0 && Date.now() - checkedAtMs < maxAgeMs) {
    return null;
  }
  setState({ checking: true });
  return checkForAppUpdate({ silent: true });
}

export async function applyAppUpdate(): Promise<void> {
  if (state.reloadNeeded) {
    if (typeof window !== "undefined") window.location.reload();
    return;
  }

  setState({ checkError: "", actionError: "", dismissed: false });

  if (shouldUseDesktopBridgeUpdates()) {
    if (state.status.state === "waiting_idle") {
      const res = await restartDesktopUpdate();
      if (!res.ok) {
        setState({
          actionError: res.error || tr("重启失败，请手动重启客户端", "Restart failed — please restart the app manually"),
        });
        return;
      }
      if (res.status) applyIncomingStatus(res.status);
      return;
    }
    const res = await applyDesktopUpdate();
    if (!res.ok) {
      if (res.status) applyIncomingStatus(res.status);
      setState({ actionError: res.error || tr("启动更新失败", "Failed to start update") });
      return;
    }
    if (res.status) applyIncomingStatus(res.status);
    return;
  }

  if (state.status.state === "waiting_idle") {
    if (typeof window !== "undefined") window.location.reload();
    return;
  }

  try {
    const next = await api.applyUpdate();
    applyIncomingStatus(next);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    setState({ actionError: msg });
  }
}

export function openUpdateModal(keepError = false): void {
  setState(
    keepError
      ? { modalOpen: true, modalMode: "update" }
      : { modalOpen: true, modalMode: "update", actionError: "" },
  );
}

export function openChangelogModal(): void {
  setState({ modalOpen: true, modalMode: "history", actionError: "" });
}

export function closeUpdateModal(): void {
  setState({ modalOpen: false });
}

export function dismissUpdateNotice(): void {
  const latest = (state.status.latestVersion || "").trim();
  if (latest) saveDismissedVersion(latest);
  setState({ dismissed: true, modalOpen: false });
}

export async function openUpdateReleasePage(): Promise<void> {
  if (shouldUseDesktopBridgeUpdates()) {
    const ok = await openDesktopReleasePage();
    if (ok) return;
  }
  const url = state.status.releaseUrl;
  if (url && typeof window !== "undefined") {
    await openWebLink(url);
  }
}

export function startAppUpdateMonitor(): () => void {
  monitorRefs += 1;
  if (monitorRefs > 1 && stopMonitorFn) {
    return () => {
      monitorRefs = Math.max(0, monitorRefs - 1);
      if (monitorRefs === 0 && stopMonitorFn) {
        stopMonitorFn();
        stopMonitorFn = null;
      }
    };
  }

  const nextHostId = relayClient.getActiveHostId();
  if (monitorHostId !== nextHostId) {
    monitorHostId = nextHostId;
    clearReloadWatch();
    initialServerVersion = "";
    lastCheckedAtMs = 0;
    preferenceRevision += 1;
    channelRevision += 1;
    statusFetchSeq += 1;
    state = {
      autoCheck: null,
      channel: null,
      status: DEFAULT_STATUS,
      dismissed: false,
      modalOpen: false,
      modalMode: "update",
      reloadNeeded: false,
      reloadVersion: "",
      checking: false,
      checkError: "",
      actionError: "",
    };
    emit();
  }

  let unsubDesktop = () => {};
  let unsubGlobal = () => {};

  void loadAutoCheck();
  void loadUpdateChannel();
  void fetchStatusOnce();
  void checkServerVersionDrift();

  if (shouldUseDesktopBridgeUpdates()) {
    unsubDesktop = subscribeDesktopUpdateEvents({
      onUpdateState: (st) => applyIncomingStatus(st),
      onUpdateProgress: (ev) => applyIncomingProgress(ev),
      onOpenModal: () => setState({ modalOpen: true, modalMode: "update", dismissed: false }),
      onReconnect: () => {
        void fetchStatusOnce();
      },
    });
  }

  unsubGlobal = subscribeGlobalEvents({
    onAutoCheck: applyAutoCheck,
    onUpdateChannel: applyUpdateChannel,
    onUpdateState: (st) => {
      if (!shouldUseDesktopBridgeUpdates()) applyIncomingStatus(st);
    },
    onUpdateProgress: (ev) => {
      if (!shouldUseDesktopBridgeUpdates()) applyIncomingProgress(ev);
    },
    onServerHandover: () => {
      if (!isDesktopApp()) {
        startReloadWatch(state.status.latestVersion || "");
      }
    },
    onReconnect: () => {
      void loadAutoCheck();
      void loadUpdateChannel();
      void fetchStatusOnce();
      void checkServerVersionDrift();
    },
  });

  const bgTimer = window.setTimeout(() => {
    if (!shouldUseDesktopBridgeUpdates() && isReleaseSemver(state.status.currentVersion)) {
      void checkForAppUpdate({ silent: true });
    }
  }, BG_CHECK_DELAY_MS);

  const pollTimer = window.setInterval(() => {
    if (!shouldUseDesktopBridgeUpdates() && isReleaseSemver(state.status.currentVersion)) {
      void checkForAppUpdate({ silent: true });
    }
  }, BG_CHECK_INTERVAL_MS);

  const onVisible = () => {
    if (document.visibilityState !== "visible") return;
    void fetchStatusOnce();
    void checkServerVersionDrift();
    if (
      isReleaseSemver(state.status.currentVersion) &&
      Date.now() - lastCheckedAtMs >= MIN_FOCUS_CHECK_MS
    ) {
      void checkForAppUpdate({ silent: true });
    }
  };
  document.addEventListener("visibilitychange", onVisible);
  window.addEventListener("focus", onVisible);

  stopMonitorFn = () => {
    unsubDesktop();
    unsubGlobal();
    clearReloadWatch();
    window.clearTimeout(bgTimer);
    window.clearInterval(pollTimer);
    document.removeEventListener("visibilitychange", onVisible);
    window.removeEventListener("focus", onVisible);
  };

  return () => {
    monitorRefs = Math.max(0, monitorRefs - 1);
    if (monitorRefs === 0 && stopMonitorFn) {
      stopMonitorFn();
      stopMonitorFn = null;
    }
  };
}
