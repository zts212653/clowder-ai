(function(){
  if (!window.location || (window.location.protocol !== "http:" && window.location.protocol !== "https:")) return;
  if (document.getElementById("__clowder_qb_host")) return;

  const TOKEN = {{TOKEN_JSON}};
  const MOD = {{MOD_JSON}};
  const IS_MAC = {{IS_MAC}};
  const RAIL_H = {{RAIL_H}};

  function postRaw(msg) {
    try {
      if (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.external) {
        window.webkit.messageHandlers.external.postMessage(msg);
        return true;
      }
      if (window.chrome && window.chrome.webview && typeof window.chrome.webview.postMessage === "function") {
        window.chrome.webview.postMessage(msg);
        return true;
      }
    } catch (_) {}
    return false;
  }

  function post(payload) {
    return postRaw(JSON.stringify(Object.assign({ __clowderQB: 1, token: TOKEN }, payload)));
  }

  // Keep target="_blank" and window.open links working inside WKWebView instead of
  // silently dropping clicks when a webpage opens a new tab.
  if (!window.__clowderQBPatchLinks) {
    window.__clowderQBPatchLinks = true;
    document.addEventListener("click", function(e) {
      if (e.defaultPrevented || e.button !== 0 || e.metaKey || e.ctrlKey || e.shiftKey || e.altKey) return;
      const el = e.target && e.target.closest ? e.target.closest("a[href]") : null;
      if (!el || el.hasAttribute("download")) return;
      const target = (el.getAttribute("target") || "").trim().toLowerCase();
      if (target !== "_blank") return;
      const href = el.href;
      if (!href || !/^https?:\/\//i.test(href)) return;
      e.preventDefault();
      window.location.href = href;
    }, true);

    const origOpen = window.open;
    window.open = function(url, target, features) {
      if (typeof url === "string" && /^https?:\/\//i.test(url.trim())) {
        window.location.href = url.trim();
        return window;
      }
      return origOpen ? origOpen.call(window, url, target, features) : null;
    };
  }

  // Reserve exact top rail height and apply Clowder's unified quiet pill scrollbars
  // to both the document viewport and inner scrollable containers.
  if (!document.getElementById("__clowder_qb_page_style")) {
    const pageStyle = document.createElement("style");
    pageStyle.id = "__clowder_qb_page_style";
    pageStyle.textContent =
      "html{padding-top:" + RAIL_H + "px !important;scroll-padding-top:" + RAIL_H + "px !important;}" +
      ":root,html,body,*{scrollbar-width:auto !important;scrollbar-color:auto !important;}" +
      "::-webkit-scrollbar,*::-webkit-scrollbar{width:8px !important;height:8px !important;}" +
      "::-webkit-scrollbar-track,::-webkit-scrollbar-corner,*::-webkit-scrollbar-track,*::-webkit-scrollbar-corner{background:transparent !important;}" +
      "::-webkit-scrollbar-button,*::-webkit-scrollbar-button{display:none !important;width:0 !important;height:0 !important;}" +
      "::-webkit-scrollbar-thumb,*::-webkit-scrollbar-thumb{background-color:var(--clowder-qb-sb,rgba(74,56,38,0.16)) !important;background-clip:content-box !important;border:2px solid transparent !important;border-radius:999px !important;min-height:32px !important;min-width:32px !important;}" +
      "::-webkit-scrollbar-thumb:hover,*::-webkit-scrollbar-thumb:hover{background-color:var(--clowder-qb-sb-hover,rgba(74,56,38,0.30)) !important;border-width:1px !important;}" +
      "::-webkit-scrollbar-thumb:active,*::-webkit-scrollbar-thumb:active{background-color:var(--clowder-qb-sb-active,rgba(74,56,38,0.42)) !important;border-width:1px !important;}" +
      "@media(prefers-color-scheme:dark){:root{--clowder-qb-sb:rgba(255,244,232,0.18);--clowder-qb-sb-hover:rgba(255,244,232,0.32);--clowder-qb-sb-active:rgba(255,244,232,0.44);}}";
    (document.head || document.documentElement).appendChild(pageStyle);
  }

  const host = document.createElement("div");
  host.id = "__clowder_qb_host";
  host.style.cssText = "all:initial;position:fixed;top:0;left:0;right:0;height:" + RAIL_H + "px;pointer-events:none;z-index:2147483647;";
  const shadow = host.attachShadow({ mode: "closed" });

  const style = document.createElement("style");
  style.textContent = `
    :host {
      all: initial;
      font-family: -apple-system, BlinkMacSystemFont, "Noto Sans SC", "Segoe UI", sans-serif;
      --qb-shell: #f5f1ea;
      --qb-ink: #5a5147;
      --qb-ink-strong: #2d2823;
      --qb-pill-bg: rgba(74, 56, 38, 0.058);
      --qb-pill-hover: rgba(74, 56, 38, 0.095);
      --qb-btn-hover: rgba(74, 56, 38, 0.075);
      --qb-btn-active: rgba(74, 56, 38, 0.12);
      --qb-hairline: rgba(55, 53, 47, 0.09);
      --qb-input-bg: #ffffff;
      --qb-input-ring: rgba(55, 53, 47, 0.24);
      --qb-ok: #16a34a;
    }
    .rail.is-dark {
      --qb-shell: #1c1b19;
      --qb-ink: #c4bdb4;
      --qb-ink-strong: #f2ede6;
      --qb-pill-bg: rgba(255, 244, 232, 0.065);
      --qb-pill-hover: rgba(255, 244, 232, 0.11);
      --qb-btn-hover: rgba(255, 244, 232, 0.09);
      --qb-btn-active: rgba(255, 244, 232, 0.15);
      --qb-hairline: rgba(255, 255, 255, 0.085);
      --qb-input-bg: #262421;
      --qb-input-ring: rgba(255, 244, 232, 0.26);
      --qb-ok: #4ade80;
    }
    .rail {
      position: fixed;
      top: 0;
      left: 0;
      right: 0;
      height: {{RAIL_H}}px;
      padding: 0 10px;
      display: grid;
      grid-template-columns: auto minmax(0, 1fr) auto;
      align-items: center;
      column-gap: 8px;
      background: var(--qb-shell);
      color: var(--qb-ink);
      border-bottom: 1px solid var(--qb-hairline);
      box-sizing: border-box;
      user-select: none;
      pointer-events: auto;
      -webkit-app-region: drag;
      app-region: drag;
      -webkit-font-smoothing: antialiased;
    }
    .group {
      display: inline-flex;
      align-items: center;
      gap: 2px;
      min-width: 0;
      -webkit-app-region: no-drag;
      app-region: no-drag;
    }
    .center {
      display: flex;
      align-items: center;
      justify-content: center;
      min-width: 0;
      padding: 0 2px;
    }
    .btn {
      width: 26px;
      height: 26px;
      border: 0;
      border-radius: 6px;
      background: transparent;
      color: var(--qb-ink);
      display: inline-flex;
      align-items: center;
      justify-content: center;
      cursor: pointer;
      padding: 0;
      flex: 0 0 auto;
      transition: background 110ms ease, color 110ms ease;
      -webkit-app-region: no-drag;
      app-region: no-drag;
    }
    .btn:hover { background: var(--qb-btn-hover); color: var(--qb-ink-strong); }
    .btn:active { background: var(--qb-btn-active); }
    .btn.ok { color: var(--qb-ok); }
    .sep {
      width: 1px;
      height: 13px;
      background: var(--qb-hairline);
      margin: 0 3px;
      flex: 0 0 auto;
    }
    .url-btn {
      border: 0;
      background: var(--qb-pill-bg);
      color: var(--qb-ink);
      height: 25px;
      padding: 0 10px;
      border-radius: 7px;
      font-size: 12px;
      line-height: 25px;
      width: min(100%, 340px);
      overflow: hidden;
      text-overflow: ellipsis;
      white-space: nowrap;
      cursor: text;
      text-align: center;
      font-family: inherit;
      transition: background 120ms ease, color 120ms ease;
      -webkit-app-region: no-drag;
      app-region: no-drag;
    }
    .url-btn:hover { background: var(--qb-pill-hover); color: var(--qb-ink-strong); }
    .url-form { display: none; align-items: center; width: min(100%, 380px); -webkit-app-region: no-drag; app-region: no-drag; }
    .url-form.editing { display: flex; }
    .url-btn.editing { display: none; }
    .url-input {
      width: 100%;
      height: 25px;
      padding: 0 10px;
      border-radius: 7px;
      border: 1px solid var(--qb-input-ring);
      background: var(--qb-input-bg);
      color: var(--qb-ink-strong);
      font-size: 12px;
      outline: 0;
      box-sizing: border-box;
      font-family: inherit;
    }
    svg { width: 14px; height: 14px; stroke: currentColor; fill: none; stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; }
  `;
  shadow.appendChild(style);

  const ICONS = {
    back: '<svg viewBox="0 0 24 24"><path d="M15 18l-6-6 6-6"/></svg>',
    fwd: '<svg viewBox="0 0 24 24"><path d="M9 18l6-6-6-6"/></svg>',
    reload: '<svg viewBox="0 0 24 24"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/></svg>',
    copy: '<svg viewBox="0 0 24 24"><rect x="9" y="9" width="13" height="13" rx="2"/><path d="M5 15H4a2 2 0 0 1-2-2V4a2 2 0 0 1 2-2h9a2 2 0 0 1 2 2v1"/></svg>',
    check: '<svg viewBox="0 0 24 24"><path d="M20 6L9 17l-5-5"/></svg>',
    chat: '<svg viewBox="0 0 24 24"><path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z"/></svg>',
    ext: '<svg viewBox="0 0 24 24"><path d="M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6"/><path d="M15 3h6v6"/><path d="M10 14L21 3"/></svg>',
    close: '<svg viewBox="0 0 24 24"><path d="M18 6L6 18"/><path d="M6 6l12 12"/></svg>'
  };

  function makeBtn(icon, title, onClick) {
    const b = document.createElement("button");
    b.type = "button";
    b.className = "btn";
    b.title = title;
    b.setAttribute("aria-label", title);
    b.innerHTML = icon;
    b.addEventListener("click", onClick);
    return b;
  }

  function flashCheck(btn, origIcon) {
    btn.classList.add("ok");
    btn.innerHTML = ICONS.check;
    clearTimeout(btn.__t);
    btn.__t = setTimeout(function() {
      btn.classList.remove("ok");
      btn.innerHTML = origIcon;
    }, 1200);
  }

  const rail = document.createElement("header");
  rail.className = "rail";

  rail.addEventListener("mousedown", function(e) {
    if (!IS_MAC || e.button !== 0 || e.detail !== 1) return;
    if (e.target && e.target.closest && e.target.closest("button,input,form,a")) return;
    postRaw("wails:drag");
  });
  rail.addEventListener("dblclick", function(e) {
    if (!IS_MAC || e.button !== 0) return;
    if (e.target && e.target.closest && e.target.closest("button,input,form,a")) return;
    postRaw("wails:drag:doubleclick");
  });

  const leftGroup = document.createElement("div");
  leftGroup.className = "group";
  const btnBack = makeBtn(ICONS.back, {{BACK_LBL_Q}} + " (" + MOD + "[)", function() { window.history.back(); });
  const btnFwd = makeBtn(ICONS.fwd, {{FWD_LBL_Q}} + " (" + MOD + "])", function() { window.history.forward(); });
  const btnReload = makeBtn(ICONS.reload, {{RELOAD_LBL_Q}} + " (" + MOD + "R)", function() { window.location.reload(); });
  leftGroup.appendChild(btnBack);
  leftGroup.appendChild(btnFwd);
  leftGroup.appendChild(btnReload);

  const center = document.createElement("div");
  center.className = "center";

  const urlBtn = document.createElement("button");
  urlBtn.type = "button";
  urlBtn.className = "url-btn";
  urlBtn.title = {{EDIT_URL_LBL_Q}} + " (" + MOD + "L)";

  const urlForm = document.createElement("form");
  urlForm.className = "url-form";
  const urlInput = document.createElement("input");
  urlInput.type = "text";
  urlInput.className = "url-input";
  urlInput.autocomplete = "off";
  urlInput.spellcheck = false;
  urlForm.appendChild(urlInput);

  center.appendChild(urlBtn);
  center.appendChild(urlForm);

  const rightGroup = document.createElement("div");
  rightGroup.className = "group";

  const btnCopy = makeBtn(ICONS.copy, {{COPY_LBL_Q}}, function() {
    const href = window.location.href;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(href).then(function() { flashCheck(btnCopy, ICONS.copy); }).catch(function(){});
    }
  });

  const btnChat = makeBtn(ICONS.chat, {{CHAT_LBL_Q}}, function() {
    post({ action: "send-to-chat", url: window.location.href, title: document.title || "" });
    flashCheck(btnChat, ICONS.chat);
  });

  const btnExt = makeBtn(ICONS.ext, {{EXT_LBL_Q}} + " (" + MOD + "O)", function() {
    post({ action: "open-external", url: window.location.href });
  });

  const sep = document.createElement("span");
  sep.className = "sep";

  const btnClose = makeBtn(ICONS.close, {{CLOSE_LBL_Q}} + " (" + MOD + "W)", function() {
    post({ action: "close" });
  });

  rightGroup.appendChild(btnCopy);
  rightGroup.appendChild(btnChat);
  rightGroup.appendChild(btnExt);
  rightGroup.appendChild(sep);
  rightGroup.appendChild(btnClose);

  function formatDisplayURL(raw) {
    try {
      const u = new URL(raw);
      const path = (u.pathname && u.pathname !== "/") ? u.pathname : "";
      return u.host + path;
    } catch (_) {
      return raw;
    }
  }

  function startEdit() {
    urlInput.value = window.location.href;
    urlBtn.classList.add("editing");
    urlForm.classList.add("editing");
    urlInput.focus();
    urlInput.select();
  }

  function stopEdit() {
    urlBtn.classList.remove("editing");
    urlForm.classList.remove("editing");
  }

  urlBtn.addEventListener("click", startEdit);
  urlInput.addEventListener("blur", stopEdit);
  urlInput.addEventListener("keydown", function(e) {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      stopEdit();
    }
  });
  urlForm.addEventListener("submit", function(e) {
    e.preventDefault();
    const val = (urlInput.value || "").trim();
    stopEdit();
    if (!val) return;
    post({ action: "navigate", url: val });
  });

  window.addEventListener("__clowder_qb_focus_url", startEdit);
  window.addEventListener("__clowder_qb_theme", function(e) {
    const d = e && e.detail ? e.detail : null;
    if (!d) return;
    if (d.dark) {
      rail.classList.add("is-dark");
      document.documentElement.style.setProperty("--clowder-qb-sb", "rgba(255, 244, 232, 0.18)");
      document.documentElement.style.setProperty("--clowder-qb-sb-hover", "rgba(255, 244, 232, 0.32)");
      document.documentElement.style.setProperty("--clowder-qb-sb-active", "rgba(255, 244, 232, 0.44)");
    } else {
      rail.classList.remove("is-dark");
      document.documentElement.style.setProperty("--clowder-qb-sb", "rgba(74, 56, 38, 0.16)");
      document.documentElement.style.setProperty("--clowder-qb-sb-hover", "rgba(74, 56, 38, 0.30)");
      document.documentElement.style.setProperty("--clowder-qb-sb-active", "rgba(74, 56, 38, 0.42)");
    }
    if (d.shell) rail.style.setProperty("--qb-shell", d.shell);
  });

  rail.appendChild(leftGroup);
  rail.appendChild(center);
  rail.appendChild(rightGroup);
  shadow.appendChild(rail);

  let lastSynced = "";
  function syncState() {
    const href = window.location.href;
    const title = document.title || "";
    urlBtn.textContent = formatDisplayURL(href);
    const key = href + "\n" + title;
    if (key !== lastSynced) {
      lastSynced = key;
      post({ action: "sync", url: href, title: title });
    }
  }

  function mount() {
    const parent = document.documentElement || document.body;
    if (!parent || document.getElementById("__clowder_qb_host")) return;
    parent.appendChild(host);
    syncState();
  }

  if (document.documentElement) {
    mount();
  } else {
    document.addEventListener("DOMContentLoaded", mount, { once: true });
  }

  // Track SPA navigations & title updates (GitHub Turbo, Next.js, etc.).
  const origPush = history.pushState;
  const origReplace = history.replaceState;
  if (origPush) {
    history.pushState = function() {
      const r = origPush.apply(this, arguments);
      setTimeout(syncState, 0);
      return r;
    };
  }
  if (origReplace) {
    history.replaceState = function() {
      const r = origReplace.apply(this, arguments);
      setTimeout(syncState, 0);
      return r;
    };
  }
  window.addEventListener("popstate", syncState);
  window.addEventListener("hashchange", syncState);

  try {
    const titleEl = document.querySelector("title");
    if (titleEl && typeof MutationObserver !== "undefined") {
      new MutationObserver(syncState).observe(titleEl, { childList: true, characterData: true, subtree: true });
    }
  } catch (_) {}
})();