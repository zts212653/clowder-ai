// Chrome DevTools Protocol helpers for Clowder Browser extension.
// Wraps chrome.debugger attach/detach, input dispatch, waits, screenshots, JS eval, console & dialog tracking.

import settle from "./settle.js";

const KEY_DEFS = {
  Enter: { key: "Enter", code: "Enter", keyCode: 13, text: "\r" },
  Tab: { key: "Tab", code: "Tab", keyCode: 9 },
  Escape: { key: "Escape", code: "Escape", keyCode: 27 },
  Backspace: { key: "Backspace", code: "Backspace", keyCode: 8 },
  Delete: { key: "Delete", code: "Delete", keyCode: 46 },
  Space: { key: " ", code: "Space", keyCode: 32, text: " " },
  " ": { key: " ", code: "Space", keyCode: 32, text: " " },
  ArrowUp: { key: "ArrowUp", code: "ArrowUp", keyCode: 38 },
  ArrowDown: { key: "ArrowDown", code: "ArrowDown", keyCode: 40 },
  ArrowLeft: { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 },
  ArrowRight: { key: "ArrowRight", code: "ArrowRight", keyCode: 39 },
  Home: { key: "Home", code: "Home", keyCode: 36 },
  End: { key: "End", code: "End", keyCode: 35 },
  PageUp: { key: "PageUp", code: "PageUp", keyCode: 33 },
  PageDown: { key: "PageDown", code: "PageDown", keyCode: 34 },
};

const MODIFIER_BITS = {
  Alt: 1,
  Control: 2,
  Ctrl: 2,
  Meta: 4,
  Command: 4,
  Cmd: 4,
  Shift: 8,
};

export function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

export function modifierMask(modifiers = []) {
  let mask = 0;
  for (const m of modifiers || []) {
    mask |= MODIFIER_BITS[m] || 0;
  }
  return mask;
}

export function parseChord(chord) {
  const parts = String(chord || "").split("+").map((p) => p.trim()).filter(Boolean);
  if (parts.length === 0) return null;
  let mask = 0;
  const keyName = parts[parts.length - 1];
  for (let i = 0; i < parts.length - 1; i++) {
    mask |= MODIFIER_BITS[parts[i]] || 0;
  }
  if (KEY_DEFS[keyName]) {
    return { ...KEY_DEFS[keyName], modifiers: mask };
  }
  if (keyName.length === 1) {
    const upper = keyName.toUpperCase();
    const isLetter = upper >= "A" && upper <= "Z";
    const isDigit = keyName >= "0" && keyName <= "9";
    return {
      key: keyName,
      code: isLetter ? `Key${upper}` : isDigit ? `Digit${keyName}` : "",
      keyCode: upper.charCodeAt(0),
      text: mask & (2 | 4) ? undefined : keyName,
      modifiers: mask,
    };
  }
  return { key: keyName, code: keyName, keyCode: 0, modifiers: mask };
}

export async function sendCDP(tabId, method, params = {}) {
  return chrome.debugger.sendCommand({ tabId }, method, params);
}

/**
 * Resolve a snapshot ref to a remote objectId and center viewport coordinates,
 * scrolling the element into view first.
 */
export async function resolveRef(tabId, refMeta) {
  if (!refMeta || !refMeta.backendDOMNodeId) {
    throw Object.assign(new Error("Element ref is stale. Take a fresh snapshot."), { code: "STALE_REF" });
  }
  let resolved;
  try {
    resolved = await sendCDP(tabId, "DOM.resolveNode", {
      backendNodeId: refMeta.backendDOMNodeId,
    });
  } catch {
    throw Object.assign(new Error("Element is no longer in the page."), { code: "STALE_REF" });
  }
  const objectId = resolved?.object?.objectId;
  if (!objectId) {
    throw Object.assign(new Error("Element could not be resolved."), { code: "STALE_REF" });
  }

  // Scroll element into view smoothly/instantly
  try {
    await sendCDP(tabId, "DOM.scrollIntoViewIfNeeded", {
      backendNodeId: refMeta.backendDOMNodeId,
    });
  } catch {
    await sendCDP(tabId, "Runtime.callFunctionOn", {
      objectId,
      functionDeclaration: `function() { this.scrollIntoView({ block: "center", inline: "center" }); }`,
    }).catch(() => {});
  }
  await sleep(60);

  let box;
  try {
    const model = await sendCDP(tabId, "DOM.getBoxModel", {
      backendNodeId: refMeta.backendDOMNodeId,
    });
    const quad = model?.model?.content || model?.model?.border;
    if (quad && quad.length >= 8) {
      const xs = [quad[0], quad[2], quad[4], quad[6]];
      const ys = [quad[1], quad[3], quad[5], quad[7]];
      const minX = Math.min(...xs);
      const maxX = Math.max(...xs);
      const minY = Math.min(...ys);
      const maxY = Math.max(...ys);
      box = {
        x: minX,
        y: minY,
        width: Math.max(1, maxX - minX),
        height: Math.max(1, maxY - minY),
        cx: (minX + maxX) / 2,
        cy: (minY + maxY) / 2,
      };
    }
  } catch {
    // Fallback to getBoundingClientRect
  }

  if (!box) {
    const rectRes = await sendCDP(tabId, "Runtime.callFunctionOn", {
      objectId,
      returnByValue: true,
      functionDeclaration: `function() {
        const r = this.getBoundingClientRect();
        return { x: r.left, y: r.top, width: r.width, height: r.height, cx: r.left + r.width / 2, cy: r.top + r.height / 2 };
      }`,
    }).catch(() => null);
    const val = rectRes?.result?.value;
    if (val && val.width > 0 && val.height > 0) {
      box = val;
    }
  }

  return { objectId, backendDOMNodeId: refMeta.backendDOMNodeId, box };
}

