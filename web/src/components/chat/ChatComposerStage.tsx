import { Upload } from "lucide-react";
import { Suspense, lazy, useMemo, type RefObject } from "react";
import type {
  Agent,
  DeliveryMode,
  DetectedHarness,
  Message,
  Topic,
  TopicQueueSnapshot,
  Work,
} from "../../lib/api";
import { buildGroupComposerAgents } from "../../lib/groupMentions";
import { useI18n } from "../../lib/i18n";
import { isDirectFriendGroup } from "../../lib/sidebarCatGroups";
import type { LightboxOpenRequest, resolveLightboxGallery } from "../../lib/topicImages";
import { Composer, type ComposerHandle, type TopicDraft } from "../Composer";
import { ReadingHandles } from "../ReadingHandles";

const ImageLightbox = lazy(() =>
  import("../markdown/FilePreviewModal").then((m) => ({ default: m.ImageLightbox })),
);
import { buildRoutingRefreshKey } from "./chatDerived";
import type { ChatGroupContext } from "./ChatTopbar";
import type { useChatDragAndCopy } from "./useChatDragAndCopy";

export interface ChatComposerStageProps {
  topic: Topic;
  messages: Message[];
  agents: Agent[];
  activeAgents: string[];
  harnesses: DetectedHarness[];
  works: Work[];
  groupCtx?: ChatGroupContext | null;
  uploadFilesOnly: boolean;
  hideTopbar?: boolean;
  readingWidth?: number;
  onReadingWidth?: (width: number) => void;
  onSetAgentEfforts?: (agentEfforts: Record<string, string>) => Promise<void>;
  queue?: TopicQueueSnapshot | null;
  onQueueChange?: (next: TopicQueueSnapshot) => void;
  onCancel: (keepQueue?: boolean, agentId?: string) => Promise<void>;
  composerRef: RefObject<ComposerHandle | null>;
  timelineRef: RefObject<HTMLDivElement | null>;
  chatRightInset: number;
  dragCopy: ReturnType<typeof useChatDragAndCopy>;
  lightboxImg: LightboxOpenRequest | null;
  resolvedLightbox: ReturnType<typeof resolveLightboxGallery> | null;
  onSendWithScroll: (
    content: string,
    attachmentIds: string[],
    delivery?: DeliveryMode,
    snapshot?: TopicDraft,
  ) => Promise<void>;
  onOpenFile: (ref: string) => void;
  onCloseLightbox: () => void;
}

export function ChatComposerStage({
  topic,
  messages,
  agents,
  activeAgents,
  harnesses,
  works,
  groupCtx,
  uploadFilesOnly,
  hideTopbar,
  readingWidth,
  onReadingWidth,
  onSetAgentEfforts,
  queue,
  onQueueChange,
  onCancel,
  composerRef,
  timelineRef,
  chatRightInset,
  dragCopy,
  lightboxImg,
  resolvedLightbox,
  onSendWithScroll,
  onOpenFile,
  onCloseLightbox,
}: ChatComposerStageProps) {
  const { L } = useI18n();
  const isCatGroup = Boolean(groupCtx);
  const isDirectFriendChat = Boolean(
    groupCtx && isDirectFriendGroup(groupCtx.group, groupCtx.myDeviceId),
  );
  const composerAgents = useMemo(
    () => (groupCtx ? buildGroupComposerAgents(groupCtx.group, groupCtx.myDeviceId, agents) : agents),
    [groupCtx, agents],
  );
  return (
    <>
      <div className="composer-stage">
        {!hideTopbar && onReadingWidth && (
          <ReadingHandles
            hidden={chatRightInset > 0}
            timeline={timelineRef}
            preference={readingWidth ?? 720}
            onCommit={onReadingWidth}
          />
        )}
        <Composer
          ref={composerRef}
          variant="chat"
          draftKey={topic.id}
          topicId={topic.id}
          leadAgentId={topic.leadAgentId}
          preferredAgentIds={topic.preferredAgentIds}
          participantAgentIds={topic.participantAgentIds}
          messages={messages}
          routingRefreshKey={buildRoutingRefreshKey(topic, activeAgents, messages, composerAgents)}
          hasProjects={topic.projects.length > 0}
          agents={composerAgents}
          isCatGroup={isCatGroup}
          isDirectFriendChat={isDirectFriendChat}
          uploadFilesOnly={uploadFilesOnly}
          groupMembers={groupCtx?.group.members}
          works={works}
          harnesses={harnesses}
          agentEfforts={topic.agentEfforts ?? {}}
          onChangeAgentEfforts={onSetAgentEfforts}
          activeAgents={activeAgents}
          endlessMode={Boolean((topic.endlessMode || topic.freshLoopMode) && topic.status === "working")}
          queue={queue ?? null}
          onQueueChange={onQueueChange}
          onSend={onSendWithScroll}
          onOpenFile={onOpenFile}
          onCancel={onCancel}
          notice={dragCopy.dropNotice}
          onClearNotice={() => dragCopy.setDropNotice("")}
        />
      </div>

      {dragCopy.dragMode !== "none" && (
        <div className="drop-overlay">
          <div className="drop-overlay-card">
            <Upload size={22} />
            <span>
              {dragCopy.dragMode === "ref"
                ? L("松手插入引用到输入框", "Drop to insert reference into composer")
                : L("松手添加图片或文件到消息", "Drop to attach images or files")}
            </span>
          </div>
        </div>
      )}

      {lightboxImg && resolvedLightbox && (
        <Suspense fallback={null}>
          <ImageLightbox
            src={lightboxImg.src}
            alt={lightboxImg.alt}
            fileRef={lightboxImg.fileRef}
            items={resolvedLightbox.items}
            initialIndex={resolvedLightbox.initialIndex}
            onOpenFile={onOpenFile}
            onClose={onCloseLightbox}
          />
        </Suspense>
      )}
    </>
  );
}
