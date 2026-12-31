import { installHarmonyLinks } from "../../lib/desktopDownload";
import { harmonyAlert, registerHarmonyBack, useHarmonyStatus } from "../../lib/harmonyBridge";
import { useCallback, useEffect, useRef, useState } from "react";
import { api, type Topic } from "../../lib/api";
import {
  checkAndroidUpdate,
  clearAndroidNotification,
  drainPendingAndroidEvents,
  fetchAndroidSharedFiles,
  isAndroidApp,
  registerAndroidBackHandler,
  sendAndroidNotification,
  subscribeAndroidEvents,
  supportsAndroidSelfUpdate,
  updateAndroidKeepAliveStatus,
  type AndroidNativeEvent,
  type AndroidSharePayload,
} from "../../lib/androidBridge";
import { relayClient, type RelayHostState } from "../../lib/relayClient";
import { isHiddenSubtopic } from "../../lib/topicFilter";
import { getTopicDisplayTitle } from "../../lib/topicTitle";
import type {
  MobileSheet,
  MobileTab,
  MobileWorkbenchSection,
  MultiHostInboxEntry,
} from "./mobileTypes";

export interface PendingAndroidShare {
  id: number;
  text: string;
  files: File[];
}

export interface UseAndroidMobileShellOptions {
  activeHost: RelayHostState | undefined;
  activeHostId: string;
  activeTopic: Topic | undefined;
  topics: Topic[];
  pendingByHost: Record<string, MultiHostInboxEntry[]>;
  inTopicView: boolean;
  activeTab: MobileTab;
  workbenchSection: MobileWorkbenchSection;
  sheet: MobileSheet;
  hasLightbox: boolean;
  hasEvoModal: boolean;
  L: (zh: string, en: string) => string;
  closeLightbox: () => void;
  closeEvoModal: () => void;
  closeSheet: () => void;
  exitTopic: () => void;
  setActiveTab: (tab: MobileTab) => void;
  setWorkbenchSection: (sec: MobileWorkbenchSection) => void;
  openTopic: (tid: string, hostId?: string, focusMessageId?: string) => void;
  applyComposerFill: (text: string, files?: File[]) => void;
  showToast: (msg: string) => void;
}

function buildShareText(payload: AndroidSharePayload): string {
  const subject = (payload.subject ?? "").trim();
  const text = (payload.text ?? "").trim();
  if (subject && text && !text.includes(subject)) return `${subject}\n${text}`;
  return text || subject;
}

function useAndroidBackAndEvents(
  optsRef: React.MutableRefObject<UseAndroidMobileShellOptions>,
  setPendingShare: React.Dispatch<React.SetStateAction<PendingAndroidShare | null>>,
) {
  useEffect(() => {
    const handleBack = () => {
      const o = optsRef.current;
      if (o.hasLightbox) { o.closeLightbox(); return true; }
      if (o.hasEvoModal) { o.closeEvoModal(); return true; }
      if (o.sheet !== "none") {
        if (o.sheet === "devices" && relayClient.getSnapshot().hosts.length === 0) return false;
        o.closeSheet();
        return true;
      }
      if (o.inTopicView) { o.exitTopic(); return true; }
      if (o.activeTab === "workbench" && o.workbenchSection !== "home") {
        o.setWorkbenchSection("home");
        return true;
      }
      if (o.activeTab !== "chats") { o.setActiveTab("chats"); return true; }
      return false;
    };
    if (isAndroidApp()) return registerAndroidBackHandler(handleBack);
    return registerHarmonyBack(handleBack, true);
  }, [optsRef]);

  useEffect(() => {
    if (!isAndroidApp()) return;
    const handleEvent = (ev: AndroidNativeEvent) => {
      const o = optsRef.current;
      if (ev.type === "notification_click") {
        if (ev.topicId) {
          o.openTopic(ev.topicId, ev.hostId || undefined);
          clearAndroidNotification(`topic:${ev.topicId}`);
          clearAndroidNotification(`approval:${ev.topicId}`);
        } else {
          o.setActiveTab("inbox");
        }
        return;
      }
      if (ev.type === "pair_link" && ev.url) {
        void relayClient
          .pairFromPayload(ev.url)
          .then((host) => {
            o.closeSheet();
            o.showToast(o.L(`已加密配对：${host.deviceName}`, `Paired (E2EE): ${host.deviceName}`));
          })
          .catch((err) => o.showToast(err instanceof Error ? err.message : String(err)));
        return;
      }
      if (ev.type === "network_changed") {
        if (ev.transport !== "none") relayClient.handleNetworkChange(ev.transport);
        return;
      }
      if (ev.type === "share") {
        const text = buildShareText(ev);
        void fetchAndroidSharedFiles(ev.files ?? []).then((files) => {
          if (!text && files.length === 0) return;
          const cur = optsRef.current;
          if (cur.inTopicView && cur.activeTopic) {
            cur.applyComposerFill(text, files);
            cur.showToast(cur.L("已带入分享内容", "Imported shared content"));
            return;
          }
          setPendingShare({ id: Date.now(), text, files });
          cur.setActiveTab("chats");
          cur.showToast(
            cur.L("收到分享，点任意话题即可填入", "Share received — tap any topic to insert"),
          );
        });
      }
    };

    const unsub = subscribeAndroidEvents(handleEvent);
    for (const queued of drainPendingAndroidEvents()) handleEvent(queued);
    return unsub;
  }, [optsRef, setPendingShare]);
}