export async function dispatchMouseClick(tabId, x, y, opts = {}) {
  const button = opts.button || "left";
  const clicks = opts.double ? 2 : 1;
  const modifiers = modifierMask(opts.modifiers);
  const buttons = button === "right" ? 2 : button === "middle" ? 4 : 1;

  await sendCDP(tabId, "Input.dispatchMouseEvent", {
    type: "mouseMoved",
    x,
    y,
    modifiers,
  });
  await sleep(30);

  for (let i = 1; i <= clicks; i++) {
    await sendCDP(tabId, "Input.dispatchMouseEvent", {
      type: "mousePressed",
      x,
      y,
      button,
      buttons,
      clickCount: i,
      modifiers,
    });
    await sleep(35);
    await sendCDP(tabId, "Input.dispatchMouseEvent", {
      type: "mouseReleased",
      x,
      y,
      button,
      buttons: 0,
      clickCount: i,
      modifiers,
    });
    if (i < clicks) await sleep(50);
  }
}

export async function dispatchKeyChord(tabId, chord) {
  const spec = parseChord(chord);
  if (!spec) {
    throw Object.assign(new Error(`Invalid key: ${chord}`), { code: "BAD_ARGS" });
  }
  await sendCDP(tabId, "Input.dispatchKeyEvent", {
    type: spec.text ? "keyDown" : "rawKeyDown",
    key: spec.key,
    code: spec.code,
    windowsVirtualKeyCode: spec.keyCode,
    nativeVirtualKeyCode: spec.keyCode,
    modifiers: spec.modifiers,
    text: spec.text,
    unmodifiedText: spec.text,
  });
  await sleep(25);
  await sendCDP(tabId, "Input.dispatchKeyEvent", {
    type: "keyUp",
    key: spec.key,
    code: spec.code,
    windowsVirtualKeyCode: spec.keyCode,
    nativeVirtualKeyCode: spec.keyCode,
    modifiers: spec.modifiers,
  });
}

export async function typeIntoElement(tabId, target, text, opts = {}) {
  const clear = opts.clear !== false;
  const slowly = Boolean(opts.slowly);
  const submit = Boolean(opts.submit);

  if (target.box) {
    await dispatchMouseClick(tabId, target.box.cx, target.box.cy);
  } else {
    await sendCDP(tabId, "DOM.focus", { backendNodeId: target.backendDOMNodeId }).catch(() => {});
  }
  await sleep(40);

  if (clear) {
    await sendCDP(tabId, "Runtime.callFunctionOn", {
      objectId: target.objectId,
      functionDeclaration: `function() {
        this.focus();
        if ("value" in this && typeof this.value === "string") {
          this.select?.();
        } else if (this.isContentEditable) {
          const sel = window.getSelection();
          const range = document.createRange();
          range.selectNodeContents(this);
          sel.removeAllRanges();
          sel.addRange(range);
        }
      }`,
    }).catch(() => {});
    await dispatchKeyChord(tabId, "Backspace");
    await sleep(30);
  }

  const str = String(text ?? "");
  if (slowly) {
    for (const ch of str) {
      if (ch === "\n") {
        await dispatchKeyChord(tabId, "Enter");
      } else {
        await sendCDP(tabId, "Input.insertText", { text: ch });
      }
      await sleep(35);
    }
  } else if (str.length > 0) {
    await sendCDP(tabId, "Input.insertText", { text: str });
  }

  if (submit) {
    await sleep(40);
    await dispatchKeyChord(tabId, "Enter");
  }
}

