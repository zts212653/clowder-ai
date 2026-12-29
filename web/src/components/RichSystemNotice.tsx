import { CornerUpLeft } from "lucide-react";
import type { ComponentProps } from "react";
import { isApprovalReceiptContent } from "../lib/systemMessage";
import { MarkdownContent } from "./markdown/MarkdownContent";

type MarkdownPassthrough = Pick<
  ComponentProps<typeof MarkdownContent>,
  "topicId" | "agents" | "works" | "onOpenFile" | "onOpenWork" | "onFillComposer" | "onOpenLightbox"
>;

export function isRichSystemMessageContent(content?: string): boolean {
  if (!content || isApprovalReceiptContent(content)) return false;
  return content.includes("\n") || content.toLowerCase().includes("clowder://topic/");
}

interface RichSystemNoticeProps extends MarkdownPassthrough {
  content: string;
  label: string;
  timeText: string;
  timeTitle?: string;
  timeIso?: string;
  mobile?: boolean;
}

export function RichSystemNotice({
  content,
  label,
  timeText,
  timeTitle,
  timeIso,
  topicId,
  agents,
  works,
  mobile = false,
  onOpenFile,
  onOpenWork,
  onFillComposer,
  onOpenLightbox,
}: RichSystemNoticeProps) {
  return (
    <article className={mobile ? "m-msg-event" : "msg-event"}>
      <div className={mobile ? "m-msg-event-head" : "msg-event-head"}>
        <span className={mobile ? "m-msg-event-badge" : "msg-event-badge"}>
          <CornerUpLeft size={mobile ? 11.5 : 12} />
          <span>{label}</span>
        </span>
        <time
          className={mobile ? "m-msg-agent-time" : "msg-event-time"}
          dateTime={timeIso}
          title={timeTitle || undefined}
        >
          {timeText}
        </time>
      </div>
      <div className={mobile ? "m-msg-body" : "msg-event-body"}>
        <MarkdownContent
          content={content}
          topicId={topicId}
          agents={agents}
          works={works}
          compact
          onOpenFile={onOpenFile}
          onOpenWork={onOpenWork}
          onFillComposer={onFillComposer}
          onOpenLightbox={onOpenLightbox}
        />
      </div>
    </article>
  );
}
