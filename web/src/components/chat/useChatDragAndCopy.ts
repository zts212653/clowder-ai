import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type DragEvent,
  type MutableRefObject,
  type RefObject,
} from "react";
import { api, type Message } from "../../lib/api";
import { subscribeDesktopFilesDropped, supportsDesktopFileDrop } from "../../lib/desktopBridge";
import {
  insertDraftInlineTokens,
  insertDraftQuoteBlock,
  updateTopicDraft,
} from "../../lib/draftStore";
import { useI18n } from "../../lib/i18n";
import { extractStandaloneLocalFileRefs } from "../../lib/localFileBlocks";
import {
  copyUserMessageToClipboard,
  fetchAttachmentsAsFiles,
  writeTextToClipboard,
} from "../../lib/messageCopy";
import { relayClient } from "../../lib/relayClient";
import {
  CLOWDER_FILE_REF_MIME,
  applyDesktopDroppedItems,
  handleComposerFileDrop,
  type ComposerHandle,
} from "../../lib/composerDrag";

function detectDragMode(dt: DataTransfer): "none" | "files" | "ref" {
  const types = Array.from(dt.types);
  if (types.includes(CLOWDER_FILE_REF_MIME)) return "ref";
  if (types.includes("Files")) return "files";
  return "none";
}

function useChatCopyAndReuse(
  topicIdRef: MutableRefObject<string>,
  composerRef: RefObject<ComposerHandle | null>,
  uploadFilesOnly: boolean,
) {
  const [copiedMsgId, setCopiedMsgId] = useState<string | null>(null);
  const copyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  const handleFillComposer = useCallback(
    (text: string) => {
      updateTopicDraft(topicIdRef.current, (prev) => {
        const curr = prev.text;
        const next =
          curr && !curr.endsWith("\n") && !curr.endsWith(" ")
            ? `${curr}\n${text}`
            : `${curr}${text}`;
        return { ...prev, text: next };
      });
    },
    [topicIdRef],
  );

  const handleQuoteFile = useCallback(
    (refText: string) => {
      const handledLive = insertDraftInlineTokens(topicIdRef.current, [refText]);
      if (!handledLive) {
        window.requestAnimationFrame(() => {
          composerRef.current?.focus();
        });
      }
    },
    [topicIdRef, composerRef],
  );

  const handleQuoteBlock = useCallback(
    (quoteBlock: string) => {
      const handledLive = insertDraftQuoteBlock(topicIdRef.current, quoteBlock);
      if (!handledLive) {
        window.requestAnimationFrame(() => {
          composerRef.current?.focus();
        });
      }
    },
    [topicIdRef, composerRef],
  );

  const flashCopiedMsg = useCallback((msgId: string) => {
    setCopiedMsgId(msgId);
    if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    copyTimerRef.current = window.setTimeout(() => {
      setCopiedMsgId((curr) => (curr === msgId ? null : curr));
    }, 1200);
  }, []);

  const handleCopyContent = useCallback(
    (msgId: string, text: string) => {
      void writeTextToClipboard(text).then((ok) => {
        if (ok) flashCopiedMsg(msgId);
      });
    },
    [flashCopiedMsg],
  );

  const handleCopyUserMessage = useCallback(
    (m: Message) => {
      void copyUserMessageToClipboard(m.content, m.attachments, {
        fetcher: api.fetchAttachment,
      }).then((ok) => {
        if (ok) flashCopiedMsg(m.id);
      });
    },
    [flashCopiedMsg],
  );

  const handleReuseUserMessage = useCallback(
    (m: Message) => {
      const canExtractLocal = !uploadFilesOnly && !relayClient.isRemoteMode();
      const extracted = canExtractLocal
        ? extractStandaloneLocalFileRefs(m.content)
        : { remainingContent: m.content, localFiles: [] };
      if (extracted.remainingContent.trim()) {
        handleFillComposer(extracted.remainingContent);
      }
      if (extracted.localFiles.length > 0) {
        composerRef.current?.insertLocalPaths(extracted.localFiles);
      }
      const atts = m.attachments ?? [];
      if (atts.length > 0) {
        const originTopicId = topicIdRef.current;
        void fetchAttachmentsAsFiles(atts, api.fetchAttachment).then(({ files, fallbackPaths }) => {
          if (topicIdRef.current !== originTopicId) return;
          if (files.length > 0) composerRef.current?.addFiles(files);
          if (fallbackPaths.length > 0 && !uploadFilesOnly && !relayClient.isRemoteMode()) {
            composerRef.current?.insertLocalPaths(fallbackPaths);
          }
          composerRef.current?.focus();
        });
      } else {
        composerRef.current?.focus();
      }
    },
    [topicIdRef, handleFillComposer, composerRef, uploadFilesOnly],
  );

  return {
    copiedMsgId,
    handleFillComposer,
    handleQuoteFile,
    handleQuoteBlock,
    handleCopyContent,
    handleCopyUserMessage,
    handleReuseUserMessage,
  };
}

