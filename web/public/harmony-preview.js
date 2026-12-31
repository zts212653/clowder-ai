// Runs in an opaque, sandboxed work document. It has no access to the native port.
// The parent treats even this request as untrusted and asks the user separately.
(() => {
  if (window.parent === window) return;
  const app = "https://clowder.localhost";
  // A detached <a>.click() never reaches document. Keep the Blob only for the
  // lifetime of its local URL, since many exports revoke it immediately.
  const exports = new Map();
  const create = URL.createObjectURL.bind(URL);
  const revoke = URL.revokeObjectURL.bind(URL);
  URL.createObjectURL = file => {
    const url = create(file);
    if (file instanceof Blob) exports.set(url, file);
    return url;
  };
  URL.revokeObjectURL = url => { exports.delete(String(url)); revoke(url); };
  const offerExport = a => {
    if (!a.hasAttribute("download") || !navigator.userActivation?.isActive) return false;
    const blob = exports.get(a.href);
    if (!blob) return false;
    parent.postMessage(blob.size > 8 * 1024 * 1024 ? { type: "work-too-large" }
      : { type: "work-blob", blob, name: a.download || "download" }, app);
    return true;
  };
  const click = HTMLAnchorElement.prototype.click;
  HTMLAnchorElement.prototype.click = function () {
    if (!offerExport(this)) click.call(this);
  };
  const modal = () => [...document.querySelectorAll('dialog[open],[role="dialog"][aria-modal="true"]')]
    .reverse().find(el => el.getClientRects().length && getComputedStyle(el).visibility === "visible");
  let modalOpen = false;
  const checkModal = () => {
    const open = Boolean(modal());
    if (open === modalOpen) return;
    modalOpen = open;
    parent.postMessage({ type: "work-modal", open }, app);
  };
  window.addEventListener("message", event => {
    if (event.source !== parent || event.origin !== app || event.data !== "work-dismiss") return;
    const top = modal();
    if (top instanceof HTMLDialogElement) {
      if (top.dispatchEvent(new Event("cancel", { cancelable: true }))) top.close();
    } else if (top) {
      top.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", bubbles: true }));
    }
    requestAnimationFrame(checkModal);
  });
  document.addEventListener("toggle", () => requestAnimationFrame(checkModal), true);
  document.addEventListener("click", event => {
    if (event.isTrusted) requestAnimationFrame(checkModal);
    if (!event.isTrusted || event.defaultPrevented || event.button !== 0) return;
    const a = event.target?.closest?.("a[href]");
    if (!a) return;
    if (offerExport(a)) { event.preventDefault(); return; }
    const href = a.href;
    if (typeof href !== "string") return;
    const file = a.hasAttribute("download") && href.startsWith("data:");
    if (!file && !/^https?:\/\//i.test(href)) return;
    if (!file && (a.hostname === "clowder.localhost" || a.getAttribute("href")?.startsWith("#"))) return;
    event.preventDefault();
    if (href.length > (file ? 8 * 1024 * 1024 : 4096)) {
      parent.postMessage({ type: "work-too-large" }, "https://clowder.localhost");
      return;
    }
    parent.postMessage({ type: "work-action", href, name: file ? a.download || "download" : "" },
      "https://clowder.localhost");
  }, true);
})();
