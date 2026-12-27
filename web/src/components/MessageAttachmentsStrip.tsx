import { Check, Copy, Download, Heart } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  api,
  groupsApi,
  parseGroupFileAttachmentUrl,
  stickersApi,
  type Attachment,
} from "../lib/api";
import { downloadFileFromHref } from "../lib/desktopDownload";
import { useI18n } from "../lib/i18n";
import {
  copyImageUrlToClipboard,
  getAttachmentCopyText,
  rememberCopiedUserMessage,
  writeTextToClipboard,
} from "../lib/messageCopy";
import { relayClient } from "../lib/relayClient";
import { toast } from "../lib/toast";
import { useFileActions } from "../ui/FileContextMenu";
import { FileTypeIcon } from "../ui/FileTypeIcon";
import { RelayImage } from "../ui/RelayImage";
import { WorkingIndicator } from "../ui/WorkingIndicator";

export function formatAttSize(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

function useAttachmentCopyFeedback() {
  const [copiedAttId, setCopiedAttId] = useState<string | null>(null);
  const attCopyTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (attCopyTimerRef.current !== null) {
        window.clearTimeout(attCopyTimerRef.current);
      }
    };
  }, []);

  const flashAttachmentCopied = useCallback((attId: string) => {
    setCopiedAttId(attId);
    if (attCopyTimerRef.current !== null) {
      window.clearTimeout(attCopyTimerRef.current);
    }
    attCopyTimerRef.current = window.setTimeout(() => {
      setCopiedAttId((curr) => (curr === attId ? null : curr));
    }, 1200);
  }, []);

  const handleCopyImageAttachment = useCallback(
    async (att: Attachment) => {
      let copied = false;
      if (att.url) {
        try {
          copied = await copyImageUrlToClipboard(att.url, api.fetchAttachment);
        } catch {
          copied = false;
        }
      }
      if (!copied) {
        const fallbackText = getAttachmentCopyText(att);
        copied = await writeTextToClipboard(fallbackText);
        if (copied) {
          rememberCopiedUserMessage(fallbackText, "", [att]);
        }
      }
      if (copied) {
        flashAttachmentCopied(att.id);
      }
    },
    [flashAttachmentCopied],
  );

  const handleCopyFileAttachment = useCallback(
    async (att: Attachment) => {
      const copied = await writeTextToClipboard(getAttachmentCopyText(att));
      if (copied) {
        flashAttachmentCopied(att.id);
      }
    },
    [flashAttachmentCopied],
  );

  return { copiedAttId, handleCopyImageAttachment, handleCopyFileAttachment };
}