function useChatFileDrag(
  topicId: string,
  topicIdRef: MutableRefObject<string>,
  composerRef: RefObject<ComposerHandle | null>,
  handleQuoteFile: (refText: string) => void,
  uploadFilesOnly: boolean,
  dropTargetId: string,
) {
  const { L } = useI18n();
  const [dragMode, setDragMode] = useState<"none" | "files" | "ref">("none");
  const [dropNotice, setDropNotice] = useState("");
  const dragDepthRef = useRef(0);

  useEffect(() => {
    setDropNotice("");
    setDragMode("none");
    dragDepthRef.current = 0;
  }, [topicId]);

  useEffect(() => {
    if (!supportsDesktopFileDrop()) return;
    return subscribeDesktopFilesDropped((ev) => {
      if (ev.target && ev.target !== "chat") return;
      if (ev.targetId !== dropTargetId) return;
      if (ev.items.length === 0) return;
      const originTopicId = topicIdRef.current;
      dragDepthRef.current = 0;
      setDragMode("none");
      setDropNotice("");
      applyDesktopDroppedItems(ev.items, composerRef.current, setDropNotice, L, {
        forceUpload: uploadFilesOnly,
        isStale: () => topicIdRef.current !== originTopicId,
      });
    });
  }, [topicIdRef, composerRef, uploadFilesOnly, dropTargetId, L]);

  const dragHandlers = {
    onDragEnter: (e: DragEvent<HTMLElement>) => {
      const mode = detectDragMode(e.dataTransfer);
      if (mode === "none") return;
      e.preventDefault();
      dragDepthRef.current += 1;
      setDragMode(mode);
    },
    onDragOver: (e: DragEvent<HTMLElement>) => {
      const mode = detectDragMode(e.dataTransfer);
      if (mode === "none") return;
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
    },
    onDragLeave: (e: DragEvent<HTMLElement>) => {
      const mode = detectDragMode(e.dataTransfer);
      if (mode === "none") return;
      dragDepthRef.current = Math.max(0, dragDepthRef.current - 1);
      if (dragDepthRef.current === 0) setDragMode("none");
    },
    onDrop: (e: DragEvent<HTMLElement>) => {
      const mode = detectDragMode(e.dataTransfer);
      if (mode === "none") return;
      e.preventDefault();
      dragDepthRef.current = 0;
      setDragMode("none");
      if (mode === "ref") {
        const refText = e.dataTransfer.getData(CLOWDER_FILE_REF_MIME);
        if (refText) handleQuoteFile(refText);
        return;
      }
      handleComposerFileDrop({
        dataTransfer: e.dataTransfer,
        clientX: e.clientX,
        clientY: e.clientY,
        target: "chat",
        targetId: dropTargetId,
        composer: composerRef.current,
        setNotice: setDropNotice,
        L,
        forceUpload: uploadFilesOnly,
      });
    },
  };

  return { dragMode, dropNotice, setDropNotice, dragHandlers };
}

export function useChatDragAndCopy({
  topicId,
  topicIdRef,
  composerRef,
  uploadFilesOnly = false,
  dropTargetId,
}: {
  topicId: string;
  topicIdRef: MutableRefObject<string>;
  composerRef: RefObject<ComposerHandle | null>;
  uploadFilesOnly?: boolean;
  dropTargetId: string;
}) {
  const copyState = useChatCopyAndReuse(topicIdRef, composerRef, uploadFilesOnly);
  const dragState = useChatFileDrag(
    topicId,
    topicIdRef,
    composerRef,
    copyState.handleQuoteFile,
    uploadFilesOnly,
    dropTargetId,
  );
  return { ...dragState, ...copyState };
}
