import { useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { downloadBlobFile, downloadFileFromHref } from "../../lib/desktopDownload";
import { useMobileDismiss } from "../../lib/mobileBack";
import { hasHarmonyActions, openHarmonyLink } from "../../lib/harmonyBridge";
import { useI18n } from "../../lib/i18n";

type Request = { href: string; name: string; blob?: Blob } | { error: true };

export function WorkLinkPrompt({ frame, html }: { frame: RefObject<HTMLIFrameElement | null>; html: string }) {
  const { L } = useI18n();
  const [request, setRequest] = useState<Request | null>(null);
  const dialog = useRef<HTMLDialogElement>(null);
  const [modalOpen, setModalOpen] = useState(false);
  useMobileDismiss(modalOpen, () => {
    // Consume a single back gesture even if a work ignores Escape.
    setModalOpen(false);
    frame.current?.contentWindow?.postMessage("work-dismiss", "*");
  });

  useLayoutEffect(() => {
    if (!hasHarmonyActions()) return;
    let delivered = false;
    const receive = (event: MessageEvent) => {
      const node = frame.current;
      if (!node?.contentWindow || node.contentWindow !== event.source || event.origin !== "null") return;
      if (!delivered && event.data === "work-frame-ready" && event.ports.length === 1) {
        delivered = true;
        event.ports[0].postMessage(html);
        event.ports[0].close();
        return;
      }
      const msg = event.data;
      if (msg?.type === "work-modal" && msg.open === false) { setModalOpen(false); return; }
      if (!delivered || document.hidden || document.activeElement !== node || !navigator.userActivation?.isActive) return;
      if (msg?.type === "work-modal" && msg.open === true) { setModalOpen(true); return; }
      if (msg?.type === "work-too-large") { setRequest({ error: true }); return; }
      if (typeof msg?.name !== "string" || msg.name.length > 255 || /[\p{Cc}\p{Cf}\\/]/u.test(msg.name)) return;
      if (msg.type === "work-blob") {
        if (!msg.name || !(msg.blob instanceof Blob) || msg.blob.size > 8 * 1024 * 1024) return;
        setRequest(prev => prev ?? { href: "", name: msg.name, blob: msg.blob });
        return;
      }
      if (msg.type !== "work-action" || typeof msg.href !== "string") return;
      const { href, name } = msg;
      if (name) {
        if (!href.startsWith("data:") || href.length > 8 * 1024 * 1024) return;
      } else {
        if (href.length > 4096 || !/^https?:\/\//i.test(href)) return;
        try {
          const url = new URL(href);
          if (url.username || url.password || url.hostname === "clowder.localhost" || url.href !== href) return;
        } catch { return; }
      }
      setRequest(prev => prev ?? { href, name });
    };
    window.addEventListener("message", receive);
    return () => window.removeEventListener("message", receive);
  }, [frame, html]);

  useEffect(() => {
    if (request && !dialog.current?.open) dialog.current?.showModal();
  }, [request]);

  if (!request) return null;
  const failed = "error" in request;
  return (
    <dialog ref={dialog} onClose={() => setRequest(null)}
      style={{ width: "min(80vw, 24rem)", border: 0, borderRadius: "var(--r-lg)", padding: 16, background: "var(--paper)", color: "var(--ink)" }}>
      <strong>{failed ? L("无法处理此链接或文件", "Unsupported link or file")
        : request.name ? L("保存作品内的文件？", "Save file from preview?")
        : L("用浏览器打开作品内的链接？", "Open link in browser?")}</strong>
      {!failed && <p dir="ltr" style={{ overflowWrap: "anywhere", maxHeight: "32vh", overflow: "auto" }}>
        {request.name || request.href}
      </p>}
      <div style={{ display: "flex", justifyContent: "end", gap: 12, marginTop: 16 }}>
        <button className="btn" onClick={() => dialog.current?.close()}>{L("关闭", "Close")}</button>
        {!failed && <button className="btn primary" onClick={e => {
          if (!e.isTrusted || !hasHarmonyActions()) return;
          if (request.blob) void downloadBlobFile(request.blob, request.name);
          else if (request.name) void downloadFileFromHref(request.href, request.name);
          else if (!openHarmonyLink(request.href)) { setRequest({ error: true }); return; }
          dialog.current?.close();
        }}>{request.name ? L("保存", "Save") : L("打开", "Open")}</button>}
      </div>
    </dialog>
  );
}
