import { canSaveSource, parsePublishErrorCode, previewFileName, publishError } from "../lib/saveWork";
import { createContext, useContext, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { BookmarkPlus } from "lucide-react";
import { tr, useI18n } from "../lib/i18n";
import { relayClient } from "../lib/relayClient";
import { toast } from "../lib/toast";
import type { Work } from "../lib/api";

type Source =
  | { src: string; name: string; localPath?: string; onRevealFolder?: () => void }
  | { html: string; name: string; title?: string };
type Save = (source: Source) => Promise<void>;
const SaveContext = createContext<{ save: Save; saving: boolean } | null>(null);

class SaveWorkError extends Error {
  code: string;
  constructor(message: string, code = "") {
    super(message);
    this.code = code;
  }
}

async function publishPreview(topicId: string, source: Source) {
  const slug = "saved-" + crypto.getRandomValues(new Uint32Array(4)).join("-");
  // Only use disk-to-disk copy when the server marks this preview canPublishLocal (source.localPath).
  if ("src" in source && source.localPath) {
    const init = {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        topicId,
        path: source.localPath,
        slug,
        silent: true,
      }),
    };
    const res = relayClient.isRemoteMode()
      ? await relayClient.request("/api/v1/works/from-local", init)
      : await fetch("/api/v1/works/from-local", init);
    if (!res.ok) {
      const text = await res.text();
      throw new SaveWorkError(publishError(res.status, text), parsePublishErrorCode(text));
    }
    const result = (await res.json()) as { work: Work; error?: string };
    return result.work;
  }

  let blob: Blob;
  if ("html" in source) {
    blob = new Blob([source.html], { type: "text/html" });
  } else if (relayClient.isRemoteMode() && source.src.startsWith("/api/")) {
    blob = await relayClient.fetchBlob(source.src);
  } else {
    const res = await fetch(source.src);
    if (!res.ok) throw new SaveWorkError(tr("读取文件失败 ", "Failed to read file ") + res.status);
    blob = await res.blob();
  }
  const body = new FormData();
  body.append("topicId", topicId);
  body.append("slug", slug);
  body.append("silent", "1");
  if ("html" in source && source.title?.trim()) body.append("title", source.title.trim());
  body.append("file", blob, previewFileName(source.name, blob.type));
  const init = { method: "POST", body };
  const res = relayClient.isRemoteMode()
    ? await relayClient.request("/api/v1/works", init)
    : await fetch("/api/v1/works", init);
  if (!res.ok) {
    const text = await res.text();
    throw new SaveWorkError(publishError(res.status, text), parsePublishErrorCode(text));
  }
  const result = (await res.json()) as { work: Work; error?: string };
  return result.work;
}

export function SaveWorkProvider({ topicId, open, children }: {
  topicId: string; open: (id: string) => void; children: ReactNode;
}) {
  const { L } = useI18n();
  const busy = useRef<symbol | null>(null);
  const [saving, setSaving] = useState(false);
  useLayoutEffect(() => {
    busy.current = null;
    setSaving(false);
    toast.dismiss("save-work");
  }, [topicId]);
  const save: Save = async source => {
    if (busy.current) return;
    const request = Symbol();
    busy.current = request;
    setSaving(true);
    toast.dismiss("save-work");
    toast.info(L("正在保存…", "Saving…"), { id: "save-work", durationMs: 0 });
    try {
      const work = await publishPreview(topicId, source);
      if (busy.current !== request) return;
      toast.dismiss("save-work");
      toast.success(L("已存为作品", "Saved as work"), {
        id: "save-work",
        durationMs: 5000,
        action: { label: L("查看", "View"), onClick: () => open(work.id) },
      });
    } catch (err) {
      if (busy.current !== request) return;
      const code = err instanceof SaveWorkError ? err.code : "";
      const revealAction =
        code === "not_found" && "src" in source && source.onRevealFolder
          ? { label: L("打开文件夹", "Open folder"), onClick: source.onRevealFolder }
          : { label: L("重试", "Retry"), onClick: () => void save(source) };
      toast.dismiss("save-work");
      toast.error(L("保存失败：", "Save failed: ") + (err instanceof Error ? err.message : String(err)), {
        id: "save-work",
        action: revealAction,
      });
    } finally {
      if (busy.current === request) {
        busy.current = null;
        setSaving(false);
      }
    }
  };
  return <SaveContext.Provider value={{ save, saving }}>{children}</SaveContext.Provider>;
}

export function SaveWorkButton({ source, className, close, iconSize = 14, label, disabledReason }: {
  source: Source; className: string; close?: () => void; iconSize?: number; label?: boolean; disabledReason?: string;
}) {
  const { L } = useI18n();
  const ctx = useContext(SaveContext);
  if (!ctx || ("src" in source && !canSaveSource(source.src, window.location.origin))) return null;
  const { save, saving } = ctx;
  const text = saving ? L("保存中…", "Saving…") : L("存为作品", "Save as work");
  const isDisabled = Boolean(disabledReason) || saving;
  return <button type="button" className={className} title={disabledReason || text} aria-label={disabledReason || text}
    disabled={isDisabled}
    role={close ? "menuitem" : undefined}
    onClick={e => {
      e.stopPropagation();
      if (isDisabled) return;
      close?.();
      void save(source);
    }}>
    <BookmarkPlus size={iconSize} className={close ? "file-ctx-ico" : undefined} />
    {(close || label) && <span>{text}</span>}
  </button>;
}
