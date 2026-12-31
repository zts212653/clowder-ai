import { useCallback, useEffect, useRef, type MutableRefObject, type RefObject } from "react";
import { api, type Attachment } from "../../lib/api";
import { topicFileRawUrl } from "../../lib/api/workspace";
import {
  formatInlineTokensInsertText,
  type LocalPathInsertInput,
} from "../../lib/composerHighlight";
import {
  mergeRestoredDraft,
  registerDraftInserters,
  type DraftAttachment,
  type TopicDraft,
} from "../../lib/draftStore";
import { normalizeLocalPathInput } from "../../lib/localFileBlocks";
import {
  appendQuoteBlockToDraftText,
  formatQuoteBlockAppendText,
} from "../../lib/selectionQuote";
import {
  formatAttachmentOversizeMessage,
  getAttachmentUploadLimitBytes,
} from "../../lib/fileRef";
import { useI18n } from "../../lib/i18n";
import { extractPastedLoopLinks } from "../../lib/loopLink";
import { fetchAttachmentsAsFiles, resolvePastedUserMessage } from "../../lib/messageCopy";
import { relayClient } from "../../lib/relayClient";
import { extractPastedTopicLinks } from "../../lib/topicLink";
import type { RichComposerHandle } from "./RichComposerInput";
import {
  LONG_PASTE_CHAR_THRESHOLD,
  LONG_PASTE_LINE_THRESHOLD,
  MAX_ATTACHMENTS_PER_MSG,
  makeLocalId,
  normalizePastedFile,
} from "./composerUtils";

interface UseComposerAttachmentsArgs {
  draftKey: string;
  topicId?: string;
  uploadFilesOnly?: boolean;
  draftRef: MutableRefObject<TopicDraft>;
  isFocusedRef: MutableRefObject<boolean>;
  editorRef: RefObject<RichComposerHandle | null>;
  fileInputRef: RefObject<HTMLInputElement | null>;
  onDraftChange: (next: TopicDraft | ((prev: TopicDraft) => TopicDraft)) => void;
  onSetSendError: (msg: string) => void;
  onClearNotice?: () => void;
}

function enqueueSingleAttachment({
  rawFile,
  pastedText,
  topicId,
  targetHostId,
  onDraftChange,
  L,
}: {
  rawFile: File;
  pastedText?: string;
  topicId?: string;
  targetHostId: string;
  onDraftChange: UseComposerAttachmentsArgs["onDraftChange"];
  L: (zh: string, en: string) => string;
}) {
  const file = pastedText ? rawFile : normalizePastedFile(rawFile);
  const localId = makeLocalId();
  const isImage = file.type.startsWith("image/");
  const isText = Boolean(pastedText) || file.type.startsWith("text/");
  const lines = pastedText ? pastedText.split(/\r?\n/).length : undefined;

  const isRelayOnly = targetHostId !== "" && relayClient.isRelayOnlyMode(targetHostId);
  if (file.size > getAttachmentUploadLimitBytes(isRelayOnly)) {
    onDraftChange((prev) => ({
      ...prev,
      attachments: [
        ...prev.attachments,
        {
          localId,
          name: file.name || L("文件", "File"),
          size: file.size,
          mimeType: file.type || "application/octet-stream",
          isImage,
          isText,
          lines,
          status: "error",
          error: formatAttachmentOversizeMessage(file.name, isRelayOnly),
          pastedText,
        },
      ],
    }));
    return;
  }

  const localPreviewUrl = isImage ? URL.createObjectURL(file) : undefined;
  onDraftChange((prev) => ({
    ...prev,
    attachments: [
      ...prev.attachments,
      {
        localId,
        name: file.name || L("文件", "File"),
        size: file.size,
        mimeType: file.type || "application/octet-stream",
        isImage,
        isText,
        lines,
        status: "uploading",
        previewUrl: localPreviewUrl,
        pastedText,
      },
    ],
  }));

  void api
    .uploadAttachment(file, topicId, targetHostId)
    .then((serverAtt) => {
      const nextPreviewUrl = serverAtt.isImage ? serverAtt.url : undefined;
      if (localPreviewUrl) URL.revokeObjectURL(localPreviewUrl);
      onDraftChange((prev) => ({
        ...prev,
        attachments: prev.attachments.map((item) => {
          if (item.localId !== localId) return item;
          return {
            ...item,
            name: serverAtt.name,
            size: serverAtt.size,
            mimeType: serverAtt.mimeType,
            isImage: Boolean(serverAtt.isImage),
            isText: Boolean(serverAtt.isText),
            lines: serverAtt.lines || item.lines,
            status: "ready",
            previewUrl: nextPreviewUrl,
            server: serverAtt,
          };
        }),
      }));
    })
    .catch((e) => {
      const msg = e instanceof Error ? e.message : String(e);
      onDraftChange((prev) => ({
        ...prev,
        attachments: prev.attachments.map((item) =>
          item.localId === localId ? { ...item, status: "error", error: msg } : item,
        ),
      }));
    });
}

