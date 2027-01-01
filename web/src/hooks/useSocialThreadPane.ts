import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  api,
  isFriendTopic,
  isSocialChatTopic,
  type CatGroupView,
  type FriendView,
  type Message,
  type Topic,
} from "../lib/api";
import { updateTopicDraft } from "../lib/draftStore";
import { extractFriendDeviceIdFromTopic } from "../lib/friendPrivacy";
import { tr } from "../lib/i18n";
import { clampPaneWidth, readSavedPaneWidth, writeSavedPaneWidth } from "../lib/paneWidth";
import {
  isDirectFriendGroup,
  resolveCatGroupDisplayName,
  resolveDirectFriendPeer,
} from "../lib/sidebarCatGroups";
import {
  SOCIAL_THREAD_WIDTH_SPEC,
  appendBringBackDraftText,
  collectDerivedPrivateTopics,
  getSocialThreadMaxWidth,
  resolveActiveThreadTopicId,
  resolveDirectSocialPeerDeviceId,
  resolvePinnedThreadTopic,
  shouldOverlaySocialThreadPane,
  type SocialThreadViewMode,
} from "../lib/socialThreadPane";
import { toast } from "../lib/toast";

export type { SocialThreadViewMode };

export interface PreferredSocialThreadHint {
  socialTopicId: string;
  threadTopicId: string;
  seq: number;
}

export interface UseSocialThreadPaneOptions {
  activeTopic: Topic;
  activeGroup: CatGroupView | null;
  myDeviceId: string;
  friends?: readonly FriendView[];
  allTopics: readonly Topic[];
  topicsRef: React.RefObject<Topic[]>;
  knownTopicsRef: React.RefObject<Map<string, Topic>>;
  viewportWidth: number;
  railVisible: boolean;
  socialRailWidth?: number;
  sceneOpen: boolean;
  openTopicById: (id: string) => void;
  onUpdateKnownTopic: (topic: Topic) => void;
  onRefreshTopics: () => Promise<void>;
  onCloseInspectorOrScene: () => void;
  onFocusLeftComposer: () => void;
  onOpenStateChange?: (open: boolean) => void;
  preferredThreadHint?: PreferredSocialThreadHint | null;
}

function resolveSocialChatTitle(
  activeTopic: Topic,
  activeGroup: CatGroupView | null,
  myDeviceId: string,
  friends?: readonly FriendView[],
): string {
  if (activeGroup) {
    if (isDirectFriendGroup(activeGroup, myDeviceId)) {
      const peer = resolveDirectFriendPeer(activeGroup, myDeviceId, friends);
      return peer?.label || resolveCatGroupDisplayName(activeGroup, myDeviceId, friends);
    }
    return resolveCatGroupDisplayName(activeGroup, myDeviceId, friends);
  }
  if (isFriendTopic(activeTopic)) {
    const peerId = extractFriendDeviceIdFromTopic(activeTopic);
    const friend = friends?.find((f) => f.deviceId === peerId);
    if (friend?.name) return friend.name;
  }
  return activeTopic.title || tr("当前对话", "This chat");
}

