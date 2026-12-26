import { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { ReturnKeyIcon } from "./ReturnKeyIcon";
import {
  TOOLTIP_COOLDOWN_MS,
  TOOLTIP_SHOW_DELAY_MS,
  TOOLTIP_WARM_DELAY_MS,
  observeVisibleTooltipAnchor,
  parseTooltipContent,
  repositionTooltipElement,
  shouldInterceptTooltipElement,
} from "../lib/tooltip";
import "./GlobalTooltip.css";

interface ActiveTooltipState {
  text: string;
  visible: boolean;
  anchor: Element | null;
}

function renderTooltipKbd(kbd: string) {
  if (!kbd.includes("↵")) return kbd;
  const parts = kbd.split("↵");
  return parts.map((part, idx) => (
    <span key={idx} className="clowder-tooltip-kbd-seg">
      {part}
      {idx < parts.length - 1 && <ReturnKeyIcon size={10.5} />}
    </span>
  ));
}

interface TooltipControllerRefs {
  activeElRef: React.MutableRefObject<Element | null>;
  stashedTitlesRef: React.MutableRefObject<WeakMap<Element, string>>;
  showTimerRef: React.MutableRefObject<number | null>;
  coolTimerRef: React.MutableRefObject<number | null>;
  isWarmRef: React.MutableRefObject<boolean>;
  observerRef: React.MutableRefObject<MutationObserver | null>;
  visibleRef: React.MutableRefObject<boolean>;
}

function suppressNativeTitle(el: Element, stashedTitles: WeakMap<Element, string>): string {
  const raw = el.getAttribute("title");
  if (raw !== null && raw.trim().length > 0) {
    stashedTitles.set(el, raw);
    el.setAttribute("title", "");
    return raw;
  }
  return stashedTitles.get(el) ?? "";
}

function restoreNativeTitle(el: Element | null, stashedTitles: WeakMap<Element, string>) {
  if (!el) return;
  const orig = stashedTitles.get(el);
  if (orig === undefined) return;
  stashedTitles.delete(el);
  // Only restore if our empty suppression marker is still intact.
  if (el.isConnected && el.hasAttribute("title") && el.getAttribute("title") === "") {
    el.setAttribute("title", orig);
  }
}

function findTooltipTarget(
  node: EventTarget | null,
  stashedTitles: WeakMap<Element, string>,
): Element | null {
  let cur = node instanceof Element ? node : null;
  while (cur) {
    const hasOptOut = !!cur.closest("[data-native-tooltip]");
    if (cur.hasAttribute("title") || stashedTitles.has(cur)) {
      if (!shouldInterceptTooltipElement(cur.tagName, hasOptOut)) return null;
      const stashed = stashedTitles.get(cur);
      if (stashed && stashed.trim().length > 0) return cur;
      const attr = cur.getAttribute("title");
      if (attr !== null) {
        // An explicit empty title="" blocks ancestor tooltips per HTML semantics.
        return attr.trim().length > 0 ? cur : null;
      }
    }
    cur = cur.parentElement;
  }
  return null;
}

function createTooltipTimers(refs: TooltipControllerRefs) {
  return {
    clearShowTimer: () => {
      if (refs.showTimerRef.current !== null) {
        window.clearTimeout(refs.showTimerRef.current);
        refs.showTimerRef.current = null;
      }
    },
    clearCoolTimer: () => {
      if (refs.coolTimerRef.current !== null) {
        window.clearTimeout(refs.coolTimerRef.current);
        refs.coolTimerRef.current = null;
      }
    },
    disconnectObserver: () => {
      if (refs.observerRef.current) {
        refs.observerRef.current.disconnect();
        refs.observerRef.current = null;
      }
    },
  };
}

function observeActiveTitleAttr(
  el: Element,
  refs: TooltipControllerRefs,
  hideTooltip: (immediateCooldown: boolean) => void,
  setTipState: React.Dispatch<React.SetStateAction<ActiveTooltipState>>,
) {
  const stashedTitles = refs.stashedTitlesRef.current;
  const obs = new MutationObserver(() => {
    if (refs.activeElRef.current !== el) return;
    if (!el.hasAttribute("title")) {
      stashedTitles.delete(el);
      hideTooltip(false);
      return;
    }
    const next = el.getAttribute("title");
    if (next === null || next === "") return;
    if (next.trim().length === 0) {
      stashedTitles.delete(el);
      hideTooltip(false);
      return;
    }
    stashedTitles.set(el, next);
    el.setAttribute("title", "");
    if (refs.visibleRef.current) setTipState({ text: next, visible: true, anchor: el });
  });
  obs.observe(el, { attributes: true, attributeFilter: ["title"] });
  refs.observerRef.current = obs;
}

function createTooltipLifecycle(
  refs: TooltipControllerRefs,
  setTipState: React.Dispatch<React.SetStateAction<ActiveTooltipState>>,
) {
  const stashedTitles = refs.stashedTitlesRef.current;
  const { clearShowTimer, clearCoolTimer, disconnectObserver } = createTooltipTimers(refs);

  const hideTooltip = (immediateCooldown: boolean) => {
    clearShowTimer();
    disconnectObserver();
    restoreNativeTitle(refs.activeElRef.current, stashedTitles);
    refs.activeElRef.current = null;
    setTipState((prev) =>
      prev.visible || prev.anchor ? { ...prev, visible: false, anchor: null } : prev,
    );
    clearCoolTimer();
    if (immediateCooldown) {
      refs.isWarmRef.current = false;
    } else if (refs.isWarmRef.current) {
      refs.coolTimerRef.current = window.setTimeout(() => {
        refs.isWarmRef.current = false;
        refs.coolTimerRef.current = null;
      }, TOOLTIP_COOLDOWN_MS);
    }
  };

  const revealTarget = (el: Element) => {
    if (refs.activeElRef.current !== el || !el.isConnected) return;
    const text = suppressNativeTitle(el, stashedTitles);
    if (!text.trim()) {
      hideTooltip(false);
      return;
    }
    clearCoolTimer();
    refs.isWarmRef.current = true;
    setTipState({ text, visible: true, anchor: el });
  };

  const activateTarget = (target: Element, instant: boolean) => {
    if (target === refs.activeElRef.current) return;
    clearShowTimer();
    disconnectObserver();
    restoreNativeTitle(refs.activeElRef.current, stashedTitles);

    refs.activeElRef.current = target;
    const text = suppressNativeTitle(target, stashedTitles);
    if (!text.trim()) {
      refs.activeElRef.current = null;
      return;
    }
    observeActiveTitleAttr(target, refs, hideTooltip, setTipState);

    const delay = instant
      ? 0
      : refs.isWarmRef.current
        ? TOOLTIP_WARM_DELAY_MS
        : TOOLTIP_SHOW_DELAY_MS;
    if (delay === 0) {
      revealTarget(target);
    } else {
      refs.showTimerRef.current = window.setTimeout(() => {
        refs.showTimerRef.current = null;
        revealTarget(target);
      }, delay);
    }
  };

  const dismissVisibleOnly = () => {
    clearShowTimer();
    clearCoolTimer();
    refs.isWarmRef.current = false;
    setTipState((prev) =>
      prev.visible || prev.anchor ? { ...prev, visible: false, anchor: null } : prev,
    );
  };

  const cleanup = () => {
    clearShowTimer();
    clearCoolTimer();
    disconnectObserver();
    restoreNativeTitle(refs.activeElRef.current, stashedTitles);
    refs.activeElRef.current = null;
  };

  return { stashedTitles, hideTooltip, activateTarget, dismissVisibleOnly, cleanup };
}

function attachGlobalTooltipListeners(
  refs: TooltipControllerRefs,
  setTipState: React.Dispatch<React.SetStateAction<ActiveTooltipState>>,
) {
  const { stashedTitles, hideTooltip, activateTarget, dismissVisibleOnly, cleanup } =
    createTooltipLifecycle(refs, setTipState);

  const onPointerOver = (e: PointerEvent) => {
    if (e.pointerType === "touch") return;
    const target = findTooltipTarget(e.target, stashedTitles);
    if (!target) {
      if (refs.activeElRef.current) hideTooltip(false);
      return;
    }
    activateTarget(target, false);
  };

  const onPointerOut = (e: PointerEvent) => {
    if (!refs.activeElRef.current) return;
    const next = findTooltipTarget(e.relatedTarget, stashedTitles);
    if (next === refs.activeElRef.current) return;
    if (!next) hideTooltip(false);
  };

  const onFocusIn = (e: FocusEvent) => {
    const target = findTooltipTarget(e.target, stashedTitles);
    if (!target) return;
    // Only show tooltip on keyboard focus-visible, not regular mouse clicks.
    try {
      if (!target.matches(":focus-visible")) return;
    } catch {
      return;
    }
    activateTarget(target, true);
  };

  const onFocusOut = () => {
    if (refs.activeElRef.current) hideTooltip(true);
  };

  const onPointerDown = () => {
    // Keep native title suppressed while the pointer remains over the clicked
    // element so the browser won't pop a native tooltip after clicking.
    if (refs.activeElRef.current || refs.visibleRef.current) dismissVisibleOnly();
  };

  const onScroll = () => {
    if (refs.activeElRef.current || refs.visibleRef.current) hideTooltip(true);
  };

  const onKeyDown = (e: KeyboardEvent) => {
    if (e.key === "Escape" && (refs.activeElRef.current || refs.visibleRef.current)) {
      hideTooltip(true);
    }
  };

  const onBlurOrResize = () => {
    if (refs.activeElRef.current || refs.visibleRef.current) hideTooltip(true);
  };

  document.addEventListener("pointerover", onPointerOver, true);
  document.addEventListener("pointerout", onPointerOut, true);
  document.addEventListener("pointerdown", onPointerDown, true);
  document.addEventListener("focusin", onFocusIn, true);
  document.addEventListener("focusout", onFocusOut, true);
  document.addEventListener("keydown", onKeyDown, true);
  window.addEventListener("scroll", onScroll, true);
  window.addEventListener("resize", onBlurOrResize);
  window.addEventListener("blur", onBlurOrResize);

  return () => {
    cleanup();
    document.removeEventListener("pointerover", onPointerOver, true);
    document.removeEventListener("pointerout", onPointerOut, true);
    document.removeEventListener("pointerdown", onPointerDown, true);
    document.removeEventListener("focusin", onFocusIn, true);
    document.removeEventListener("focusout", onFocusOut, true);
    document.removeEventListener("keydown", onKeyDown, true);
    window.removeEventListener("scroll", onScroll, true);
    window.removeEventListener("resize", onBlurOrResize);
    window.removeEventListener("blur", onBlurOrResize);
  };
}

export function GlobalTooltip() {
  const [tipState, setTipState] = useState<ActiveTooltipState>({
    text: "",
    visible: false,
    anchor: null,
  });

  const tipRef = useRef<HTMLDivElement | null>(null);
  const activeElRef = useRef<Element | null>(null);
  const stashedTitlesRef = useRef(new WeakMap<Element, string>());
  const showTimerRef = useRef<number | null>(null);
  const coolTimerRef = useRef<number | null>(null);
  const isWarmRef = useRef(false);
  const observerRef = useRef<MutationObserver | null>(null);
  const visibleRef = useRef(false);

  const parsed = useMemo(() => parseTooltipContent(tipState.text), [tipState.text]);

  useEffect(() => {
    visibleRef.current = tipState.visible;
  }, [tipState.visible]);

  useLayoutEffect(() => {
    if (!tipState.visible || !parsed.main) return;
    repositionTooltipElement(tipRef.current, tipState.anchor ?? activeElRef.current);
  }, [tipState.visible, tipState.text, tipState.anchor, parsed.main]);

  useEffect(
    () =>
      attachGlobalTooltipListeners(
        {
          activeElRef,
          stashedTitlesRef,
          showTimerRef,
          coolTimerRef,
          isWarmRef,
          observerRef,
          visibleRef,
        },
        setTipState,
      ),
    [],
  );

  // Guard while visible: react only to DOM/layout changes instead of running a continuous rAF loop.
  useEffect(() => {
    if (!tipState.visible) return;
    const anchor = tipState.anchor ?? activeElRef.current;
    return observeVisibleTooltipAnchor(tipRef.current, anchor, () => {
      // Only clear activeElRef if we have not already switched to a different warm target.
      if (activeElRef.current === anchor) {
        restoreNativeTitle(anchor, stashedTitlesRef.current);
        activeElRef.current = null;
        isWarmRef.current = false;
      }
      setTipState((prev) =>
        prev.anchor === anchor ? { ...prev, visible: false, anchor: null } : prev,
      );
    });
  }, [tipState.visible, tipState.anchor]);

  const show = tipState.visible && parsed.main.length > 0;

  // Promote visible tooltip into browser top-layer so it stays above native <dialog showModal()>.
  useEffect(() => {
    const el = tipRef.current;
    if (!el || typeof el.showPopover !== "function") return;
    try {
      if (show) {
        if (el.matches(":popover-open")) el.hidePopover();
        el.showPopover();
      } else if (el.matches(":popover-open")) {
        el.hidePopover();
      }
    } catch {
      // Fallback gracefully to fixed z-index positioning when Popover API is unavailable.
    }
  }, [show, tipState.anchor, tipState.text]);

  return createPortal(
    <div
      ref={tipRef}
      popover="manual"
      role="tooltip"
      aria-hidden={!show}
      className={show ? "clowder-tooltip clowder-tooltip-visible" : "clowder-tooltip"}
    >
      <div className="clowder-tooltip-box">
        {parsed.kbd ? (
          <div className="clowder-tooltip-head">
            <span className="clowder-tooltip-main">{parsed.main}</span>
            <kbd className="clowder-tooltip-kbd">{renderTooltipKbd(parsed.kbd)}</kbd>
          </div>
        ) : (
          <div className="clowder-tooltip-main">{parsed.main}</div>
        )}
        {parsed.sub && <div className="clowder-tooltip-sub">{parsed.sub}</div>}
      </div>
    </div>,
    document.body,
  );
}