function useAndroidAlertsAndKeepAlive(opts: UseAndroidMobileShellOptions) {
  useEffect(() => {
    if (!isAndroidApp() || !opts.inTopicView || !opts.activeTopic?.id) return;
    clearAndroidNotification(`topic:${opts.activeTopic.id}`);
    clearAndroidNotification(`approval:${opts.activeTopic.id}`);
  }, [opts.inTopicView, opts.activeTopic?.id]);

  useEffect(() => {
    if (!isAndroidApp()) return;
    const host = opts.activeHost;
    const totalPending = Object.values(opts.pendingByHost).reduce((n, arr) => n + arr.length, 0);
    if (!host) {
      updateAndroidKeepAliveStatus(
        opts.L("猫咖", "Clowder"),
        opts.L("等待配对电脑", "Waiting to pair a computer"),
      );
      return;
    }
    const route = !host.online
      ? opts.L("离线", "Offline")
      : host.via === "lan"
        ? opts.L("局域网直连", "LAN direct")
        : opts.L("中继加密", "Relay E2EE");
    const pendingPart = totalPending > 0 ? opts.L(` · ${totalPending} 条待办`, ` · ${totalPending} pending`) : "";
    updateAndroidKeepAliveStatus(
      opts.L("猫咖 · 后台守护中", "Clowder · Connected"),
      `${host.deviceName} · ${route}${pendingPart}`,
    );
  }, [opts.activeHost, opts.pendingByHost, opts.L]);

  const prevTopicSigRef = useRef<Map<string, string>>(new Map());
  const topicBaselineReadyRef = useRef(false);
  const notifiedHostRef = useRef("");

  useEffect(() => {
    if (!isAndroidApp()) return;
    const snapshotSigs = () =>
      new Map(opts.topics.map((t) => [t.id, `${t.status}|${t.needsReplyNote ?? ""}|${t.statusNote ?? ""}`]));

    if (notifiedHostRef.current !== opts.activeHostId) {
      notifiedHostRef.current = opts.activeHostId;
      prevTopicSigRef.current = snapshotSigs();
      topicBaselineReadyRef.current = opts.topics.length > 0;
      return;
    }
    if (!topicBaselineReadyRef.current) {
      if (opts.topics.length > 0) {
        prevTopicSigRef.current = snapshotSigs();
        topicBaselineReadyRef.current = true;
      }
      return;
    }

    const hidden = typeof document !== "undefined" && document.visibilityState === "hidden";
    const nextMap = new Map<string, string>();
    for (const t of opts.topics) {
      const sig = `${t.status}|${t.needsReplyNote ?? ""}|${t.statusNote ?? ""}`;
      nextMap.set(t.id, sig);
      if (prevTopicSigRef.current.get(t.id) === sig) continue;
      if (t.archived || t.muted || isHiddenSubtopic(t)) continue;
      if (!hidden && opts.inTopicView && opts.activeTopic?.id === t.id) continue;
      const topicTitle = getTopicDisplayTitle(t.title);
      if (t.status === "needs_reply") {
        sendAndroidNotification({
          tag: `topic:${t.id}`,
          title: opts.L(`等你回复 · ${topicTitle}`, `Needs reply · ${topicTitle}`),
          body: (t.needsReplyNote || t.statusNote || opts.L("猫猫在话题里等你确认", "Waiting for your reply")).trim(),
          hostId: opts.activeHostId,
          topicId: t.id,
          kind: "ping",
        });
      } else if (t.status === "error") {
        sendAndroidNotification({
          tag: `topic:${t.id}`,
          title: opts.L(`话题出错 · ${topicTitle}`, `Error · ${topicTitle}`),
          body: (t.statusNote || opts.L("运行遇到异常，请查看", "Run encountered an error")).trim(),
          hostId: opts.activeHostId,
          topicId: t.id,
          kind: "error",
        });
      }
    }
    prevTopicSigRef.current = nextMap;
  }, [opts.activeHostId, opts.topics, opts.inTopicView, opts.activeTopic?.id, opts.L]);

  const harmony = useHarmonyStatus();
  const seenApprovalIdsRef = useRef<Set<string>>(new Set());
  const approvalBaselineReadyRef = useRef(false);

  useEffect(() => {
    if (!isAndroidApp() && harmony !== "enabled") return;
    const allEntries = Object.values(opts.pendingByHost).flat();
    if (!approvalBaselineReadyRef.current) {
      for (const e of allEntries) if (e.approval?.id) seenApprovalIdsRef.current.add(e.approval.id);
      if (allEntries.length > 0 || opts.activeHost?.sessionReady) approvalBaselineReadyRef.current = true;
      return;
    }
    const hidden = typeof document !== "undefined" && document.visibilityState === "hidden";
    const activeTopicById = new Map(opts.topics.map((t) => [t.id, t]));
    for (const e of allEntries) {
      const apr = e.approval;
      if (!apr?.id || seenApprovalIdsRef.current.has(apr.id)) continue;
      seenApprovalIdsRef.current.add(apr.id);
      const activeTopic = e.hostId === opts.activeHostId ? activeTopicById.get(e.topicId) : undefined;
      const topicMuted = activeTopic
        ? Boolean(activeTopic.muted)
        : Boolean(e.topicMuted || e.topic?.muted || apr.topicMuted);
      if (topicMuted) continue;
      if (harmony === "enabled") {
        const topic = activeTopic ?? e.topic;
        if (!topic?.archived && !(topic && isHiddenSubtopic(topic))) harmonyAlert();
        continue;
      }
      if (!hidden && opts.inTopicView && opts.activeHostId === e.hostId && opts.activeTopic?.id === e.topicId) {
        continue;
      }
      sendAndroidNotification({
        tag: `approval:${e.topicId}`,
        title: opts.L(`待拍板 · ${e.topicTitle}`, `Approval · ${e.topicTitle}`),
        body: (apr.title || apr.summary || opts.L("有新的审批/拍板等待你确认", "New decision awaiting confirmation")).trim(),
        hostId: e.hostId,
        topicId: e.topicId,
        kind: "approval",
      });
    }
  }, [harmony, opts.pendingByHost, opts.topics, opts.activeHost?.sessionReady, opts.activeHostId, opts.inTopicView, opts.activeTopic?.id, opts.L]);
}

