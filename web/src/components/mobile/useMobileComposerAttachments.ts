import { useCallback, type ChangeEvent, type ClipboardEvent, type MutableRefObject } from "react";
import { api, ApiError, type Agent, type DetectedHarness } from "../../lib/api";
import type { DraftAttachment, TopicDraft } from "../../lib/draftStore";
import {
  classifyFileRefMediaKind,
  formatAttachmentOversizeMessage,
  getAttachmentUploadLimitBytes,
  MAX_ATTACHMENTS_PER_MSG,
} from "../../lib/fileRef";
import { forgetVideoDraft, recoverVideoDraft, saveVideoDraft } from "../../lib/videoDraftCache";
import { flushPersistedDrafts } from "../../lib/draftStore";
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
const retryFiles = new WeakMap<DraftAttachment, File>();

async function checkVideoReceipt(draft: DraftAttachment, L: (zh: string, en: string) => string) {
  if (!draft.relayVideo) return;
  const { hostId, topicId } = draft.relayVideo;
  const receipt = await api.getDraftUploadReceipt(topicId, draft.localId, hostId).catch(() => {
    throw new Error(L(
      "未能确认主机是否收到视频。请检查连接和主机版本后重试。",
      "Could not confirm the upload. Check the connection and host version before retrying.",
    ));
  });
  if (receipt === undefined) return;
  const att = receipt?.attachment;
  if (receipt?.draftUploadId !== draft.localId || !att?.id || att.size !== draft.size ||
      att.url !== `/api/v1/topics/${encodeURIComponent(topicId)}/attachments/${encodeURIComponent(att.id)}`) {
    throw new Error(L("无法核对视频回执", "Could not verify the upload receipt"));
  }
  return att;
}

function uploadSingleAttachment(
  file: File | undefined,
  topicId: string,
  onDraftChange: (next: TopicDraft | ((prev: TopicDraft) => TopicDraft)) => void,
  onToast: (msg: string) => void,
  L: (zh: string, en: string) => string,
  retry?: DraftAttachment,
  recorded = false,
) {
  const hostId = relayClient.getActiveHostId();
  let placeholder: DraftAttachment;
  if (retry) {
    if (!hostId || retry.status !== "error" || retry.relayVideo?.hostId !== hostId ||
        retry.relayVideo.topicId !== topicId) return;
    placeholder = { ...retry, status: "uploading", error: undefined };
    // The draft store applies updates synchronously. Consume this error exactly once.
    let claimed = false;
    onDraftChange((prev) => {
      if (!prev.attachments.includes(retry)) return prev;
      claimed = true;
      return { ...prev, attachments: prev.attachments.map((a) => a === retry ? placeholder : a) };
    });
    if (!claimed) return;
  } else {
    if (!file) return;
    const video = file.type.startsWith("video/") || classifyFileRefMediaKind(file.name) === "video";
    if (video && !file.size) {
      onToast(L("收到的视频文件为空，请重新选择或重拍。", "The video file is empty. Select it again or record a new one."));
      return;
    }
    placeholder = createUploadPlaceholder(file, makeLocalAttachmentId());
    if (video && hostId && topicId?.trim()) {
      placeholder.relayVideo = { hostId, topicId };
    }
    onDraftChange((prev) => ({ ...prev, attachments: [...prev.attachments, placeholder] }));
    if (placeholder.relayVideo) {
      flushPersistedDrafts();
      if (recorded && file.size <= getAttachmentUploadLimitBytes(true)) void saveVideoDraft(placeholder, file);
    }
  }

  async function upload() {
    if (retry) {
      const att = await checkVideoReceipt(retry, L);
      if (att) return att;
      if (removedWhileUploading.has(placeholder)) return;
    }
    if (!file && retry) {
      file = await recoverVideoDraft(retry);
      if (removedWhileUploading.has(placeholder)) return;
    }
    if (!file) throw new Error(L(
      "主机暂未收到视频，当前页面也找不到原片。请先查看相册，移除此项后重新选择或重拍。",
      "No video on the host or this page. Check your gallery, then remove this item and select or record it again.",
    ));
    try {
      return await api.uploadAttachment(file, topicId, hostId, placeholder.relayVideo ? placeholder.localId : undefined);
    } catch (err) {
      // A delayed first upload can finish between the receipt check and our retry.
      if (retry && err instanceof ApiError && err.status === 409) {
        const att = await checkVideoReceipt(retry, L);
        if (att) return att;
      }
      throw err;
    }
  }

  void upload()
    .then((serverAtt) => {
      if (!serverAtt) return;
      if (placeholder.relayVideo) forgetVideoDraft(placeholder);
      if (removedWhileUploading.has(placeholder)) {
        void api.deleteAttachment(serverAtt.id, topicId, hostId).catch(() => {});
        return;
      }
      onDraftChange((prev) => ({
        ...prev,
        attachments: prev.attachments.map((a) =>
          a === placeholder
            ? {
                ...a,
                name: serverAtt.name,
                size: serverAtt.size,
                mimeType: serverAtt.mimeType,
                isImage: Boolean(serverAtt.isImage),
                isText: Boolean(serverAtt.isText),
                lines: serverAtt.lines,
                status: "ready",
                relayVideo: undefined,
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
      const failed: DraftAttachment = { ...placeholder, status: "error", error: msg };
      if (failed.relayVideo && file) retryFiles.set(failed, file);
      onToast(msg);
      onDraftChange((prev) => ({
        ...prev,
        attachments: prev.attachments.map((a) => a === placeholder ? failed : a),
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
    (files: File[], recorded = false) => {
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
        uploadSingleAttachment(file, topicId, onDraftChange, onToast, L, undefined, recorded);
      }
    },
    [topicId, getUploadRoom, onDraftChange, onToast, L],
  );

  const handleFileInputChange = (e: ChangeEvent<HTMLInputElement>) => {
    const picked = e.target.files ? Array.from(e.target.files) : [];
    const recorded = e.target.accept === "video/*" && e.target.hasAttribute("capture");
    if (picked.length > 0) {
      uploadFiles(picked, recorded);
    } else if (recorded) {
      onToast(L("页面未收到视频。如果已经录完，请查看相册或重拍。", "No video returned. If you finished recording, check your gallery or record again."));
    }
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

  const retryDraftAttachment = (att: DraftAttachment) => {
    uploadSingleAttachment(retryFiles.get(att), topicId, onDraftChange, onToast, L, att);
  };

  const removeDraftAttachment = (att: DraftAttachment) => {
    if (att.status === "uploading") removedWhileUploading.add(att);
    if (att.relayVideo) {
      forgetVideoDraft(att);
      const { hostId, topicId: originalTopic } = att.relayVideo;
      if (att.status === "error" && originalTopic === topicId && hostId === relayClient.getActiveHostId()) {
        void checkVideoReceipt(att, L).then(saved =>
          saved && api.deleteAttachment(saved.id, topicId, hostId),
        ).catch(() => {});
      }
    }
    if (att.previewUrl?.startsWith("blob:")) URL.revokeObjectURL(att.previewUrl);
    if (att.server?.id) void api.deleteAttachment(att.server.id, topicId).catch(() => {});
    onDraftChange((prev) => ({
      ...prev,
      attachments: prev.attachments.filter((a) => a.localId !== att.localId),
    }));
  };

  return { getUploadRoom, uploadFiles, handleFileInputChange, handlePaste, removeDraftAttachment, retryDraftAttachment };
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
