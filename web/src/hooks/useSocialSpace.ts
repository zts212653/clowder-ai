import type React from "react";
import { useCallback, useEffect, useMemo, useRef } from "react";
import {
  isSocialChatTopic,
  type CatGroupSnapshot,
  type FriendView,
  type Topic,
} from "../lib/api";
import { computeMobileFriendsBadge } from "../lib/mobileFriends";
import { buildSidebarSocialBuckets } from "../lib/sidebarCatGroups";
import { prefetchSocialState } from "../lib/socialPlaza";
import { pickDefaultWorkspaceTopicId } from "../lib/topicFilter";
import type { useAppNavigationState } from "./useAppNavigation";

export function useSocialSpaceRouter(params: {
  nav: ReturnType<typeof useAppNavigationState>;
  topicsRef: React.RefObject<Topic[]>;
  knownTopicsRef: React.RefObject<Map<string, Topic>>;
  externalTopicRef: React.RefObject<Topic | null>;
  clearManualUnread: () => void;
}) {
  const { nav, topicsRef, knownTopicsRef, externalTopicRef, clearManualUnread } = params;
  const {
    resetSecondaryViews, setInboxOpen, setCreatingNewTopic, setActiveTopicId,
    setSecondaryView, setFriendsSubTab, spaceMemoryRef, navFlagsRef,
  } = nav;

  const extrasGroupsRef = useRef<CatGroupSnapshot | null>(null);

  const restoreWorkspaceTopicIfNeeded = useCallback(
    (restoreDraft = false) => {
      const mem = spaceMemoryRef.current;
      if (mem.activeTopicIsSocialChat && nav.activeTopicIdRef.current) {
        mem.lastSocialChatTopicId = nav.activeTopicIdRef.current;
      }
      const curId = nav.activeTopicIdRef.current;
      const wasInSocial = navFlagsRef.current.secondaryView === "friends";
      const needRestore = wasInSocial || !curId || mem.activeTopicIsSocialChat;
      if (!needRestore) return;
      if (restoreDraft && mem.lastWorkWasNewTopic) {
        setCreatingNewTopic(true);
        return;
      }
      const savedId = mem.lastWorkTopicId;
      const savedValid =
        savedId &&
        (topicsRef.current.some((t) => t.id === savedId && !t.archived && !isSocialChatTopic(t)) ||
          (externalTopicRef.current?.id === savedId && !isSocialChatTopic(externalTopicRef.current)));
      const nextId = savedValid ? savedId : pickDefaultWorkspaceTopicId(topicsRef.current);
      setActiveTopicId(nextId);
      if (restoreDraft && !nextId) setCreatingNewTopic(true);
    },
    [nav.activeTopicIdRef, navFlagsRef, spaceMemoryRef, topicsRef, externalTopicRef, setActiveTopicId, setCreatingNewTopic],
  );
  nav.onLeaveSocialSpaceRef.current = restoreWorkspaceTopicIfNeeded;

  const openTopicById = useCallback(
    (id: string, topicHint?: Pick<Topic, "externalKey"> | null) => {
      clearManualUnread();
      setInboxOpen(false);
      const mem = spaceMemoryRef.current;
      const candidate =
        topicHint ??
        topicsRef.current.find((t) => t.id === id) ??
        knownTopicsRef.current.get(id) ??
        (externalTopicRef.current?.id === id ? externalTopicRef.current : undefined);
      const isSocial = Boolean(
        (candidate && isSocialChatTopic(candidate)) ||
        extrasGroupsRef.current?.groups.some((g) => g.topicId === id),
      );
      if (isSocial) {
        if (navFlagsRef.current.secondaryView !== "friends" && !mem.activeTopicIsSocialChat) {
          mem.lastWorkWasNewTopic = nav.creatingNewTopicRef.current;
          if (!nav.creatingNewTopicRef.current && nav.activeTopicIdRef.current) {
            mem.lastWorkTopicId = nav.activeTopicIdRef.current;
          }
        }
        mem.lastSocialChatTopicId = id;
        resetSecondaryViews();
        setCreatingNewTopic(false);
        setSecondaryView("friends");
        setFriendsSubTab("chats");
        setActiveTopicId(id);
        return;
      }
      if (mem.activeTopicIsSocialChat && nav.activeTopicIdRef.current) {
        mem.lastSocialChatTopicId = nav.activeTopicIdRef.current;
      }
      mem.lastWorkTopicId = id;
      mem.lastWorkWasNewTopic = false;
      resetSecondaryViews();
      setCreatingNewTopic(false);
      setActiveTopicId(id);
    },
    [
      clearManualUnread, resetSecondaryViews, setInboxOpen, setCreatingNewTopic, setActiveTopicId,
      setSecondaryView, setFriendsSubTab, spaceMemoryRef, navFlagsRef,
      topicsRef, knownTopicsRef, externalTopicRef, nav.creatingNewTopicRef, nav.activeTopicIdRef,
    ],
  );

  return { openTopicById, extrasGroupsRef };
}