function UserAttachmentImages({
  imgAtts,
  copiedAttId,
  onOpenLightbox,
  onCopyImage,
}: {
  imgAtts: Attachment[];
  copiedAttId: string | null;
  onOpenLightbox: (img: { src: string; alt?: string; fileRef?: string }) => void;
  onCopyImage: (att: Attachment) => Promise<void>;
}) {
  const { L } = useI18n();
  const fileActions = useFileActions();
  const [savedIds, setSavedIds] = useState<Record<string, boolean>>({});
  const [savingId, setSavingId] = useState<string | null>(null);
  if (imgAtts.length === 0) return null;

  const handleSaveSticker = async (a: Attachment) => {
    if (!a.url || savingId === a.id) return;
    setSavingId(a.id);
    try {
      const res = await stickersApi.saveStickerFromAttachment(a.url, a.name);
      setSavedIds((prev) => ({ ...prev, [a.id]: true }));
      toast.success(
        res.duplicate
          ? L("该表情已经在收藏里了", "Already in your favorite stickers")
          : L("已添加到收藏表情", "Added to favorite stickers"),
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : L("收藏表情失败", "Failed to save sticker"));
    } finally {
      setSavingId((curr) => (curr === a.id ? null : curr));
    }
  };

  return (
    <div className={`msg-att-imgs${imgAtts.length === 1 ? " is-single" : ""}`}>
      {imgAtts.map((a) => {
        const isAttCopied = copiedAttId === a.id;
        const isSaved = Boolean(savedIds[a.id]);
        const isSticker = Boolean(a.isSticker);
        return (
          <div key={a.id} className={`msg-att-img-wrap${isSticker ? " is-sticker" : ""}`}>
            <button
              type="button"
              className={`msg-att-img-btn${isSticker ? " is-sticker" : ""}`}
              title={isSticker ? a.name : `${a.name} (${formatAttSize(a.size)})`}
              onClick={() => onOpenLightbox({ src: a.url!, alt: a.name, fileRef: a.path })}
              onContextMenu={(e) => {
                if (!a.path || !fileActions) return;
                const downloadHref = a.url
                  ? `${a.url}${a.url.includes("?") ? "&" : "?"}download=1`
                  : undefined;
                fileActions.openContextMenu(e, {
                  fileRef: a.path,
                  label: a.name,
                  imageSrc: a.url,
                  downloadUrl: downloadHref,
                  onOpenLightbox: () =>
                    onOpenLightbox({ src: a.url!, alt: a.name, fileRef: a.path }),
                });
              }}
            >
              <RelayImage src={a.url} alt={a.name} loading="lazy" />
            </button>
            <div className={`msg-att-img-acts${isAttCopied || isSaved ? " is-visible" : ""}`}>
              <button
                type="button"
                className={`msg-att-img-act msg-att-img-fav${isSaved ? " is-saved" : ""}`}
                disabled={savingId === a.id}
                title={
                  isSaved
                    ? L("已添加到收藏表情", "Saved to favorite stickers")
                    : L("添加到收藏表情", "Add to favorite stickers")
                }
                aria-label={
                  isSaved
                    ? L("已添加到收藏表情", "Saved to favorite stickers")
                    : L("添加到收藏表情", "Add to favorite stickers")
                }
                onClick={(e) => {
                  e.stopPropagation();
                  void handleSaveSticker(a);
                }}
              >
                <Heart size={12.5} fill={isSaved ? "currentColor" : "none"} />
              </button>
              <button
                type="button"
                className={`msg-att-img-act msg-att-img-copy${isAttCopied ? " is-copied" : ""}`}
                title={
                  isAttCopied
                    ? L("已复制图片", "Image copied")
                    : L(`复制图片 ${a.name}`, `Copy image ${a.name}`)
                }
                aria-label={
                  isAttCopied
                    ? L("已复制图片", "Image copied")
                    : L(`复制图片 ${a.name}`, `Copy image ${a.name}`)
                }
                onClick={(e) => {
                  e.stopPropagation();
                  void onCopyImage(a);
                }}
              >
                {isAttCopied ? <Check size={12.5} /> : <Copy size={12.5} />}
              </button>
            </div>
          </div>
        );
      })}
    </div>
  );
}