function useSocialThreadActions(params: {
  isSocial: boolean;
  socialTopicId: string;
  topicsRef: React.RefObject<Topic[]>;
  knownTopicsRef: React.RefObject<Map<string, Topic>>;
  openTopicById: (id: string) => void;
  onUpdateKnownTopic: (topic: Topic) => void;
  onRefreshTopics: () => Promise<void>;
  onCloseInspectorOrScene: () => void;
  onFocusLeftComposer: () => void;
  setOpen: React.Dispatch<React.SetStateAction<boolean>>;
  setViewMode: React.Dispatch<React.SetStateAction<SocialThreadViewMode>>;
  setSelectedByChat: React.Dispatch<React.SetStateAction<Record<string, string>>>;
  setFocusThreadComposerTick: React.Dispatch<React.SetStateAction<number>>;
}) {
  const {
    isSocial, socialTopicId, topicsRef, knownTopicsRef, openTopicById,
    onUpdateKnownTopic, onRefreshTopics, onCloseInspectorOrScene, onFocusLeftComposer,
    setOpen, setViewMode, setSelectedByChat, setFocusThreadComposerTick,
  } = params;
  const [spawning, setSpawning] = useState(false);

  const openThreadTopic = useCallback(
    (topicId: string) => {
      if (!isSocial || !topicId.trim()) return;
      onCloseInspectorOrScene();
      setSelectedByChat((prev) =>
        prev[socialTopicId] === topicId ? prev : { ...prev, [socialTopicId]: topicId },
      );
      setViewMode("detail");
      setOpen(true);
    },
    [isSocial, socialTopicId, onCloseInspectorOrScene, setSelectedByChat, setViewMode, setOpen],
  );

  const handleSocialSelectTopic = useCallback(
    (targetTopicId: string) => {
      const cleanId = targetTopicId.trim();
      if (!cleanId) return;
      const existing =
        topicsRef.current.find((t) => t.id === cleanId) ?? knownTopicsRef.current.get(cleanId);
      if (existing) {
        if (isSocialChatTopic(existing) || existing.archived) openTopicById(cleanId);
        else openThreadTopic(cleanId);
        return;
      }
      void api.getTopic(cleanId).then((res) => {
        const fetched = res.topic;
        onUpdateKnownTopic(fetched);
        if (isSocialChatTopic(fetched) || fetched.archived) openTopicById(fetched.id);
        else openThreadTopic(fetched.id);
      }).catch(() => openTopicById(cleanId));
    },
    [topicsRef, knownTopicsRef, openTopicById, openThreadTopic, onUpdateKnownTopic],
  );

  const spawnPrivateThread = useCallback(
    async (opts?: { title?: string; sourceMessageId?: string }) => {
      if (!isSocial || spawning) return;
      setSpawning(true);
      try {
        const title = opts?.title?.trim() || tr("私有工作话题", "Private side topic");
        const res = await api.spawnSubtopic(socialTopicId, {
          title,
          autoTitle: true,
          sourceMessageId: opts?.sourceMessageId,
        });
        onUpdateKnownTopic(res.topic);
        onCloseInspectorOrScene();
        setSelectedByChat((prev) => ({ ...prev, [socialTopicId]: res.topic.id }));
        setViewMode("detail");
        setOpen(true);
        setFocusThreadComposerTick((n) => n + 1);
        void onRefreshTopics();
      } catch (err) {
        toast.error(
          err instanceof Error && err.message
            ? err.message
            : tr("新建私有话题失败，请重试", "Failed to create private side topic"),
        );
      } finally {
        setSpawning(false);
      }
    },
    [
      isSocial, spawning, socialTopicId, onUpdateKnownTopic, onCloseInspectorOrScene,
      onRefreshTopics, setSelectedByChat, setViewMode, setOpen, setFocusThreadComposerTick,
    ],
  );

  const bringBackToSocialChat = useCallback(
    (msg: Message, fromTopicTitle: string) => {
      if (!isSocial || !msg.content.trim()) return;
      updateTopicDraft(socialTopicId, (prev) => ({
        ...prev,
        text: appendBringBackDraftText(prev.text, msg.content),
      }));
      toast.success(
        tr(
          `已从「${fromTopicTitle}」填入左侧草稿，核对后发送`,
          `Filled left draft from "${fromTopicTitle}" — review before sending`,
        ),
        { id: "social-thread:bring-back", placement: "below-topbar", durationMs: 3200 },
      );
      onFocusLeftComposer();
    },
    [isSocial, socialTopicId, onFocusLeftComposer],
  );

  return { spawning, openThreadTopic, handleSocialSelectTopic, spawnPrivateThread, bringBackToSocialChat };
}