export function useSocialHubCoordination(params: {
  nav: ReturnType<typeof useAppNavigationState>;
  topics: Topic[];
  activeTopic: Topic | null;
  isActiveSocialChat: boolean;
  groupsSnapshot: CatGroupSnapshot | null;
  friends: FriendView[];
  friendsDeviceId: string;
  incomingRequestsCount: number;
  topicPendingCounts: Map<string, number>;
  activeViewedTopicId: string | null;
  manuallyUnreadTopicId: string | null;
  refreshFriends: () => Promise<void>;
  refreshGroups: () => Promise<void>;
}) {
  const {
    nav, topics, activeTopic, isActiveSocialChat, groupsSnapshot, friends,
    friendsDeviceId, incomingRequestsCount, topicPendingCounts, activeViewedTopicId,
    manuallyUnreadTopicId, refreshFriends, refreshGroups,
  } = params;
  const { openSecondaryView, setSecondaryView, setFriendsSubTab, setActiveTopicId, spaceMemoryRef, navFlagsRef } = nav;

  const friendsByDeviceId = useMemo(
    () => new Map<string, FriendView>(friends.map((f) => [f.deviceId, f])),
    [friends],
  );
  const { socialItems } = useMemo(
    () =>
      buildSidebarSocialBuckets({
        groups: groupsSnapshot?.groups ?? [],
        topics,
        myDeviceId: groupsSnapshot?.myDeviceId ?? friendsDeviceId,
        friendsByDeviceId,
        topicPendingCounts,
        activeTopicId: nav.activeTopicId,
        activeViewedTopicId,
        isTopicSelectionAllowed: nav.friendsOpen && nav.friendsSubTab === "chats",
        manuallyUnreadTopicId,
      }),
    [
      groupsSnapshot?.groups, groupsSnapshot?.myDeviceId, friendsDeviceId, topics,
      friendsByDeviceId, topicPendingCounts, nav.activeTopicId, activeViewedTopicId,
      nav.friendsOpen, nav.friendsSubTab, manuallyUnreadTopicId,
    ],
  );
  const socialItemsRef = useRef(socialItems);
  socialItemsRef.current = socialItems;

  const friendsBadgeSummary = useMemo(
    () => computeMobileFriendsBadge(socialItems, incomingRequestsCount),
    [socialItems, incomingRequestsCount],
  );

  const pickPreferredSocialChatId = useCallback((): string | null => {
    const list = socialItemsRef.current;
    const saved = spaceMemoryRef.current.lastSocialChatTopicId;
    if (saved && list.some((it) => it.topicId === saved)) return saved;
    return list.find((it) => Boolean(it.topicId))?.topicId ?? null;
  }, [spaceMemoryRef]);

  const openFriendsView = useCallback(() => {
    const mem = spaceMemoryRef.current;
    const alreadyInSocial = navFlagsRef.current.secondaryView === "friends";
    if (!alreadyInSocial && !mem.activeTopicIsSocialChat) {
      mem.lastWorkWasNewTopic = nav.creatingNewTopicRef.current;
      if (!nav.creatingNewTopicRef.current && nav.activeTopicIdRef.current) {
        mem.lastWorkTopicId = nav.activeTopicIdRef.current;
      }
    }
    openSecondaryView("friends", true);
    if (alreadyInSocial) setFriendsSubTab("chats");
    if (!mem.activeTopicIsSocialChat || !nav.activeTopicIdRef.current) {
      const nextSocialId = pickPreferredSocialChatId();
      if (nextSocialId) {
        mem.lastSocialChatTopicId = nextSocialId;
        setActiveTopicId(nextSocialId);
      } else {
        setActiveTopicId(null);
      }
    }
    if (!alreadyInSocial) {
      void refreshFriends();
      void refreshGroups();
      void prefetchSocialState();
    }
  }, [
    spaceMemoryRef, navFlagsRef, nav.creatingNewTopicRef, nav.activeTopicIdRef,
    openSecondaryView, setFriendsSubTab, setActiveTopicId,
    pickPreferredSocialChatId, refreshFriends, refreshGroups,
  ]);

  useEffect(() => {
    if (nav.chatViewActive && !nav.creatingNewTopic && isActiveSocialChat && activeTopic) {
      spaceMemoryRef.current.lastSocialChatTopicId = activeTopic.id;
      setSecondaryView("friends");
      setFriendsSubTab("chats");
    }
  }, [nav.chatViewActive, nav.creatingNewTopic, isActiveSocialChat, activeTopic, spaceMemoryRef, setSecondaryView, setFriendsSubTab]);

  useEffect(() => {
    if (!nav.friendsOpen || nav.friendsSubTab !== "chats") return;
    if (isActiveSocialChat) {
      if (activeTopic) spaceMemoryRef.current.lastSocialChatTopicId = activeTopic.id;
      return;
    }
    if (nav.activeTopicId && !activeTopic) return;
    const nextSocialId = pickPreferredSocialChatId();
    if (nextSocialId && nextSocialId !== nav.activeTopicId) {
      spaceMemoryRef.current.lastSocialChatTopicId = nextSocialId;
      setActiveTopicId(nextSocialId);
    }
  }, [
    nav.friendsOpen, nav.friendsSubTab, nav.activeTopicId, isActiveSocialChat, activeTopic,
    socialItems, pickPreferredSocialChatId, spaceMemoryRef, setActiveTopicId,
  ]);

  return { socialItems, friendsBadgeSummary, openFriendsView };
}
