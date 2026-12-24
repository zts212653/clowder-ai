export const HTML_THUMB_DEFAULT_VIRTUAL_WIDTH = 960;
export const HTML_THUMB_OBSERVER_ROOT_MARGIN = "240px";

export interface HtmlThumbLayout {
  frameWidth: number;
  frameHeight: number;
  scale: number;
}

export function computeHtmlThumbLayout(
  containerWidth: number,
  containerHeight: number,
  virtualWidth = HTML_THUMB_DEFAULT_VIRTUAL_WIDTH,
): HtmlThumbLayout | null {
  if (![containerWidth, containerHeight, virtualWidth].every(n => Number.isFinite(n) && n > 0)) return null;

  // Round outward so fractional grid tracks never leave an uncovered edge.
  const targetWidth = Math.ceil(containerWidth);
  const targetHeight = Math.ceil(containerHeight);
  const frameWidth = Math.max(Math.round(virtualWidth), targetWidth);
  const scale = targetWidth / frameWidth;
  const frameHeight = Math.max(1, Math.ceil(targetHeight / scale));
  return { frameWidth, frameHeight, scale };
}

function findHtmlThumbScrollRoot(el: Element): Element | null {
  if (typeof window === "undefined" || typeof window.getComputedStyle !== "function") {
    return null;
  }
  const body = typeof document !== "undefined" ? document.body : null;
  const docEl = typeof document !== "undefined" ? document.documentElement : null;
  let cur = el.parentElement;
  while (cur && cur !== body && cur !== docEl) {
    try {
      const style = window.getComputedStyle(cur);
      const oy = style.overflowY || style.overflow || "";
      const ox = style.overflowX || style.overflow || "";
      if (/(?:auto|scroll|overlay)/.test(oy) || /(?:auto|scroll|overlay)/.test(ox)) {
        return cur;
      }
    } catch {
      break;
    }
    cur = cur.parentElement;
  }
  return null;
}

/**
 * Keeps observing a thumbnail host element across its entire mounted lifetime against its
 * nearest scrollable ancestor (so rootMargin actually buffers nested scroll containers like
 * `.works-body`), unmounting off-screen HTML work iframes and remounting smoothly near view.
 */
export function observeHtmlThumbVisibility(
  el: Element,
  onChange: (visible: boolean) => void,
  rootMargin = HTML_THUMB_OBSERVER_ROOT_MARGIN,
): () => void {
  if (typeof IntersectionObserver === "undefined") {
    onChange(true);
    return () => {};
  }
  const root = findHtmlThumbScrollRoot(el);
  const obs = new IntersectionObserver(
    (entries) => {
      const latest = entries[entries.length - 1];
      if (!latest) return;
      onChange(Boolean(latest.isIntersecting));
    },
    root ? { root, rootMargin } : { rootMargin },
  );
  obs.observe(el);
  return () => obs.disconnect();
}