export async function waitForPageSettle(tabId) {
  let timer;
  try {
    await Promise.race([evaluateScript(tabId, settle.toString()), new Promise(resolve => {
      timer = setTimeout(resolve, 1200);
    })]);
  } catch (err) {
    const navigating = /context.*destroyed|cannot find context|navigated/i;
    if (!navigating.test(err.message)) throw err;
    clearTimeout(timer);
    const deadline = Date.now() + 3000;
    const timeout = new Promise(resolve => { timer = setTimeout(resolve, 3000); });
    while (Date.now() < deadline) {
      const ready = await Promise.race([timeout, evaluateScript(tabId, 'document.readyState !== "loading"')]).catch((error) => {
        if (!navigating.test(error.message)) throw error;
        return false;
      });
      if (ready !== false) return;
      await sleep(Math.min(100, deadline - Date.now()));
    }
  } finally {
    clearTimeout(timer);
  }
}

export async function waitForTabComplete(tabId, timeoutMs = 25000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    try {
      const tab = await chrome.tabs.get(tabId);
      if (tab.status === "complete") {
        await sleep(200);
        return tab;
      }
    } catch (e) {
      throw Object.assign(new Error("Tab was closed while loading."), { code: "LOAD_FAILED" });
    }
    await sleep(150);
  }
  return chrome.tabs.get(tabId);
}

export async function captureScreenshot(tabId, opts = {}) {
  const format = opts.png ? "png" : "jpeg";
  const quality = format === "jpeg" ? 80 : undefined;
  const needMetrics = Boolean(opts.width || opts.height || opts.scale || opts.mobile);

  if (needMetrics) {
    const width = Math.min(7680, Math.max(200, Number(opts.width) || 1280));
    const height = Math.min(7680, Math.max(200, Number(opts.height) || 800));
    const deviceScaleFactor = Math.min(4, Math.max(0.5, Number(opts.scale) || 1));
    await sendCDP(tabId, "Emulation.setDeviceMetricsOverride", {
      width,
      height,
      deviceScaleFactor,
      mobile: Boolean(opts.mobile),
    });
    await sleep(120);
  }

  try {
    const params = {
      format,
      captureBeyondViewport: Boolean(opts.fullPage),
    };
    if (quality !== undefined) params.quality = quality;

    if (opts.clip) {
      params.clip = { ...opts.clip, scale: 1 };
    } else if (opts.fullPage) {
      const metrics = await sendCDP(tabId, "Page.getLayoutMetrics").catch(() => null);
      const cs = metrics?.cssContentSize || metrics?.contentSize;
      if (cs && cs.width > 0 && cs.height > 0) {
        params.clip = {
          x: 0,
          y: 0,
          width: Math.min(cs.width, 7680),
          height: Math.min(cs.height, 16000),
          scale: 1,
        };
      }
    }

    const res = await sendCDP(tabId, "Page.captureScreenshot", params);
    return {
      mimeType: format === "png" ? "image/png" : "image/jpeg",
      data: res.data,
    };
  } finally {
    if (needMetrics) {
      await sendCDP(tabId, "Emulation.clearDeviceMetricsOverride").catch(() => {});
    }
  }
}

export async function evaluateScript(tabId, script, objectId) {
  const src = String(script || "").trim();
  if (!src) {
    throw Object.assign(new Error("script is required"), { code: "BAD_ARGS" });
  }
  if (objectId) {
    const res = await sendCDP(tabId, "Runtime.callFunctionOn", {
      objectId,
      returnByValue: true,
      awaitPromise: true,
      functionDeclaration: `async function() {
        const fn = (${src});
        return typeof fn === "function" ? await fn(this) : fn;
      }`,
    });
    if (res.exceptionDetails) {
      throw Object.assign(
        new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || "Script error"),
        { code: "SCRIPT_ERROR" },
      );
    }
    return res.result?.value;
  }

  const expr = `(() => {
    const __v = (${src});
    return typeof __v === "function" ? __v() : __v;
  })()`;
  const res = await sendCDP(tabId, "Runtime.evaluate", {
    expression: expr,
    returnByValue: true,
    awaitPromise: true,
  });
  if (res.exceptionDetails) {
    throw Object.assign(
      new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || "Script error"),
      { code: "SCRIPT_ERROR" },
    );
  }
  return res.result?.value;
}