export function useAndroidMobileShell(opts: UseAndroidMobileShellOptions) {
  const [pendingShare, setPendingShare] = useState<PendingAndroidShare | null>(null);
  const optsRef = useRef(opts);
  optsRef.current = opts;
  const pendingShareRef = useRef<PendingAndroidShare | null>(null);
  pendingShareRef.current = pendingShare;

  useAndroidBackAndEvents(optsRef, setPendingShare);
  useAndroidAlertsAndKeepAlive(opts);
  const harmony = useHarmonyStatus();
  useEffect(() => {
    if (harmony === "absent") return;
    return installHarmonyLinks(text => optsRef.current.showToast(text));
  }, [harmony]);
  const previous = useRef<{ host: string; topics: Topic[] } | null>(null);
  useEffect(() => {
    if (harmony !== "enabled" || !opts.activeHost?.sessionReady) {
      previous.current = null;
      return;
    }
    const host = opts.activeHostId;
    const last = previous.current;
    previous.current = { host, topics: opts.topics };
    if (!last || last.host !== host || !last.topics.length) return;
    const before = new Map(last.topics.map(t => [t.id, t]));
    for (const t of opts.topics) {
      if (t.muted || t.archived || isHiddenSubtopic(t)) continue;
      const old = before.get(t.id);
      if (t.unreadCount > (old?.unreadCount ?? 0) ||
          (old && old.status !== t.status && (t.status === "needs_reply" || t.status === "error"))) {
        const note = t.status === "needs_reply" ? t.needsReplyNote : t.lastMessagePreview;
        if (note || !document.hidden || t.unreadCount === 0) {
          harmonyAlert(note);
        } else {
          // The regular workspace topic list omits message bodies.
          void api.listMessages(t.id, { compact: true, limit: 1, timeoutMs: 3000 })
            .then(({ messages }) => {
              if (relayClient.getActiveHostId() === host) harmonyAlert(messages.at(-1)?.content);
            })
            .catch(() => { if (relayClient.getActiveHostId() === host) harmonyAlert(); });
        }
        return;
      }
    }
  }, [harmony, opts.activeHost?.sessionReady, opts.activeHostId, opts.topics]);

  useEffect(() => {
    if (!supportsAndroidSelfUpdate()) return;
    const timer = window.setTimeout(() => checkAndroidUpdate(false), 2500);
    return () => window.clearTimeout(timer);
  }, []);

  useEffect(() => {
    const share = pendingShareRef.current;
    if (!opts.inTopicView || !opts.activeTopic?.id || !share) return;
    setPendingShare(null);
    optsRef.current.applyComposerFill(share.text, share.files);
    optsRef.current.showToast(optsRef.current.L("已带入分享内容", "Imported shared content"));
  }, [opts.inTopicView, opts.activeTopic?.id]);

  const clearPendingShare = useCallback(() => setPendingShare(null), []);
  return { pendingShare, clearPendingShare };
}
