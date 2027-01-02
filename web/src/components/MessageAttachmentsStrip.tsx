import { Check, Copy, Download, Heart } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  api,
  groupsApi,
  parseGroupFileAttachmentUrl,
  stickersApi,
  type Attachment,
} from "../lib/api";
import { topicFileRawUrl } from "../lib/api/workspace";
import { downloadFileFromHref } from "../lib/desktopDownload";
import { useI18n } from "../lib/i18n";
import { formatFileExtLabel, type LocalFileBlockItem } from "../lib/localFileBlocks";
import {
  copyImageUrlToClipboard,
  getAttachmentCopyText,
  rememberCopiedUserMessage,
  writeTextToClipboard,
} from "../lib/messageCopy";
import { relayClient } from "../lib/relayClient";
import { appendImageWidthParam } from "../lib/topicImages";
import { toast } from "../lib/toast";
import { isThemePackageFileName } from "../lib/themeTryOn";
import { useFileActions } from "../ui/FileContextMenu";
import { FileTypeBadge } from "../ui/FileTypeIcon";
import { RelayImage } from "../ui/RelayImage";
import { ThemeAttachmentCard } from "./ThemeAttachmentCard";
import "./MessageAttachmentsStrip.css";

export function formatAttSize(n: number): string {
  if (n < 1024) return `${n} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  return `${(n / (1024 * 1024)).toFixed(1)} MB`;
}

interface ImageDisplayItem {
  key: string;
  name: string;
  src: string;
  fileRef?: string;
  size?: number;
  isSticker?: boolean;
  canSaveSticker?: boolean;
  attachment?: Attachment;
  localPath?: string;
}

interface FileCardItem {
  key: string;
  name: string;
  isDir?: boolean;
  metaText: string;
  resolvedPath?: string;
  groupFile?: { groupId: string; fileId: string } | null;
  downloadHref?: string;
  copyText: string;
  attachment?: Attachment;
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

  const handleCopyImageItem = useCallback(
    async (item: ImageDisplayItem) => {
      let copied = false;
      if (item.src) {
        try {
          copied = await copyImageUrlToClipboard(item.src, api.fetchAttachment);
        } catch {
          copied = false;
        }
      }
      if (!copied) {
        const fallbackText = item.attachment
          ? getAttachmentCopyText(item.attachment)
          : item.fileRef || item.name;
        copied = await writeTextToClipboard(fallbackText);
        if (copied && item.attachment) {
          rememberCopiedUserMessage(fallbackText, "", [item.attachment]);
        }
      }
      if (copied) {
        flashAttachmentCopied(item.key);
      }
    },
    [flashAttachmentCopied],
  );

  const handleCopyText = useCallback(
    async (key: string, text: string) => {
      const copied = await writeTextToClipboard(text);
      if (copied) {
        flashAttachmentCopied(key);
      }
    },
    [flashAttachmentCopied],
  );

  return { copiedAttId, handleCopyImageItem, handleCopyText };
}

function UserAttachmentImages({
  images,
  align,
  copiedAttId,
  onOpenLightbox,
  onCopyImage,
  onLocalImageError,
}: {
  images: ImageDisplayItem[];
  align: "left" | "right";
  copiedAttId: string | null;
  onOpenLightbox: (img: { src: string; alt?: string; fileRef?: string }) => void;
  onCopyImage: (item: ImageDisplayItem) => Promise<void>;
  onLocalImageError: (path: string) => void;
}) {
  const { L } = useI18n();
  const fileActions = useFileActions();
  const [savedIds, setSavedIds] = useState<Record<string, boolean>>({});
  const [savingId, setSavingId] = useState<string | null>(null);
  if (images.length === 0) return null;

  const handleSaveSticker = async (item: ImageDisplayItem) => {
    if (!item.src || savingId === item.key) return;
    setSavingId(item.key);
    try {
      const res = await stickersApi.saveStickerFromAttachment(item.src, item.name);
      setSavedIds((prev) => ({ ...prev, [item.key]: true }));
      toast.success(
        res.duplicate
          ? L("该表情已经在收藏里了", "Already in your favorite stickers")
          : L("已添加到收藏表情", "Added to favorite stickers"),
      );
    } catch (err) {
      toast.error(err instanceof Error ? err.message : L("收藏表情失败", "Failed to save sticker"));
    } finally {
      setSavingId((curr) => (curr === item.key ? null : curr));
    }
  };

  return (
    <div
      className={`msg-att-imgs${images.length === 1 ? " is-single" : ""}${align === "right" ? " is-right" : ""}`}
    >
      {images.map((item) => {
        const isAttCopied = copiedAttId === item.key;
        const isSaved = Boolean(savedIds[item.key]);
        const isSticker = Boolean(item.isSticker);
        const title = isSticker
          ? item.name
          : item.size && item.size > 0
            ? `${item.name} (${formatAttSize(item.size)})`
            : item.fileRef || item.name;
        return (
          <div key={item.key} className={`msg-att-img-wrap${isSticker ? " is-sticker" : ""}`}>
            <button
              type="button"
              className={`msg-att-img-btn${isSticker ? " is-sticker" : ""}`}
              title={title}
              onClick={() => onOpenLightbox({ src: item.src, alt: item.name, fileRef: item.fileRef })}
              onContextMenu={(e) => {
                if (!item.fileRef || !fileActions) return;
                const downloadHref = item.attachment?.url
                  ? `${item.attachment.url}${item.attachment.url.includes("?") ? "&" : "?"}download=1`
                  : undefined;
                fileActions.openContextMenu(e, {
                  fileRef: item.fileRef,
                  label: item.name,
                  imageSrc: item.src,
                  downloadUrl: downloadHref,
                  onOpenLightbox: () =>
                    onOpenLightbox({ src: item.src, alt: item.name, fileRef: item.fileRef }),
                });
              }}
            >
              <RelayImage
                src={isSticker ? item.src : appendImageWidthParam(item.src, images.length === 1 ? 1280 : 640)}
                alt={item.name}
                loading="lazy"
                onError={item.localPath ? () => onLocalImageError(item.localPath!) : undefined}
              />
            </button>
            <div className={`msg-att-img-acts${isAttCopied || isSaved ? " is-visible" : ""}`}>
              {item.canSaveSticker && (
                <button
                  type="button"
                  className={`msg-att-img-act msg-att-img-fav${isSaved ? " is-saved" : ""}`}
                  disabled={savingId === item.key}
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
                    void handleSaveSticker(item);
                  }}
                >
                  <Heart size={12.5} fill={isSaved ? "currentColor" : "none"} />
                </button>
              )}
              <button
                type="button"
                className={`msg-att-img-act msg-att-img-copy${isAttCopied ? " is-copied" : ""}`}
                title={
                  isAttCopied
                    ? L("已复制图片", "Image copied")
                    : L(`复制图片 ${item.name}`, `Copy image ${item.name}`)
                }
                aria-label={
                  isAttCopied
                    ? L("已复制图片", "Image copied")
                    : L(`复制图片 ${item.name}`, `Copy image ${item.name}`)
                }
                onClick={(e) => {
                  e.stopPropagation();
                  void onCopyImage(item);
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
  cards,
  align,
  copiedAttId,
  onOpenFile,
  onCopyText,
}: {
  cards: FileCardItem[];
  align: "left" | "right";
  copiedAttId: string | null;
  onOpenFile: (fileRef: string) => void;
  onCopyText: (key: string, text: string) => Promise<void>;
}) {
  const { L } = useI18n();
  const fileActions = useFileActions();
  const [openingId, setOpeningId] = useState<string | null>(null);
  const materializedPathsRef = useRef<Map<string, string>>(new Map());
  if (cards.length === 0) return null;

  const openGroupAttachment = async (
    card: FileCardItem,
    groupFile: { groupId: string; fileId: string },
  ) => {
    if (relayClient.isRemoteMode()) {
      if (card.attachment?.url) onOpenFile(card.attachment.url);
      return;
    }
    const cached = materializedPathsRef.current.get(card.key);
    if (cached) {
      onOpenFile(cached);
      return;
    }
    if (openingId === card.key) return;
    setOpeningId(card.key);
    try {
      const mat = await groupsApi.materializeGroupFile(groupFile.groupId, groupFile.fileId);
      if (mat.path) {
        materializedPathsRef.current.set(card.key, mat.path);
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
      setOpeningId((curr) => (curr === card.key ? null : curr));
    }
  };

  return (
    <div className={`msg-att-files${align === "right" ? " is-right" : ""}`}>
      {cards.map((card) => {
        const resolvedPath = card.resolvedPath || materializedPathsRef.current.get(card.key);
        const canOpenInViewer = Boolean(resolvedPath || card.groupFile);
        const isOpening = openingId === card.key;
        const isAttCopied = copiedAttId === card.key;
        const copyLabel = isAttCopied
          ? L("已复制路径", "Path copied")
          : resolvedPath
            ? L("复制文件路径", "Copy file path")
            : L("复制文件名", "Copy file name");
        const inner = (
          <>
            <FileTypeBadge name={card.name} isDir={card.isDir} size="md" loading={isOpening} />
            <span className="msg-att-card-info">
              <span className="msg-att-card-name">{card.name}</span>
              <span className="msg-att-card-meta">{card.metaText}</span>
            </span>
          </>
        );
        const cardNode = (
          <div
            key={card.key}
            className="msg-att-card"
            onContextMenu={(e) => {
              if (!resolvedPath || !fileActions) return;
              fileActions.openContextMenu(e, {
                fileRef: resolvedPath,
                label: card.name,
                isDir: card.isDir,
                downloadUrl: card.downloadHref,
              });
            }}
          >
            {canOpenInViewer ? (
              <button
                type="button"
                className="msg-att-card-main"
                disabled={isOpening}
                aria-busy={isOpening || undefined}
                title={
                  resolvedPath
                    ? L(`点击预览 ${card.name}（右键更多操作）`, `Preview ${card.name} (right-click for more)`)
                    : L(`点击在猫咖内安全预览 ${card.name}`, `Preview ${card.name} inside Clowder`)
                }
                onClick={() => {
                  if (resolvedPath) {
                    onOpenFile(resolvedPath);
                  } else if (card.groupFile) {
                    void openGroupAttachment(card, card.groupFile);
                  }
                }}
              >
                {inner}
              </button>
            ) : card.downloadHref ? (
              <a
                href={card.downloadHref}
                download={card.name}
                className="msg-att-card-main"
                title={L(`点击下载 ${card.name}`, `Download ${card.name}`)}
                onClick={(e) => {
                  if (relayClient.isRemoteMode() && card.downloadHref!.startsWith("/api/v1/")) {
                    e.preventDefault();
                    void downloadFileFromHref(card.downloadHref!, card.name);
                  }
                }}
              >
                {inner}
              </a>
            ) : (
              <span className="msg-att-card-main" title={`${card.name} (${card.metaText})`}>
                {inner}
              </span>
            )}
            <div className={`msg-att-card-acts${isAttCopied ? " is-visible" : ""}`}>
              <button
                type="button"
                className={`msg-att-card-act${isAttCopied ? " is-copied" : ""}`}
                title={copyLabel}
                aria-label={copyLabel}
                onClick={(e) => {
                  e.stopPropagation();
                  void onCopyText(card.key, card.copyText);
                }}
              >
                {isAttCopied ? <Check size={13} /> : <Copy size={13} />}
              </button>
              {card.downloadHref && (
                <a
                  href={card.downloadHref}
                  download={card.name}
                  className="msg-att-card-act"
                  title={L("下载文件", "Download file")}
                  aria-label={L("下载文件", "Download file")}
                  onClick={(e) => {
                    e.stopPropagation();
                    if (relayClient.isRemoteMode() && card.downloadHref!.startsWith("/api/v1/")) {
                      e.preventDefault();
                      void downloadFileFromHref(card.downloadHref!, card.name);
                    }
                  }}
                >
                  <Download size={13} />
                </a>
              )}
            </div>
          </div>
        );
        const themeSourceUrl = card.attachment?.url?.trim();
        if (themeSourceUrl && themeSourceUrl.startsWith("/api/v1/") && isThemePackageFileName(card.name)) {
          return (
            <ThemeAttachmentCard
              key={card.key}
              sourceUrl={themeSourceUrl}
              fileName={card.name}
              downloadHref={card.downloadHref}
              sizeLabel={formatAttSize(card.attachment?.size ?? 0)}
              fallback={cardNode}
            />
          );
        }
        return cardNode;
      })}
    </div>
  );
}

export function MessageAttachmentsStrip({
  attachments,
  localFiles = [],
  topicId,
  align = "left",
  onOpenFile,
  onOpenLightbox,
  className,
}: {
  attachments: Attachment[];
  localFiles?: readonly LocalFileBlockItem[];
  topicId?: string;
  align?: "left" | "right";
  onOpenFile: (fileRef: string) => void;
  onOpenLightbox: (img: { src: string; alt?: string; fileRef?: string }) => void;
  className?: string;
}) {
  const { L } = useI18n();
  const { copiedAttId, handleCopyImageItem, handleCopyText } = useAttachmentCopyFeedback();
  const [failedLocalImgs, setFailedLocalImgs] = useState<Record<string, true>>({});

  if (attachments.length === 0 && localFiles.length === 0) return null;

  const isRemote = relayClient.isRemoteMode();
  const markLocalImgFailed = (path: string) => {
    setFailedLocalImgs((prev) => (prev[path] ? prev : { ...prev, [path]: true }));
  };

  const images: ImageDisplayItem[] = [];
  const cards: FileCardItem[] = [];

  for (const a of attachments) {
    if (a.isImage && a.url) {
      images.push({
        key: a.id,
        name: a.name,
        src: a.url,
        fileRef: a.path || undefined,
        size: a.size,
        isSticker: Boolean(a.isSticker),
        canSaveSticker: true,
        attachment: a,
      });
      continue;
    }
    const parsedGroupFile = parseGroupFileAttachmentUrl(a.url);
    const groupFile = isRemote ? parsedGroupFile : (!a.path ? parsedGroupFile : null);
    const resolvedPath = isRemote && parsedGroupFile ? undefined : a.path || undefined;
    const downloadHref = a.url
      ? `${a.url}${a.url.includes("?") ? "&" : "?"}download=1`
      : undefined;
    const extLabel = formatFileExtLabel(a.name);
    const sizePart =
      a.lines && a.lines > 0 ? L(`${a.lines} 行`, `${a.lines} lines`) : formatAttSize(a.size);
    const metaText = parsedGroupFile
      ? `${extLabel} · ${sizePart} · ${L("已加密", "Encrypted")}`
      : `${extLabel} · ${sizePart}`;
    cards.push({
      key: a.id,
      name: a.name,
      metaText,
      resolvedPath,
      groupFile,
      downloadHref,
      copyText: getAttachmentCopyText(a),
      attachment: a,
    });
  }

  for (const f of localFiles) {
    const canPreviewLocalImage =
      f.isImage && Boolean(topicId) && !isRemote && !failedLocalImgs[f.path];
    if (canPreviewLocalImage && topicId) {
      images.push({
        key: `local:${f.path}`,
        name: f.name,
        src: topicFileRawUrl(topicId, f.path),
        fileRef: f.path,
        size: f.size,
        canSaveSticker: false,
        localPath: f.path,
      });
      continue;
    }
    const extLabel = formatFileExtLabel(f.name, f.isDir);
    const parts = [extLabel];
    if (f.size && f.size > 0) parts.push(formatAttSize(f.size));
    parts.push(L("本机", "Local"));
    cards.push({
      key: `local:${f.path}`,
      name: f.name,
      isDir: f.isDir,
      metaText: parts.join(" · "),
      resolvedPath: f.path,
      copyText: f.path,
    });
  }

  const content = (
    <>
      <UserAttachmentImages
        images={images}
        align={align}
        copiedAttId={copiedAttId}
        onOpenLightbox={onOpenLightbox}
        onCopyImage={handleCopyImageItem}
        onLocalImageError={markLocalImgFailed}
      />
      <UserAttachmentFiles
        cards={cards}
        align={align}
        copiedAttId={copiedAttId}
        onOpenFile={onOpenFile}
        onCopyText={handleCopyText}
      />
    </>
  );
  return className ? <div className={className}>{content}</div> : content;
}
