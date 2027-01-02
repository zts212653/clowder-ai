import { ChevronDown, ChevronRight, Pause, Play, Undo2, X } from "lucide-react";
import { useEffect, useState } from "react";
import {
  api,
  type Attachment,
  type QueueEntry,
  type TopicQueueSnapshot,
} from "../../lib/api";
import type { DraftAttachment, TopicDraft } from "../../lib/draftStore";
import { useI18n } from "../../lib/i18n";
import { makeLocalAttachmentId } from "./useMobileComposerAttachments";
import "./MobileComposerQueueDock.css";

interface MobileComposerQueueDockProps {
  topicId: string;
  draftKey: string;
  queue: TopicQueueSnapshot | null;
  onQueueChange: (next: TopicQueueSnapshot) => void;
  onDraftChange: (next: TopicDraft | ((prev: TopicDraft) => TopicDraft)) => void;
  onToast: (msg: string) => void;
}

function buildRecalledDraftAttachments(attachments?: Attachment[]): DraftAttachment[] {
  return (attachments ?? []).map((att) => ({
    localId: makeLocalAttachmentId(),
    name: att.name,
    size: att.size,
    mimeType: att.mimeType,
    isImage: Boolean(att.isImage),
    isText: Boolean(att.isText),
    lines: att.lines,
    status: "ready",
    previewUrl: att.isImage ? att.url : undefined,
    server: att,
  }));
}

function MobileQueueEntryList({
  items,
  queueBusy,
  onRecall,
  onRemove,
}: {
  items: QueueEntry[];
  queueBusy: boolean;
  onRecall: (entry: QueueEntry) => void;
  onRemove: (entry: QueueEntry) => void;
}) {
  const { L } = useI18n();
  return (
    <div className="m-queue-list">
      {items.map((entry, idx) => (
        <div key={entry.id} className="m-queue-item">
          <span className="m-queue-idx">{idx + 1}</span>
          <span className="m-queue-txt">{entry.content || L("[附件消息]", "[Attachment]")}</span>
          <button
            type="button"
            className="icon-btn"
            disabled={queueBusy}
            title={L("撤回编辑", "Recall to edit")}
            aria-label={L("撤回编辑", "Recall to edit")}
            onClick={() => onRecall(entry)}
          >
            <Undo2 size={13} />
          </button>
          <button
            type="button"
            className="icon-btn"
            disabled={queueBusy}
            title={L("移除", "Remove")}
            aria-label={L("移除", "Remove")}
            onClick={() => onRemove(entry)}
          >
            <X size={13} />
          </button>
        </div>
      ))}
    </div>
  );
}

function useMobileQueueActions({
  topicId,
  queuePaused,
  onQueueChange,
  onDraftChange,
  onToast,
}: {
  topicId: string;
  queuePaused: boolean;
  onQueueChange: (next: TopicQueueSnapshot) => void;
  onDraftChange: (next: TopicDraft | ((prev: TopicDraft) => TopicDraft)) => void;
  onToast: (msg: string) => void;
}) {
  const { L } = useI18n();
  const [queueBusy, setQueueBusy] = useState(false);

  const runQueueOp = async (task: () => Promise<void>, fallbackErr: string) => {
    if (queueBusy) return;
    setQueueBusy(true);
    try {
      await task();
    } catch (e) {
      onToast(e instanceof Error ? e.message : fallbackErr);
    } finally {
      setQueueBusy(false);
    }
  };

  const handleToggleQueuePause = () =>
    void runQueueOp(async () => {
      const updated = await api.setTopicQueuePaused(
        topicId,
        !queuePaused,
        !queuePaused ? L("已从手机端暂停队列", "Queue paused from mobile") : "",
      );
      onQueueChange(updated);
    }, L("操作失败", "Action failed"));

  const handleClearQueue = () =>
    void runQueueOp(async () => {
      const updated = await api.clearTopicQueue(topicId);
      onQueueChange(updated);
      onToast(L("已清空待发队列", "Queue cleared"));
    }, L("清空失败", "Failed to clear"));

  const handleDeleteOrRecallQueueItem = (entry: QueueEntry, recall: boolean) =>
    void runQueueOp(async () => {
      const res = await api.deleteTopicQueueEntry(topicId, entry.id, recall);
      onQueueChange(res.queue);
      if (recall && res.recalled) {
        const recalledAtts = buildRecalledDraftAttachments(res.recalled.attachments);
        const recalledQuote = res.recalled.quote;
        onDraftChange((prev) => ({
          ...prev,
          text: prev.text ? `${prev.text}\n${res.recalled!.content}` : res.recalled!.content,
          attachments: [...prev.attachments, ...recalledAtts],
          ...(recalledQuote ? { quote: recalledQuote } : {}),
        }));
        onToast(L("已撤回到输入框", "Recalled to composer"));
      }
    }, L("操作失败", "Action failed"));

  return { queueBusy, handleToggleQueuePause, handleClearQueue, handleDeleteOrRecallQueueItem };
}

export function MobileComposerQueueDock({
  topicId,
  draftKey,
  queue,
  onQueueChange,
  onDraftChange,
  onToast,
}: MobileComposerQueueDockProps) {
  const { L } = useI18n();
  const [queueExpanded, setQueueExpanded] = useState(false);

  useEffect(() => {
    setQueueExpanded(false);
  }, [topicId, draftKey]);

  const queueItems = queue?.items ?? [];
  const queuePaused = Boolean(queue?.paused);
  const { queueBusy, handleToggleQueuePause, handleClearQueue, handleDeleteOrRecallQueueItem } =
    useMobileQueueActions({ topicId, queuePaused, onQueueChange, onDraftChange, onToast });

  if (queueItems.length === 0 && !queuePaused) return null;

  return (
    <div className="m-queue-dock">
      <div className="m-queue-head">
        <button
          type="button"
          className="m-queue-toggle"
          onClick={() => setQueueExpanded((v) => !v)}
          aria-expanded={queueExpanded}
        >
          {queueExpanded ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
          <span className="m-queue-title">
            {queuePaused
              ? L("队列已暂停", "Queue paused")
              : L(`待发队列 · ${queueItems.length}`, `Queue · ${queueItems.length}`)}
          </span>
          {queuePaused && queueItems.length > 0 && (
            <span className="m-queue-cnt">{queueItems.length}</span>
          )}
        </button>
        <div className="m-queue-head-acts">
          <button
            type="button"
            className="m-queue-mini-btn"
            disabled={queueBusy}
            onClick={handleToggleQueuePause}
          >
            {queuePaused ? <Play size={11} /> : <Pause size={11} />}
            <span>{queuePaused ? L("继续", "Resume") : L("暂停", "Pause")}</span>
          </button>
          {queueItems.length > 0 && (
            <button
              type="button"
              className="m-queue-mini-btn is-danger"
              disabled={queueBusy}
              onClick={handleClearQueue}
            >
              {L("清空", "Clear")}
            </button>
          )}
        </div>
      </div>

      {queueExpanded && queueItems.length > 0 && (
        <MobileQueueEntryList
          items={queueItems}
          queueBusy={queueBusy}
          onRecall={(entry) => handleDeleteOrRecallQueueItem(entry, true)}
          onRemove={(entry) => handleDeleteOrRecallQueueItem(entry, false)}
        />
      )}
    </div>
  );
}