export function useSocialThreadPane(opts: UseSocialThreadPaneOptions) {
  const {
    activeTopic, activeGroup, myDeviceId, friends, allTopics,
    viewportWidth, railVisible, socialRailWidth, sceneOpen, onCloseInspectorOrScene, onOpenStateChange,
    preferredThreadHint,
  } = opts;
  const isSocial = isSocialChatTopic(activeTopic);
  const socialTopicId = isSocial ? activeTopic.id : "";
  const directFriendDeviceId = useMemo(
    () => (isSocial ? resolveDirectSocialPeerDeviceId(activeTopic, activeGroup, myDeviceId) : ""),
    [isSocial, activeTopic, activeGroup, myDeviceId],
  );

  const [open, setOpen] = useState(false);
  const [viewMode, setViewMode] = useState<SocialThreadViewMode>("detail");
  const [selectedByChat, setSelectedByChat] = useState<Record<string, string>>(() =>
    preferredThreadHint && preferredThreadHint.socialTopicId === socialTopicId && preferredThreadHint.threadTopicId
      ? { [socialTopicId]: preferredThreadHint.threadTopicId }
      : {},
  );
  const [widthPref, setWidthPref] = useState<number>(() => readSavedPaneWidth(SOCIAL_THREAD_WIDTH_SPEC));
  const [focusThreadComposerTick, setFocusThreadComposerTick] = useState(0);

  const prevSocialIdRef = useRef(socialTopicId);
  const prevSceneOpenRef = useRef(sceneOpen);
  const appliedHintSeqRef = useRef(preferredThreadHint?.seq ?? 0);
  const derivedTopics = useMemo(
    () => (isSocial ? collectDerivedPrivateTopics(allTopics, socialTopicId, directFriendDeviceId) : []),
    [isSocial, allTopics, socialTopicId, directFriendDeviceId],
  );
  const derivedWorking = useMemo(() => derivedTopics.some((t) => t.status === "working"), [derivedTopics]);
  const socialChatTitle = useMemo(
    () => (isSocial ? resolveSocialChatTitle(activeTopic, activeGroup, myDeviceId, friends) : ""),
    [isSocial, activeTopic, activeGroup, myDeviceId, friends],
  );

  useEffect(() => {
    if (!preferredThreadHint || preferredThreadHint.seq === appliedHintSeqRef.current) return;
    if (preferredThreadHint.socialTopicId !== socialTopicId || !preferredThreadHint.threadTopicId) return;
    appliedHintSeqRef.current = preferredThreadHint.seq;
    setSelectedByChat((prev) =>
      prev[socialTopicId] === preferredThreadHint.threadTopicId
        ? prev
        : { ...prev, [socialTopicId]: preferredThreadHint.threadTopicId },
    );
  }, [preferredThreadHint, socialTopicId]);

  useEffect(() => {
    onOpenStateChange?.(isSocial && open);
  }, [isSocial, open, onOpenStateChange]);

  useEffect(() => () => onOpenStateChange?.(false), [onOpenStateChange]);

  useEffect(() => {
    const wasOpen = prevSceneOpenRef.current;
    prevSceneOpenRef.current = sceneOpen;
    if (!wasOpen && sceneOpen && open) setOpen(false);
  }, [sceneOpen, open]);

  useEffect(() => {
    if (!isSocial) {
      prevSocialIdRef.current = "";
      setOpen(false);
      return;
    }
    if (prevSocialIdRef.current === socialTopicId) return;
    prevSocialIdRef.current = socialTopicId;
    if (open) {
      const nextId = resolveActiveThreadTopicId({
        derivedTopics,
        rememberedId: selectedByChat[socialTopicId],
        allTopics,
      });
      if (nextId) {
        setSelectedByChat((prev) =>
          prev[socialTopicId] === nextId ? prev : { ...prev, [socialTopicId]: nextId },
        );
        setViewMode("detail");
      } else {
        setViewMode("list");
      }
    }
  }, [isSocial, socialTopicId, open, derivedTopics, selectedByChat, allTopics]);

  const pinnedThreadTopicId = isSocial ? (selectedByChat[socialTopicId] ?? "").trim() || null : null;
  const activeThreadTopic = useMemo(
    () =>
      resolvePinnedThreadTopic({
        pinnedId: pinnedThreadTopicId,
        derivedTopics,
        allTopics,
      }),
    [pinnedThreadTopicId, derivedTopics, allTopics],
  );

  const actions = useSocialThreadActions({
    isSocial, socialTopicId, topicsRef: opts.topicsRef, knownTopicsRef: opts.knownTopicsRef,
    openTopicById: opts.openTopicById, onUpdateKnownTopic: opts.onUpdateKnownTopic,
    onRefreshTopics: opts.onRefreshTopics, onCloseInspectorOrScene,
    onFocusLeftComposer: opts.onFocusLeftComposer,
    setOpen, setViewMode, setSelectedByChat, setFocusThreadComposerTick,
  });

  const overlay = shouldOverlaySocialThreadPane(viewportWidth, railVisible, socialRailWidth);
  const maxWidth = getSocialThreadMaxWidth(viewportWidth, railVisible, socialRailWidth);
  const effectiveWidth = clampPaneWidth(widthPref, SOCIAL_THREAD_WIDTH_SPEC, maxWidth);

  const toggleThread = useCallback(() => {
    if (!isSocial) return;
    if (open) {
      setOpen(false);
      return;
    }
    onCloseInspectorOrScene();
    const resolved = resolveActiveThreadTopicId({
      derivedTopics,
      rememberedId: selectedByChat[socialTopicId],
      allTopics,
    });
    if (resolved) {
      setSelectedByChat((prev) =>
        prev[socialTopicId] === resolved ? prev : { ...prev, [socialTopicId]: resolved },
      );
      setViewMode("detail");
    } else {
      setViewMode("list");
    }
    setOpen(true);
  }, [isSocial, open, onCloseInspectorOrScene, derivedTopics, selectedByChat, socialTopicId, allTopics]);

  const focusThreadComposer = useCallback(() => {
    setFocusThreadComposerTick((n) => n + 1);
  }, []);

  const closeThread = useCallback(() => setOpen(false), []);
  const openThreadList = useCallback(() => {
    if (!isSocial) return;
    onCloseInspectorOrScene();
    setViewMode("list");
    setOpen(true);
  }, [isSocial, onCloseInspectorOrScene]);

  const handleThreadTopicDeleted = useCallback((deletedId: string) => {
    setSelectedByChat((prev) => {
      if (prev[socialTopicId] !== deletedId) return prev;
      const next = { ...prev };
      delete next[socialTopicId];
      return next;
    });
    setViewMode("list");
  }, [socialTopicId]);

  return {
    isSocial,
    open: isSocial && open,
    viewMode: activeThreadTopic ? viewMode : "list",
    socialChatTitle,
    derivedTopics,
    derivedCount: derivedTopics.length,
    derivedWorking,
    activeThreadTopic,
    overlay,
    effectiveWidth,
    maxWidth,
    focusThreadComposerTick,
    focusThreadComposer,
    toggleThread,
    closeThread,
    openThreadList,
    handleThreadTopicDeleted,
    handleResizeWidth: useCallback((next: number, commit: boolean) => {
      setWidthPref(commit ? writeSavedPaneWidth(SOCIAL_THREAD_WIDTH_SPEC, next) : next);
    }, []),
    handleResetWidth: useCallback(() => {
      setWidthPref(writeSavedPaneWidth(SOCIAL_THREAD_WIDTH_SPEC, SOCIAL_THREAD_WIDTH_SPEC.defaultWidth));
    }, []),
    ...actions,
  };
}
