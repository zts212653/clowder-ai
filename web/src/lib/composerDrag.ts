import type { LocalPathInsertInput } from "./composerHighlight.ts";

export const CLOWDER_FILE_REF_MIME = "application/x-clowder-file-ref";

export interface ComposerHandle {
  replaceText: (text: string) => void;
  addFiles: (files: File[]) => void;
  insertLocalPaths: (items: readonly (string | LocalPathInsertInput)[]) => void;
  insertInlineTokens: (tokens: readonly string[]) => void;
  focus: () => void;
}

export function extractDroppedFiles(dt: DataTransfer): { files: File[]; skippedDirs: number } {
  const files: File[] = [];
  let skippedDirs = 0;

  if (dt.items && dt.items.length > 0) {
    for (let i = 0; i < dt.items.length; i++) {
      const item = dt.items[i];
      if (item.kind !== "file") continue;
      const entry = (
        item as DataTransferItem & { webkitGetAsEntry?: () => { isDirectory?: boolean } | null }
      ).webkitGetAsEntry?.();
      if (entry?.isDirectory) {
        skippedDirs++;
        continue;
      }
      const f = item.getAsFile();
      if (f) files.push(f);
    }
    return { files, skippedDirs };
  }

  for (let i = 0; i < dt.files.length; i++) {
    const f = dt.files[i];
    if (f) files.push(f);
  }
  return { files, skippedDirs };
}