function UserAttachmentFiles({
  fileAtts,
  copiedAttId,
  onOpenFile,
  onCopyFile,
}: {
  fileAtts: Attachment[];
  copiedAttId: string | null;
  onOpenFile: (fileRef: string) => void;
  onCopyFile: (att: Attachment) => Promise<void>;
}) {
  const { L } = useI18n();
  const fileActions = useFileActions();
  const [openingId, setOpeningId] = useState<string | null>(null);
  const materializedPathsRef = useRef<Map<string, string>>(new Map());
  if (fileAtts.length === 0) return null;

  const openGroupAttachment = async (att: Attachment, groupFile: { groupId: string; fileId: string }) => {
    if (relayClient.isRemoteMode()) {
      if (att.url) onOpenFile(att.url);
      return;
    }
    const cached = materializedPathsRef.current.get(att.id);
    if (cached) {
      onOpenFile(cached);
      return;
    }
    if (openingId === att.id) return;
    setOpeningId(att.id);
    try {
      const mat = await groupsApi.materializeGroupFile(groupFile.groupId, groupFile.fileId);
      if (mat.path) {
        materializedPathsRef.current.set(att.id, mat.path);
        onOpenFile(mat.path);
      } else {
        toast.error(L("该附件暂无法在猫咖内预览，请点击下载", "Preview unavailable; try downloading"));
      }
    } catch (err) {
      toast.error(
        err instanceof Error && err.message.trim()
          ? err.message.trim()
          : L("拉取附件失败，请稍后重试", "Failed to load attachment"),
      );
    } finally {
      setOpeningId((curr) => (curr === att.id ? null : curr));
    }
  };

  return (
    <div className="msg-att-files">
      {fileAtts.map((a) => {
        const isRemote = relayClient.isRemoteMode();
        const parsedGroupFile = parseGroupFileAttachmentUrl(a.url);
        const groupFile = isRemote ? parsedGroupFile : (!a.path ? parsedGroupFile : null);
        const resolvedPath = isRemote && parsedGroupFile ? undefined : (a.path || materializedPathsRef.current.get(a.id));
        const canOpenInViewer = Boolean(resolvedPath || groupFile);
        const isOpening = openingId === a.id;
        const isAttCopied = copiedAttId === a.id;
        const downloadHref = a.url
          ? `${a.url}${a.url.includes("?") ? "&" : "?"}download=1`
          : undefined;
        const copyLabel = isAttCopied
          ? L("已复制路径", "Path copied")
          : resolvedPath
            ? L("复制文件路径", "Copy file path")
            : L("复制文件名", "Copy file name");
        const chipInner = (
          <>
            {isOpening ? (
              <WorkingIndicator size={12} tone="inherit" />
            ) : (
              <FileTypeIcon name={a.name} size={13.5} className="msg-att-chip-ico" />
            )}
            <span className="msg-att-chip-name">{a.name}</span>
            <span className="msg-att-chip-meta">
              {a.lines && a.lines > 0 ? L(`${a.lines} 行`, `${a.lines} lines`) : formatAttSize(a.size)}
            </span>
          </>
        );
        return (
          <div
            key={a.id}
            className="msg-att-chip"
            onContextMenu={(e) => {
              if (!resolvedPath || !fileActions) return;
              fileActions.openContextMenu(e, {
                fileRef: resolvedPath,
                label: a.name,
                downloadUrl: downloadHref,
              });
            }}
          >
            {canOpenInViewer ? (
              <button
                type="button"
                className="msg-att-chip-main"
                disabled={isOpening}
                aria-busy={isOpening || undefined}
                title={
                  resolvedPath
                    ? L(`点击预览 ${a.name}（右键更多操作）`, `Preview ${a.name} (right-click for more)`)
                    : L(`点击在猫咖内安全预览 ${a.name}`, `Preview ${a.name} inside Clowder`)
                }
                onClick={() => {
                  if (resolvedPath) {
                    onOpenFile(resolvedPath);
                  } else if (groupFile) {
                    void openGroupAttachment(a, groupFile);
                  }
                }}
              >
                {chipInner}
              </button>
            ) : downloadHref ? (
              <a
                href={downloadHref}
                download={a.name}
                className="msg-att-chip-main"
                title={L(`点击下载 ${a.name}`, `Download ${a.name}`)}
                onClick={(e) => {
                  if (relayClient.isRemoteMode() && downloadHref.startsWith("/api/v1/")) {
                    e.preventDefault();
                    void downloadFileFromHref(downloadHref, a.name);
                  }
                }}
              >
                {chipInner}
              </a>
            ) : (
              <span className="msg-att-chip-main" title={`${a.name} (${formatAttSize(a.size)})`}>
                {chipInner}
              </span>
            )}
            <button
              type="button"
              className={`msg-att-chip-copy${isAttCopied ? " is-copied" : ""}`}
              title={copyLabel}
              aria-label={copyLabel}
              onClick={() => void onCopyFile(a)}
            >
              {isAttCopied ? <Check size={12} /> : <Copy size={12} />}
            </button>
            {downloadHref && (
              <a
                href={downloadHref}
                download={a.name}
                className="msg-att-chip-dl"
                title={L("下载文件", "Download file")}
                onClick={(e) => {
                  if (relayClient.isRemoteMode() && downloadHref.startsWith("/api/v1/")) {
                    e.preventDefault();
                    void downloadFileFromHref(downloadHref, a.name);
                  }
                }}
              >
                <Download size={12} />
              </a>
            )}
          </div>
        );
      })}
    </div>
  );
}

export function MessageAttachmentsStrip({
  attachments,
  onOpenFile,
  onOpenLightbox,
  className,
}: {
  attachments: Attachment[];
  onOpenFile: (fileRef: string) => void;
  onOpenLightbox: (img: { src: string; alt?: string; fileRef?: string }) => void;
  className?: string;
}) {
  const { copiedAttId, handleCopyImageAttachment, handleCopyFileAttachment } =
    useAttachmentCopyFeedback();
  if (attachments.length === 0) return null;
  const imgAtts = attachments.filter((a) => a.isImage && a.url);
  const fileAtts = attachments.filter((a) => !a.isImage || !a.url);
  const content = (
    <>
      <UserAttachmentImages
        imgAtts={imgAtts}
        copiedAttId={copiedAttId}
        onOpenLightbox={onOpenLightbox}
        onCopyImage={handleCopyImageAttachment}
      />
      <UserAttachmentFiles
        fileAtts={fileAtts}
        copiedAttId={copiedAttId}
        onOpenFile={onOpenFile}
        onCopyFile={handleCopyFileAttachment}
      />
    </>
  );
  return className ? <div className={className}>{content}</div> : content;
}