function collectClipboardFiles(dt: DataTransfer): { files: File[]; hasFileItems: boolean } {
  const files: File[] = [];
  if (dt.files && dt.files.length > 0) {
    for (let i = 0; i < dt.files.length; i++) {
      const f = dt.files[i];
      if (f) files.push(f);
    }
  } else if (dt.items && dt.items.length > 0) {
    for (let i = 0; i < dt.items.length; i++) {
      if (dt.items[i].kind === "file") {
        const f = dt.items[i].getAsFile();
        if (f) files.push(f);
      }
    }
  }
  const hasFileItems =
    files.length > 0 ||
    Array.from(dt.items ?? []).some((item) => item.kind === "file") ||
    Array.from(dt.types ?? []).includes("Files");
  return { files, hasFileItems };
}

function handlePlainClipboardText({
  e,
  plain,
  explicitRange,
  uploadFilesOnly,
  editorRef,
  pasteCounterRef,
  onDraftChange,
  onSetSendError,
  enqueueFiles,
  insertLocalPathsAtRange,
  insertInlineTokensAtRange,
  L,
}: {
  e?: React.ClipboardEvent<HTMLDivElement>;
  plain: string;
  explicitRange?: { start: number; end: number };
  uploadFilesOnly: boolean;
  editorRef: RefObject<RichComposerHandle | null>;
  pasteCounterRef: MutableRefObject<number>;
  onDraftChange: UseComposerAttachmentsArgs["onDraftChange"];
  onSetSendError: (msg: string) => void;
  enqueueFiles: (files: File[], pastedTextMap?: Map<File, string>) => void;
  insertLocalPathsAtRange: (
    items: readonly (string | LocalPathInsertInput)[],
    explicitRange?: { start: number; end: number },
  ) => void;
  insertInlineTokensAtRange: (
    tokens: readonly string[],
    explicitRange?: { start: number; end: number },
  ) => void;
  L: (zh: string, en: string) => string;
}): boolean {
  const pastedMessage = resolvePastedUserMessage(plain);
  if (pastedMessage) {
    e?.preventDefault();
    const savedSel = explicitRange ?? editorRef.current?.getSelection();
    if (pastedMessage.content) {
      if (editorRef.current) {
        editorRef.current.insertTextAtSelection(pastedMessage.content, savedSel);
      } else {
        onDraftChange((prev) => ({
          ...prev,
          text: prev.text ? `${prev.text}${pastedMessage.content}` : pastedMessage.content,
        }));
      }
    }
    void fetchAttachmentsAsFiles(pastedMessage.attachments, api.fetchAttachment).then(
      ({ files, fallbackPaths }) => {
        if (files.length > 0) enqueueFiles(files);
        if (fallbackPaths.length > 0) {
          if (uploadFilesOnly || relayClient.isRemoteMode()) {
            onSetSendError(
              L("部分原附件已不存在，未能还原", "Some original attachments are no longer available"),
            );
          } else {
            insertLocalPathsAtRange(fallbackPaths);
          }
        }
      },
    );
    return true;
  }

  const pastedTopicLinks = extractPastedTopicLinks(plain);
  if (pastedTopicLinks && pastedTopicLinks.length > 0) {
    e?.preventDefault();
    insertInlineTokensAtRange(pastedTopicLinks, explicitRange ?? editorRef.current?.getSelection());
    return true;
  }

  const pastedLoopLinks = extractPastedLoopLinks(plain);
  if (pastedLoopLinks && pastedLoopLinks.length > 0) {
    e?.preventDefault();
    insertInlineTokensAtRange(pastedLoopLinks, explicitRange ?? editorRef.current?.getSelection());
    return true;
  }

  const lineCount = plain.split(/\r?\n/).length;
  if (lineCount >= LONG_PASTE_LINE_THRESHOLD || plain.length >= LONG_PASTE_CHAR_THRESHOLD) {
    e?.preventDefault();
    pasteCounterRef.current += 1;
    const f = new File([plain], `pasted-${pasteCounterRef.current}.txt`, { type: "text/plain" });
    enqueueFiles([f], new Map<File, string>([[f, plain]]));
    return true;
  }
  return false;
}

