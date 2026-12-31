import { createContext, useContext, useMemo, useRef, type ReactNode } from "react";
import type { Agent, Approval, ApprovalResolveDecision, CatGroupMember, CatGroupView, FriendView, Message, Work } from "../lib/api";
import type { ReplyFoldMode } from "../lib/messageFold";
import type { EffortTier } from "../lib/topicEffort";
import type { LightboxOpenRequest } from "../lib/topicImages";
import type { HarnessLoginRequest } from "../ui/HarnessLoginModal";
import type { OpenWork } from "../ui/MessageWorkCard";

export interface AgentRuntimeMeta {
  line: string;
  modelBadge: string;
  effortBadge: string;
  effortTier: EffortTier | null;
  effortOverridden: boolean;
  effortTitle?: string;
}

export type ApprovalResolver = (
  approvalId: string,
  body: { decision: ApprovalResolveDecision; option?: string; reason?: string },
) => Promise<Approval | void>;

export interface TimelineActions {
  onToggleBody: () => void;
  onOpenFile: (fileRef: string) => void;
  onFillComposer: (text: string) => void;
  onSendFromVisual: (text: string) => void;
  onCopyContent: (msgId: string, text: string) => void;
  onCopyUserMessage: (message: Message) => void;
  onReuseUserMessage: (message: Message) => void;
  onQuoteMessage: (message: Message, selectedText?: string) => void;
  onMentionGroupMember: (handle: string) => void;
  onJumpToMessage: (
    targetId: string,
    behavior?: ScrollBehavior,
    block?: ScrollLogicalPosition,
  ) => void;
  onResolveApproval: ApprovalResolver;
  onOpenWork: OpenWork;
  onOpenLightbox: (req: LightboxOpenRequest) => void;
  onRequestHarnessLogin: (req: HarnessLoginRequest) => void;
  onSpawnFromMessage: (message: Message) => void;
  onSelectTopic: (topicId: string) => void;
  onBringBackToChat: (message: Message) => void;
  onTightenFriendPolicy: (deviceId: string) => Promise<void>;
  onTightenGroupWakePolicy: (groupId: string) => Promise<void>;
  onOpenGroupSafetySettings: () => void;
}

type OptionalActionKey =
  | "onQuoteMessage"
  | "onMentionGroupMember"
  | "onResolveApproval"
  | "onRequestHarnessLogin"
  | "onSpawnFromMessage"
  | "onSelectTopic"
  | "onBringBackToChat"
  | "onTightenFriendPolicy"
  | "onTightenGroupWakePolicy"
  | "onOpenGroupSafetySettings";

export type TimelineActionsInput = Omit<TimelineActions, OptionalActionKey> &
  Partial<Pick<TimelineActions, OptionalActionKey>>;

export interface TimelineEnv {
  topicId: string;
  topicExternalKey?: string;
  replyFoldMode: ReplyFoldMode;
  agents: Agent[];
  mentionAgents: Agent[];
  agentMap: Map<string, Agent>;
  works: readonly Work[];
  worksById: Map<string, Work>;
  groupMembers?: readonly CatGroupMember[];
  activeGroup?: CatGroupView | null;
  myDeviceId?: string;
  messageById?: ReadonlyMap<string, Message>;
  orderedMessages?: readonly Message[];
  friendsById?: ReadonlyMap<string, FriendView>;
  canQuoteMessage: boolean;
  canMentionGroupMember: boolean;
  canResolveApproval: boolean;
  canRequestLogin: boolean;
  canSpawnFromMessage: boolean;
  canSelectTopic: boolean;
  canBringBackToChat: boolean;
  canTightenFriendPolicy: boolean;
  canTightenGroupWakePolicy: boolean;
  canOpenGroupSafetySettings: boolean;
}

const TimelineActionsContext = createContext<TimelineActions | null>(null);
const TimelineEnvContext = createContext<TimelineEnv | null>(null);

export function createStableTimelineActions(
  actionsRef: { readonly current: TimelineActionsInput },
): TimelineActions {
  return {
    onToggleBody: () => actionsRef.current.onToggleBody(),
    onOpenFile: (fileRef) => actionsRef.current.onOpenFile(fileRef),
    onFillComposer: (text) => actionsRef.current.onFillComposer(text),
    onSendFromVisual: (text) => actionsRef.current.onSendFromVisual(text),
    onCopyContent: (msgId, text) => actionsRef.current.onCopyContent(msgId, text),
    onCopyUserMessage: (message) => actionsRef.current.onCopyUserMessage(message),
    onReuseUserMessage: (message) => actionsRef.current.onReuseUserMessage(message),
    onQuoteMessage: (message, selectedText) => actionsRef.current.onQuoteMessage?.(message, selectedText),
    onMentionGroupMember: (handle) => actionsRef.current.onMentionGroupMember?.(handle),
    onJumpToMessage: (targetId, behavior, block) =>
      actionsRef.current.onJumpToMessage(targetId, behavior, block),
    onResolveApproval: (approvalId, body) =>
      actionsRef.current.onResolveApproval?.(approvalId, body) ?? Promise.resolve(),
    onOpenWork: (...args) => actionsRef.current.onOpenWork(...args),
    onOpenLightbox: (req) => actionsRef.current.onOpenLightbox(req),
    onRequestHarnessLogin: (req) => actionsRef.current.onRequestHarnessLogin?.(req),
    onSpawnFromMessage: (message) => actionsRef.current.onSpawnFromMessage?.(message),
    onSelectTopic: (topicId) => actionsRef.current.onSelectTopic?.(topicId),
    onBringBackToChat: (message) => actionsRef.current.onBringBackToChat?.(message),
    onTightenFriendPolicy: (deviceId) =>
      actionsRef.current.onTightenFriendPolicy?.(deviceId) ?? Promise.resolve(),
    onTightenGroupWakePolicy: (groupId) =>
      actionsRef.current.onTightenGroupWakePolicy?.(groupId) ?? Promise.resolve(),
    onOpenGroupSafetySettings: () => actionsRef.current.onOpenGroupSafetySettings?.(),
  };
}

export function ChatTimelineProvider({
  actions,
  env,
  children,
}: {
  actions: TimelineActionsInput;
  env: TimelineEnv;
  children: ReactNode;
}) {
  const actionsRef = useRef(actions);
  actionsRef.current = actions;
  const stableActions = useMemo(() => createStableTimelineActions(actionsRef), []);

  return (
    <TimelineActionsContext.Provider value={stableActions}>
      <TimelineEnvContext.Provider value={env}>{children}</TimelineEnvContext.Provider>
    </TimelineActionsContext.Provider>
  );
}

export function useTimelineActions(): TimelineActions {
  const ctx = useContext(TimelineActionsContext);
  if (!ctx) throw new Error("useTimelineActions must be used within ChatTimelineProvider");
  return ctx;
}

export function useTimelineEnv(): TimelineEnv {
  const ctx = useContext(TimelineEnvContext);
  if (!ctx) throw new Error("useTimelineEnv must be used within ChatTimelineProvider");
  return ctx;
}
