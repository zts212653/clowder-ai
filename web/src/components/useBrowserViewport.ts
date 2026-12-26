import { useLayoutEffect, useRef, useState } from "react";
import { browserCommand } from "../lib/desktopBridge";
import { overlapsBrowser } from "../lib/browserViewport";

let seq = Date.now() * 1000;

export function useBrowserViewport(tabId: string, enabled: boolean, fail: (e: Error) => void) {
  const slot = useRef<HTMLDivElement>(null);
  const [covered, setCovered] = useState(false);
  useLayoutEffect(() => {
    const node = slot.current;
    if (!node || !enabled) return;
    const body = document.body;
    let frame = 0;
    let previous = "";
    const layers = new Set<Element>();
    const scan = (el: Element) => {
      if (el.contains(node) || node.contains(el) || el.matches(".dt-resize-edge")) return;
      const position = getComputedStyle(el).position;
      if (position === "fixed" || el.matches('dialog,[aria-modal=true],[role=menu],body > :not(#root),.fp-pop')) layers.add(el);
      else layers.delete(el);
    };
    function sync() {
      frame = 0;
      if (!node) return;
      const r = node.getBoundingClientRect();
      const offset = r.left > 300 ? innerWidth - r.left + 18 : 18;
      const value = offset + "px";
      if (body.style.getPropertyValue("--browser-toast-right") !== value) body.style.setProperty("--browser-toast-right", value);
      let blocked = document.hidden || !r.width || !r.height || body.classList.contains("is-col-resizing");
      for (const layer of layers) {
        if (!layer.isConnected) { layers.delete(layer); continue; }
        if (blocked || !overlapsBrowser(r, layer.getBoundingClientRect())) continue;
        const style = getComputedStyle(layer);
        if (style.visibility !== "hidden" && (style.pointerEvents !== "none" || layer.matches(".update-corner-stack"))) blocked = true;
      }
      setCovered(blocked);
      const rect = [r.left, r.top, r.right, r.bottom];
      const key = blocked ? "hide" : [...rect, innerWidth, innerHeight].join(",");
      if (previous === key) return;
      previous = key;
      void browserCommand(blocked ? "hide" : "present", tabId, {
        seq: ++seq, rect, width: innerWidth, height: innerHeight,
      }).catch(fail);
    }
    function schedule() { if (!frame) frame = requestAnimationFrame(sync); }
    body.querySelectorAll("*").forEach(scan);
    const observer = new MutationObserver(records => {
      for (const record of records) {
        if (record.type === "attributes") scan(record.target as Element);
        record.addedNodes.forEach(el => {
          if (el instanceof Element) { scan(el); el.querySelectorAll("*").forEach(scan); }
        });
      }
      if (body.classList.contains("is-col-resizing") || document.hidden) {
        cancelAnimationFrame(frame);
        sync();
      } else schedule();
    });
    observer.observe(body, { subtree: true, childList: true, attributes: true, attributeFilter: ["class", "style", "open", "hidden"] });
    const resize = new ResizeObserver(schedule);
    resize.observe(node);
    window.addEventListener("resize", schedule);
    document.addEventListener("visibilitychange", sync);
    document.addEventListener("transitionend", schedule);
    sync();
    return () => {
      observer.disconnect();
      resize.disconnect();
      window.removeEventListener("resize", schedule);
      document.removeEventListener("visibilitychange", sync);
      document.removeEventListener("transitionend", schedule);
      cancelAnimationFrame(frame);
      body.style.removeProperty("--browser-toast-right");
      void browserCommand("hide", tabId, { seq: ++seq }).catch(console.error);
    };
  }, [tabId, enabled, fail]);
  return { slot, covered };
}
