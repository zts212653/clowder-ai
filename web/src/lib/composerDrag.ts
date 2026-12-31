import type { LocalPathInsertInput } from "./composerHighlight.ts";
import {
  canUseWindowsWebViewFileDrop,
  dispatchWindowsWebViewFileDrop,
  readDesktopDroppedFile,
  supportsDesktopFileDrop,
  type DesktopDroppedPathItem,
} from "./desktopBridge.ts";
import { relayClient } from "./relayClient.ts";

export const CLOWDER_FILE_REF_MIME = "application/x-clowder-file-ref";

export interface ComposerHandle {
  replaceText: (text: string) => void;
  addFiles: (files: File[], hostId?: string) => void;
  insertLocalPaths: (items: readonly (string | LocalPathInsertInput)[]) => void;
  insertInlineTokens: (tokens: readonly string[]) => void;
  focus: () => void;
}

/**
 * Reads dropped local desktop files via the authenticated desktop bridge so they can
 * be uploaded as attachments instead of inserting paths the agents cannot reach.
 */
export async function loadDroppedFiles(
  items: readonly DesktopDroppedPathItem[],
): Promise<{ files: File[]; skippedDirs: number; failedCount: number }> {
  const files: File[] = [];
  let skippedDirs = 0;
  let failedCount = 0;
  for (const item of items) {
    if (item.isDir) {
      skippedDirs += 1;
      continue;
    }
    const f = await readDesktopDroppedFile(item);
    if (f) files.push(f);
    else failedCount += 1;
  }
  return { files, skippedDirs, failedCount };
}

export function uploadDroppedItems(
  items: readonly DesktopDroppedPathItem[],
  composer: ComposerHandle | null,
  setNotice: (msg: string) => void,
  L: (zh: string, en: string) => string,
  options?: { isStale?: () => boolean },
): void {
  const originHostId = relayClient.getActiveHostId();
  void loadDroppedFiles(items).then(({ files, skippedDirs, failedCount }) => {
    // Discard drop if user switched hosts or topics while reading local files from disk.
    if (relayClient.getActiveHostId() !== originHostId || options?.isStale?.()) return;
    if (skippedDirs > 0) {
      setNotice(
        relayClient.isRemoteMode()
          ? L(
              "跨设备暂不支持直接上传整个文件夹，请拖入具体图片或文件",
              "Uploading folders across devices isn't supported yet — drop individual images or files instead",
            )
          : L(
              "当前对话暂不支持直接发送整个文件夹，请拖入具体图片或文件",
              "Sending folders isn't supported in this chat — drop individual images or files instead",
            ),
      );
    } else if (failedCount > 0 && files.length === 0) {
      setNotice(
        L(
          "无法读取拖入的文件，请重新拖入，或点击回形针选择",
          "Failed to read dropped file — drop it again, or click the paperclip button to select it",
        ),
      );
    }
    if (files.length > 0) composer?.addFiles(files, originHostId);
    window.requestAnimationFrame(() => composer?.focus());
  });
}

/**
 * Applies a desktop drop: local-topic agents on this computer get the path, while remote hosts,
 * cross-machine chats (friends/groups), and transient files (macOS screenshot thumbnails) upload
 * the file bytes as real attachments.
 */
export function applyDesktopDroppedItems(
  items: readonly DesktopDroppedPathItem[],
  composer: ComposerHandle | null,
  setNotice: (msg: string) => void,
  L: (zh: string, en: string) => string,
  options?: { forceUpload?: boolean; isStale?: () => boolean },
): void {
  const forceUpload = relayClient.isRemoteMode() || Boolean(options?.forceUpload);
  const needsUpload = (item: DesktopDroppedPathItem) => forceUpload || Boolean(item.transient);
  const uploads = items.filter(needsUpload);
  const paths = items.filter((item) => !needsUpload(item));
  if (paths.length > 0) {
    composer?.insertLocalPaths(paths);
    window.requestAnimationFrame(() => composer?.focus());
  }
  if (uploads.length > 0) uploadDroppedItems(uploads, composer, setNotice, L, { isStale: options?.isStale });
}

export function extractDroppedFiles(dt: DataTransfer): {
  files: File[];
  rawFiles: File[];
  skippedDirs: number;
} {
  const files: File[] = [];
  const rawFiles: File[] = [];
  let skippedDirs = 0;

  if (dt.items && dt.items.length > 0) {
    for (let i = 0; i < dt.items.length; i++) {
      const item = dt.items[i];
      if (item.kind !== "file") continue;
      const f = item.getAsFile();
      if (f) rawFiles.push(f);
      const entry = (
        item as DataTransferItem & { webkitGetAsEntry?: () => { isDirectory?: boolean } | null }
      ).webkitGetAsEntry?.();
      if (entry?.isDirectory) {
        skippedDirs++;
        continue;
      }
      if (f) files.push(f);
    }
    return { files, rawFiles, skippedDirs };
  }

  for (let i = 0; i < dt.files.length; i++) {
    const f = dt.files[i];
    if (f) {
      rawFiles.push(f);
      files.push(f);
    }
  }
  return { files, rawFiles, skippedDirs };
}

export function handleComposerFileDrop({
  dataTransfer, clientX, clientY, target, targetId, composer, setNotice, L, forceUpload,
}: {
  dataTransfer: DataTransfer;
  clientX: number;
  clientY: number;
  target: "chat" | "draft";
  targetId?: string;
  composer: ComposerHandle | null;
  setNotice: (msg: string) => void;
  L: (zh: string, en: string) => string;
  forceUpload?: boolean;
}): void {
  // Capture File objects synchronously before the browser clears DataTransfer after drop returns.
  const { files, rawFiles, skippedDirs } = extractDroppedFiles(dataTransfer);
  const originHostId = relayClient.getActiveHostId();
  const isRemote = relayClient.isRemoteMode();
  const shouldUploadDirectly = isRemote || Boolean(forceUpload);
  const applyFallback = () => {
    if (relayClient.getActiveHostId() !== originHostId) return;
    if (skippedDirs > 0) {
      setNotice(
        shouldUploadDirectly
          ? isRemote
            ? L("跨设备暂不支持直接上传整个文件夹，请拖入具体图片或文件", "Uploading folders across devices isn't supported yet — drop individual images or files instead")
            : L("当前对话暂不支持直接发送整个文件夹，请拖入具体图片或文件", "Sending folders isn't supported in this chat — drop individual images or files instead")
          : L("浏览器无法读取拖入的文件夹路径，请复制文件夹后粘贴，或使用桌面端直接拖入", "Browser cannot read dropped folder paths — copy and paste the folder path, or drag it in the desktop app"),
      );
    }
    if (files.length > 0) composer?.addFiles(files, originHostId);
  };

  if (!supportsDesktopFileDrop()) {
    applyFallback();
    return;
  }
  if (!canUseWindowsWebViewFileDrop()) return; // macOS / Linux native drop calls window._wails.handlePlatformFileDrop.
  if (shouldUploadDirectly || !dispatchWindowsWebViewFileDrop({ rawFiles, clientX, clientY, target, targetId, fallback: applyFallback })) {
    applyFallback();
  }
}
