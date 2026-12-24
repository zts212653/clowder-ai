import { useCallback, useMemo, type RefObject } from "react";
import {
  api,
  ApiError,
  isAgentReady,
  type Agent,
  type FriendsSnapshot,
  type Topic,
} from "../../lib/api";
import { updateTopicDraft, useTopicDraft } from "../../lib/draftStore";
import {
  buildFriendDirectTargets,
  extractFriendDeviceIdFromTopic,
  inspectFriendDirectDraft,
  toggleFriendTargetInDraft,
  type FriendDirectTarget,
} from "../../lib/friendDirect";
import { clearMentionsInDraft } from "../../lib/mentionDraft";
import { useUIStyle } from "../../lib/uiStyle";
import type { ComposerHandle } from "../Composer";

const EMPTY_FRIEND_TARGETS: readonly FriendDirectTarget[] = [];

export function useChatFriendDirect({
  topic,
  isFriendTopicView,
  friendsSnapshot,
  agents,
  composerRef,
  pinBottomForSend,
}: {
  topic: Topic;
  isFriendTopicView: boolean;
  friendsSnapshot: FriendsSnapshot | null;
  agents: Agent[];
  composerRef: RefObject<ComposerHandle | null>;
  pinBottomForSend: () => void;
}) {
  const { presets } = useUIStyle();
  const [topicDraft] = useTopicDraft(topic.id);

  const friendDeviceId = isFriendTopicView ? extractFriendDeviceIdFromTopic(topic) : "";
  const friendTargets = useMemo(() => {
    if (!friendDeviceId || !friendsSnapshot) return EMPTY_FRIEND_TARGETS;
    const activeFriend = friendsSnapshot.friends.find((f) => f.deviceId === friendDeviceId) ?? null;
    const built = buildFriendDirectTargets(activeFriend);
    return built.length > 0 ? built : EMPTY_FRIEND_TARGETS;
  }, [friendDeviceId, friendsSnapshot]);

  const availAgents = useMemo(() => agents.filter((a) => isAgentReady(a)), [agents]);

  const activeDirectTarget = useMemo(() => {
    if (friendTargets.length === 0) return null;
    const inspected = inspectFriendDirectDraft(topicDraft.text, friendTargets, availAgents, presets);
    return inspected.isDirect ? inspected.target : null;
  }, [topicDraft.text, friendTargets, availAgents, presets]);

  const handleToggleFriendTarget = useCallback(
    (target: FriendDirectTarget) => {
      updateTopicDraft(topic.id, (prev) => ({
        ...prev,
        text: toggleFriendTargetInDraft(
          clearMentionsInDraft(prev.text, availAgents, presets),
          target,
          friendTargets,
        ),
      }));
      composerRef.current?.focus();
    },
    [topic.id, availAgents, presets, friendTargets, composerRef],
  );

  const handleContinueDirect = useCallback(
    (target: FriendDirectTarget) => {
      updateTopicDraft(topic.id, (prev) => {
        const inspected = inspectFriendDirectDraft(prev.text, friendTargets, availAgents, presets);
        if (inspected.isDirect && inspected.target?.handle === target.handle) {
          return prev;
        }
        return {
          ...prev,
          text: toggleFriendTargetInDraft(
            clearMentionsInDraft(prev.text, availAgents, presets),
            target,
            friendTargets,
          ),
        };
      });
      composerRef.current?.focus();
    },
    [topic.id, availAgents, presets, friendTargets, composerRef],
  );

  const handleDirectSend = useCallback(
    async (target: FriendDirectTarget, text: string) => {
      pinBottomForSend();
      try {
        await api.sendFriendMessage({
          friend: target.friendDeviceId,
          cat: target.catQuery || undefined,
          text,
          displayContent: text,
          topicId: topic.id,
          directHuman: true,
        });
      } catch (err) {
        if (err instanceof ApiError && err.status === 409 && err.data?.offline === true) {
          return;
        }
        throw err;
      }
    },
    [pinBottomForSend, topic.id],
  );

  return {
    friendTargets,
    activeDirectTarget,
    handleToggleFriendTarget,
    handleContinueDirect,
    handleDirectSend,
  };
}