function resolveComposerInsertRange(
  cur: string,
  editor: RichComposerHandle | null,
  isFocused: boolean,
  explicitRange?: { start: number; end: number },
): { start: number; end: number } {
  if (explicitRange) {
    const start = Math.max(0, Math.min(explicitRange.start, cur.length));
    return { start, end: Math.max(start, Math.min(explicitRange.end, cur.length)) };
  }
  if (editor) {
    const liveSel = editor.getSelection();
    if (isFocused || liveSel.start > 0 || liveSel.end > 0 || cur.length === 0) {
      const start = Math.max(0, Math.min(liveSel.start, cur.length));
      return { start, end: Math.max(start, Math.min(liveSel.end, cur.length)) };
    }
  }
  return { start: cur.length, end: cur.length };
}

function useComposerTextInserters({
  draftKey,
  uploadFilesOnly = false,
  draftRef,
  isFocusedRef,
  editorRef,
  fileInputRef,
  onDraftChange,
  onSetSendError,
  onClearNotice,
  enqueueLocalPaths,
}: Pick<
  UseComposerAttachmentsArgs,
  | "draftKey"
  | "uploadFilesOnly"
  | "draftRef"
  | "isFocusedRef"
  | "editorRef"
  | "fileInputRef"
  | "onDraftChange"
  | "onSetSendError"
  | "onClearNotice"
> & {
  enqueueLocalPaths: (items: readonly (string | LocalPathInsertInput)[]) => void;
}) {
  const pickingFilesRef = useRef(false);

  const insertFormattedAtRange = useCallback(
    (
      buildInserted: (beforeText: string, afterText: string) => string,
      explicitRange?: { start: number; end: number },
    ) => {
      onSetSendError("");
      onClearNotice?.();
      const cur = draftRef.current.text;
      const { start, end } = resolveComposerInsertRange(
        cur,
        editorRef.current,
        isFocusedRef.current,
        explicitRange,
      );
      const inserted = buildInserted(cur.slice(0, start), cur.slice(end));
      if (!inserted) return;
      if (editorRef.current) {
        editorRef.current.insertTextAtSelection(inserted, { start, end });
      } else {
        onDraftChange((prev) => ({
          ...prev,
          text: `${prev.text.slice(0, start)}${inserted}${prev.text.slice(end)}`,
        }));
      }
    },
    [draftRef, isFocusedRef, editorRef, onSetSendError, onClearNotice, onDraftChange],
  );

  const insertInlineTokensAtRange = useCallback(
    (tokens: readonly string[], explicitRange?: { start: number; end: number }) => {
      if (tokens.length === 0) return;
      insertFormattedAtRange(
        (before, after) => formatInlineTokensInsertText(tokens, before, after),
        explicitRange,
      );
    },
    [insertFormattedAtRange],
  );

  const insertLocalPathsAtRange = useCallback(
    (
      items: readonly (string | LocalPathInsertInput)[],
      _explicitRange?: { start: number; end: number },
    ) => {
      if (items.length === 0) return;
      enqueueLocalPaths(items);
    },
    [enqueueLocalPaths],
  );

  const insertQuoteBlock = useCallback(
    (quoteBlock: string) => {
      if (!quoteBlock) return;
      onSetSendError("");
      onClearNotice?.();
      const cur = draftRef.current.text;
      const inserted = formatQuoteBlockAppendText(cur, quoteBlock);
      if (!inserted) return;
      if (editorRef.current) {
        editorRef.current.insertTextAtSelection(inserted, { start: cur.length, end: cur.length });
      } else {
        onDraftChange((prev) => ({
          ...prev,
          text: appendQuoteBlockToDraftText(prev.text, quoteBlock),
        }));
      }
    },
    [draftRef, editorRef, onSetSendError, onClearNotice, onDraftChange],
  );

  useEffect(
    () =>
      registerDraftInserters(draftKey, {
        inlineTokens: (tokens) => insertInlineTokensAtRange(tokens),
        quoteBlock: insertQuoteBlock,
        focus: () => editorRef.current?.focus(),
      }),
    [draftKey, insertInlineTokensAtRange, insertQuoteBlock, editorRef],
  );

  const handlePickFilesClick = useCallback(() => {
    if (relayClient.isRemoteMode() || uploadFilesOnly) {
      // Trigger browser file picker synchronously inside the user gesture so WKWebView/Safari
      // never blocks the dialog and selected local files upload as real attachments.
      fileInputRef.current?.click();
      return;
    }
    if (pickingFilesRef.current) return;
    pickingFilesRef.current = true;
    void api
      .pickFiles()
      .then((res) => {
        if (res.paths && res.paths.length > 0) enqueueLocalPaths(res.paths);
        else if (!res.canceled && res.unsupported) fileInputRef.current?.click();
      })
      .catch(() => fileInputRef.current?.click())
      .finally(() => {
        pickingFilesRef.current = false;
      });
  }, [uploadFilesOnly, enqueueLocalPaths, fileInputRef]);

  return { insertInlineTokensAtRange, insertLocalPathsAtRange, handlePickFilesClick };
}

