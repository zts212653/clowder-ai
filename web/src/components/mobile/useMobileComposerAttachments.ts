import { useCallback, type ChangeEvent, type ClipboardEvent, type MutableRefObject } from "react";
import { api, type Agent, type DetectedHarness } from "../../lib/api";
import type { DraftAttachment, TopicDraft } from "../../lib/draftStore";
import {
  formatAttachmentOversizeMessage,
  getAttachmentUploadLimitBytes,
  MAX_ATTACHMENTS_PER_MSG,
} from "../../lib/fileRef";
import { useI18n } from "../../lib/i18n";
import { fetchAttachmentsAsFiles, resolvePastedUserMessage } from "../../lib/messageCopy";
import { relayClient } from "../../lib/relayClient";
import { resolveAgentEffortMeta } from "../../lib/topicEffort";

export function makeLocalAttachmentId(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return crypto.randomUUID();
  }
  return `att-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export function buildEffortCapableAgents(
  displayTargetAgents: Agent[],
  readyAgents: Agent[],
  effortMetaById: Map<string, ReturnType<typeof resolveAgentEffortMeta>>,
  agentEfforts: Record<string, string>,
): Agent[] {
  const ordered: Agent[] = [];
  const seen = new Set<string>();
  const addIfEligible = (a: Agent) => {
    if (seen.has(a.id)) return;
    const meta = effortMetaById.get(a.id);
    const hasOverride = Boolean((agentEfforts[a.id] ?? "").trim());
    if ((meta?.efforts.length ?? 0) > 0 || hasOverride) {
      seen.add(a.id);
      ordered.push(a);
    }
  };
  for (const a of displayTargetAgents) addIfEligible(a);
  for (const a of readyAgents) addIfEligible(a);
  return ordered;
}

function createUploadPlaceholder(file: File, localId: string): DraftAttachment {
  const isImage = file.type.startsWith("image/");
  const isVideo = file.type.startsWith("video/");
  const previewUrl = isImage ? URL.createObjectURL(file) : undefined;
  return {
    localId,
    name: file.name || (isImage ? "photo.jpg" : isVideo ? "video.mp4" : "file"),
    size: file.size,
    mimeType: file.type || "application/octet-stream",
    isImage,
    isText: file.type.startsWith("text/"),
    status: "uploading",
    previewUrl,
  };
}

// Draft placeholders keep their identity while uploading, even across composer remounts.
const removedWhileUploading = new WeakSet<DraftAttachment>();

function uploadSingleAttachment(
  file: File,
  topicId: string,
  onDraftChange: (next: TopicDraft | ((prev: TopicDraft) => TopicDraft)) => void,
  onToast: (msg: string) => void,
  L: (zh: string, en: string) => string,
) {
  const localId = makeLocalAttachmentId();
  const placeholder = createUploadPlaceholder(file, localId);
  const hostId = relayClient.getActiveHostId();
  onDraftChange((prev) => ({ ...prev, attachments: [...prev.attachments, placeholder] }));

  void api
    .uploadAttachment(file, topicId, hostId)
    .then((serverAtt) => {
      if (removedWhileUploading.has(placeholder)) {
        void api.deleteAttachment(serverAtt.id, topicId, hostId).catch(() => {});
        return;
      }
      onDraftChange((prev) => ({
        ...prev,
        attachments: prev.attachments.map((a) =>
          a.localId === localId
            ? {
                ...a,
                name: serverAtt.name,
                size: serverAtt.size,
                mimeType: serverAtt.mimeType,
                isImage: Boolean(serverAtt.isImage),
                isText: Boolean(serverAtt.isText),
                lines: serverAtt.lines,
                status: "ready",
                previewUrl: placeholder.previewUrl ?? (serverAtt.isImage ? serverAtt.url : undefined),
                server: serverAtt,
              }
            : a,
        ),
      }));
    })
    .catch((err) => {
      if (removedWhileUploading.has(placeholder)) return;
      const msg = err instanceof Error ? err.message : L("上传失败", "Upload failed");
      onToast(msg);
      onDraftChange((prev) => ({
        ...prev,
        attachments: prev.attachments.map((a) =>
          a.localId === localId ? { ...a, status: "error", error: msg } : a,
        ),
      }));
    });
}

function extractClipboardFiles(dt: DataTransfer): File[] {
  const files: File[] = [];
  if (dt.files && dt.files.length > 0) {
    for (let i = 0; i < dt.files.length; i += 1) {
      const f = dt.files[i];
      if (f) files.push(f);
    }
  }
  return files;
}

function applyPastedUserMessage({
  ta,
  pastedMessage,
  draftRef,
  onDraftChange,
  uploadFiles,
  onToast,
  L,
}: {
  ta: HTMLTextAreaElement;
  pastedMessage: NonNullable<ReturnType<typeof resolvePastedUserMessage>>;
  draftRef: MutableRefObject<TopicDraft>;
  onDraftChange: (next: TopicDraft | ((prev: TopicDraft) => TopicDraft)) => void;
  uploadFiles: (files: File[]) => void;
  onToast: (msg: string) => void;
  L: (zh: string, en: string) => string;
}) {
  if (pastedMessage.content) {
    const start = ta.selectionStart ?? draftRef.current.text.length;
    const end = ta.selectionEnd ?? start;
    const inserted = pastedMessage.content;
    onDraftChange((prev) => ({
      ...prev,
      text: `${prev.text.slice(0, start)}${inserted}${prev.text.slice(end)}`,
    }));
    const nextCaret = start + inserted.length;
    window.setTimeout(() => {
      ta.focus();
      ta.setSelectionRange(nextCaret, nextCaret);
    }, 0);
  }

  void fetchAttachmentsAsFiles(pastedMessage.attachments, api.fetchAttachment).then(
    ({ files: restoredFiles, fallbackPaths }) => {
      if (restoredFiles.length > 0) uploadFiles(restoredFiles);
      if (fallbackPaths.length > 0) {
        onToast(
          L("部分原附件已不存在，未能还原", "Some original attachments are no longer available"),
        );
      }
    },
  );
}

export function useMobileComposerAttachments({
  topicId,
  draftRef,
  onDraftChange,
  onToast,
}: {
  topicId: string;
  draftRef: MutableRefObject<TopicDraft>;
  onDraftChange: (next: TopicDraft | ((prev: TopicDraft) => TopicDraft)) => void;
  onToast: (msg: string) => void;
}) {
  const { L } = useI18n();

  const getUploadRoom = useCallback(() => {
    const room = Math.max(0, MAX_ATTACHMENTS_PER_MSG - draftRef.current.attachments.length);
    if (room <= 0) {
      onToast(
        L(
          `单条消息最多附加 ${MAX_ATTACHMENTS_PER_MSG} 个文件`,
          `Up to ${MAX_ATTACHMENTS_PER_MSG} attachments per message`,
        ),
      );
    }
    return room;
  }, [draftRef, onToast, L]);

  const uploadFiles = useCallback(
    (files: File[]) => {
      if (files.length === 0) return;
      const room = getUploadRoom();
      if (!room) return;
      const isRelayOnly = relayClient.isRelayOnlyMode();
      const maxBytes = getAttachmentUploadLimitBytes(isRelayOnly);
      for (const file of files.slice(0, room)) {
        if (file.size > maxBytes) {
          onToast(formatAttachmentOversizeMessage(file.name, isRelayOnly));
          continue;
        }
        uploadSingleAttachment(file, topicId, onDraftChange, onToast, L);
      }
    },
    [topicId, getUploadRoom, onDraftChange, onToast, L],
  );

  const handleFileInputChange = (e: ChangeEvent<HTMLInputElement>) => {
    const picked = e.target.files ? Array.from(e.target.files) : [];
    if (picked.length > 0) uploadFiles(picked);
    e.target.value = "";
  };

  const handlePaste = (e: ClipboardEvent<HTMLTextAreaElement>) => {
    const dt = e.clipboardData;
    if (!dt) return;
    const files = extractClipboardFiles(dt);
    if (files.length > 0) {
      e.preventDefault();
      uploadFiles(files);
      return;
    }

    const plain = dt.getData("text/plain");
    const pastedMessage = plain ? resolvePastedUserMessage(plain) : null;
    if (!pastedMessage) return;

    e.preventDefault();
    applyPastedUserMessage({
      ta: e.currentTarget,
      pastedMessage,
      draftRef,
      onDraftChange,
      uploadFiles,
      onToast,
      L,
    });
  };

  const removeDraftAttachment = (att: DraftAttachment) => {
    if (att.status === "uploading") removedWhileUploading.add(att);
    if (att.previewUrl?.startsWith("blob:")) URL.revokeObjectURL(att.previewUrl);
    if (att.server?.id) void api.deleteAttachment(att.server.id, topicId).catch(() => {});
    onDraftChange((prev) => ({
      ...prev,
      attachments: prev.attachments.filter((a) => a.localId !== att.localId),
    }));
  };

  return { getUploadRoom, uploadFiles, handleFileInputChange, handlePaste, removeDraftAttachment };
}

export function buildEffortMetaMap(
  readyAgents: Agent[],
  harnesses: DetectedHarness[],
): Map<string, ReturnType<typeof resolveAgentEffortMeta>> {
  const map = new Map<string, ReturnType<typeof resolveAgentEffortMeta>>();
  for (const a of readyAgents) {
    map.set(a.id, resolveAgentEffortMeta(a, harnesses));
  }
  return map;
}
