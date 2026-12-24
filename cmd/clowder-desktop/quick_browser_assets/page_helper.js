(function(){
  if (!window.location || (window.location.protocol !== "http:" && window.location.protocol !== "https:")) return;
  if (window.__clowderQBHelperInstalled) return;
  window.__clowderQBHelperInstalled = true;

  const TOKEN = {{TOKEN_JSON}};

  function post(payload) {
    const raw = JSON.stringify(Object.assign({ __clowderQB: 1, token: TOKEN }, payload));
    try {
      if (window.webkit && window.webkit.messageHandlers && window.webkit.messageHandlers.external) {
        window.webkit.messageHandlers.external.postMessage(raw);
      } else if (window.chrome && window.chrome.webview && typeof window.chrome.webview.postMessage === "function") {
        window.chrome.webview.postMessage(raw);
      }
    } catch (_) {}
  }

  // Open target="_blank", Cmd/Ctrl+click, and window.open links in a new tab
  // inside the Quick Browser window instead of silently dropping them.
  document.addEventListener("click", function(e) {
    if (e.defaultPrevented || e.button !== 0 || e.shiftKey || e.altKey) return;
    const el = e.target && e.target.closest ? e.target.closest("a[href]") : null;
    if (!el || el.hasAttribute("download")) return;
    const target = (el.getAttribute("target") || "").trim().toLowerCase();
    const wantNewTab = target === "_blank" || e.metaKey || e.ctrlKey;
    if (!wantNewTab) return;
    const href = el.href;
    if (!href || !/^https?:\/\//i.test(href)) return;
    e.preventDefault();
    post({ action: "new-tab", url: href });
  }, true);

  const origOpen = window.open;
  window.open = function(url, target, features) {
    if (typeof url === "string" && /^https?:\/\//i.test(url.trim())) {
      post({ action: "new-tab", url: url.trim() });
      return window;
    }
    return origOpen ? origOpen.call(window, url, target, features) : null;
  };

  if (!document.getElementById("__clowder_qb_page_style")) {
    const pageStyle = document.createElement("style");
    pageStyle.id = "__clowder_qb_page_style";
    pageStyle.textContent =
      "html,body{scrollbar-width:thin !important;scrollbar-color:var(--clowder-qb-sb,rgba(74,56,38,0.22)) transparent !important;}" +
      "*::-webkit-scrollbar{width:8px !important;height:8px !important;}" +
      "*::-webkit-scrollbar-track,*::-webkit-scrollbar-corner{background:transparent !important;}" +
      "*::-webkit-scrollbar-button{display:none !important;width:0 !important;height:0 !important;}" +
      "*::-webkit-scrollbar-thumb{background-color:var(--clowder-qb-sb,rgba(74,56,38,0.18)) !important;background-clip:content-box !important;border:2px solid transparent !important;border-radius:999px !important;min-height:32px !important;min-width:32px !important;}" +
      "*::-webkit-scrollbar-thumb:hover{background-color:var(--clowder-qb-sb-hover,rgba(74,56,38,0.32)) !important;border-width:1px !important;}" +
      "*::-webkit-scrollbar-thumb:active{background-color:var(--clowder-qb-sb-active,rgba(74,56,38,0.44)) !important;border-width:1px !important;}" +
      "@media(prefers-color-scheme:dark){:root{--clowder-qb-sb:rgba(255,244,232,0.22);--clowder-qb-sb-hover:rgba(255,244,232,0.36);--clowder-qb-sb-active:rgba(255,244,232,0.48);}}";
    (document.head || document.documentElement).appendChild(pageStyle);
  }

  window.addEventListener("__clowder_qb_theme", function(e) {
    const d = e && e.detail ? e.detail : null;
    if (!d) return;
    if (d.dark) {
      document.documentElement.style.setProperty("--clowder-qb-sb", "rgba(255, 244, 232, 0.18)");
      document.documentElement.style.setProperty("--clowder-qb-sb-hover", "rgba(255, 244, 232, 0.32)");
      document.documentElement.style.setProperty("--clowder-qb-sb-active", "rgba(255, 244, 232, 0.44)");
    } else {
      document.documentElement.style.setProperty("--clowder-qb-sb", "rgba(74, 56, 38, 0.16)");
      document.documentElement.style.setProperty("--clowder-qb-sb-hover", "rgba(74, 56, 38, 0.30)");
      document.documentElement.style.setProperty("--clowder-qb-sb-active", "rgba(74, 56, 38, 0.42)");
    }
  });

  let lastSynced = "";
  function syncState() {
    const href = window.location.href;
    const title = document.title || "";
    const key = href + "\n" + title;
    if (key !== lastSynced) {
      lastSynced = key;
      post({ action: "sync", url: href, title: title });
    }
  }
  syncState();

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