function useComposerAttachmentMutations({
  topicId,
  boundHostIdRef,
  editorRef,
  onDraftChange,
}: Pick<UseComposerAttachmentsArgs, "topicId" | "editorRef" | "onDraftChange"> & {
  boundHostIdRef: React.RefObject<string>;
}) {
  const removeAttachment = useCallback(
    (att: DraftAttachment) => {
      if (att.previewUrl?.startsWith("blob:")) URL.revokeObjectURL(att.previewUrl);
      onDraftChange((prev) => ({
        ...prev,
        attachments: prev.attachments.filter((x) => x.localId !== att.localId),
      }));
      if (att.server?.id && !att.preserveOnRemove) {
        void api.deleteAttachment(att.server.id, topicId, boundHostIdRef.current).catch(() => {});
      }
    },
    [onDraftChange, topicId, boundHostIdRef],
  );

  const expandPastedAttachment = useCallback(
    (att: DraftAttachment) => {
      if (!att.pastedText) return;
      const textToInsert = att.pastedText;
      onDraftChange((prev) => {
        const sep = prev.text && !prev.text.endsWith("\n") ? "\n" : "";
        return {
          ...prev,
          text: `${prev.text}${sep}${textToInsert}`,
          attachments: prev.attachments.filter((x) => x.localId !== att.localId),
        };
      });
      if (att.server?.id && !att.preserveOnRemove) {
        void api.deleteAttachment(att.server.id, topicId, boundHostIdRef.current).catch(() => {});
      }
      editorRef.current?.focus();
    },
    [onDraftChange, topicId, boundHostIdRef, editorRef],
  );

  const handleRecallDraft = useCallback(
    (recalled: { content: string; attachments?: Attachment[]; quote?: TopicDraft["quote"] }) => {
      const restoredAtts: DraftAttachment[] = (recalled.attachments ?? []).map((att) => ({
        localId: makeLocalId(),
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
      onDraftChange((prev) =>
        mergeRestoredDraft(prev, {
          text: recalled.content,
          attachments: restoredAtts,
          ...(recalled.quote ? { quote: recalled.quote } : {}),
        }),
      );
      window.setTimeout(() => editorRef.current?.focus(), 0);
    },
    [onDraftChange, editorRef],
  );

  return { removeAttachment, expandPastedAttachment, handleRecallDraft };
}

export function useComposerAttachments(args: UseComposerAttachmentsArgs) {
  const {
    topicId,
    uploadFilesOnly = false,
    draftRef,
    editorRef,
    onDraftChange,
    onSetSendError,
    onClearNotice,
  } = args;
  const { L } = useI18n();
  const pasteCounterRef = useRef(0);
  const boundHostIdRef = useRef(relayClient.getActiveHostId());

  const enqueueFiles = useCallback(
    (rawFiles: File[], pastedTextMap?: Map<File, string>, explicitHostId?: string) => {
      if (rawFiles.length === 0) return;
      const targetHostId = explicitHostId ?? boundHostIdRef.current;
      onSetSendError("");
      onClearNotice?.();
      const room = Math.max(0, MAX_ATTACHMENTS_PER_MSG - draftRef.current.attachments.length);
      if (room === 0) {
        onSetSendError(
          L(
            `单条消息最多附加 ${MAX_ATTACHMENTS_PER_MSG} 个文件`,
            `Up to ${MAX_ATTACHMENTS_PER_MSG} files per message`,
          ),
        );
        return;
      }
      if (rawFiles.length > room) {
        onSetSendError(
          L(
            `已截取前 ${room} 个文件（单条消息上限 ${MAX_ATTACHMENTS_PER_MSG} 个）`,
            `Kept first ${room} files (limit ${MAX_ATTACHMENTS_PER_MSG} per message)`,
          ),
        );
      }
      for (const rawFile of rawFiles.slice(0, room)) {
        enqueueSingleAttachment({
          rawFile,
          pastedText: pastedTextMap?.get(rawFile),
          topicId,
          targetHostId,
          onDraftChange,
          L,
        });
      }
    },
    [topicId, draftRef, onDraftChange, onSetSendError, onClearNotice, L],
  );

  const enqueueLocalPaths = useCallback(
    (rawItems: readonly (string | LocalPathInsertInput)[]) => {
      if (rawItems.length === 0) return;
      const normalized = rawItems
        .map((it) => normalizeLocalPathInput(it))
        .filter((it): it is NonNullable<typeof it> => it !== null);
      if (normalized.length === 0) return;
      onSetSendError("");
      onClearNotice?.();
      const existingPaths = new Set(
        draftRef.current.attachments.map((a) => a.localPath?.path).filter(Boolean),
      );
      const unique = normalized.filter((it) => {
        if (existingPaths.has(it.path)) return false;
        existingPaths.add(it.path);
        return true;
      });
      if (unique.length === 0) return;
      const room = Math.max(0, MAX_ATTACHMENTS_PER_MSG - draftRef.current.attachments.length);
      if (room === 0) {
        onSetSendError(
          L(
            `单条消息最多附加 ${MAX_ATTACHMENTS_PER_MSG} 个文件`,
            `Up to ${MAX_ATTACHMENTS_PER_MSG} files per message`,
          ),
        );
        return;
      }
      if (unique.length > room) {
        onSetSendError(
          L(
            `已截取前 ${room} 个文件（单条消息上限 ${MAX_ATTACHMENTS_PER_MSG} 个）`,
            `Kept first ${room} files (limit ${MAX_ATTACHMENTS_PER_MSG} per message)`,
          ),
        );
      }
      const nextEntries: DraftAttachment[] = unique.slice(0, room).map((it) => ({
        localId: makeLocalId(),
        name: it.name,
        size: it.size ?? 0,
        mimeType: it.isImage ? "image/*" : "application/octet-stream",
        isImage: it.isImage,
        isText: false,
        status: "ready",
        previewUrl:
          it.isImage && topicId && !relayClient.isRemoteMode()
            ? topicFileRawUrl(topicId, it.path)
            : undefined,
        localPath: { path: it.path, ...(it.isDir ? { isDir: true } : {}) },
      }));
      onDraftChange((prev) => ({
        ...prev,
        attachments: [...prev.attachments, ...nextEntries],
      }));
    },
    [topicId, draftRef, onDraftChange, onSetSendError, onClearNotice, L],
  );

  const inserters = useComposerTextInserters({ ...args, enqueueLocalPaths });
  const mutations = useComposerAttachmentMutations({ ...args, boundHostIdRef });

  const handlePasteClipboardPayload = (
    payload: { files?: readonly File[]; hasFileItems?: boolean; plain?: string },
    opts?: {
      event?: React.ClipboardEvent<HTMLDivElement>;
      explicitRange?: { start: number; end: number };
    },
  ): boolean => {
    const files = payload.files ? Array.from(payload.files) : [];
    const hasFileItems = Boolean(payload.hasFileItems || files.length > 0);
    const plain = payload.plain ?? "";

    if (hasFileItems) {
      opts?.event?.preventDefault();
      const savedSel = opts?.explicitRange ?? editorRef.current?.getSelection();
      const fallbackToFilesOrText = () => {
        if (files.length > 0) {
          enqueueFiles(files);
          return;
        }
        if (plain) {
          editorRef.current?.insertTextAtSelection(plain.replace(/\r\n/g, "\n"), savedSel);
        }
      };
      if (relayClient.isRemoteMode() || uploadFilesOnly) {
        fallbackToFilesOrText();
        return true;
      }
      void api
        .readClipboardPaths()
        .then((res) => {
          if (res.paths && res.paths.length > 0) {
            inserters.insertLocalPathsAtRange(res.paths, savedSel);
            return;
          }
          fallbackToFilesOrText();
        })
        .catch(fallbackToFilesOrText);
      return true;
    }

    if (plain) {
      return handlePlainClipboardText({
        e: opts?.event,
        plain,
        explicitRange: opts?.explicitRange,
        uploadFilesOnly,
        editorRef,
        pasteCounterRef,
        onDraftChange,
        onSetSendError,
        enqueueFiles,
        insertLocalPathsAtRange: inserters.insertLocalPathsAtRange,
        insertInlineTokensAtRange: inserters.insertInlineTokensAtRange,
        L,
      });
    }
    return false;
  };

  const handlePasteFilesOrLongText = (e: React.ClipboardEvent<HTMLDivElement>): boolean => {
    const dt = e.clipboardData;
    if (!dt) return false;
    const { files, hasFileItems } = collectClipboardFiles(dt);
    const plain = dt.getData("text/plain");
    return handlePasteClipboardPayload({ files, hasFileItems, plain }, { event: e });
  };

  return {
    enqueueFiles,
    ...inserters,
    ...mutations,
    handlePasteFilesOrLongText,
    handlePasteClipboardPayload,
  };
}
