import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import {
  activateDialogFocusTrap,
  getFocusableElements,
  handleDialogTabKeyDown,
  hasBlockingOverlay,
  recoverFocusAfterDisable,
} from "../src/lib/dialogFocus.ts";
import { DEFAULT_NOTIFICATION_PREFS } from "../src/lib/notifications.ts";

class FakeElement {
  tagName: string;
  id = "";
  attrs = new Map<string, string>();
  children: FakeElement[] = [];
  parentElement: FakeElement | null = null;
  hidden = false;
  disabled = false;
  type = "";
  name = "";
  checked = false;
  isConnected = true;
  style: { display?: string; visibility?: string } = {};
  ownerDocument: FakeDocument;

  constructor(doc: FakeDocument, tagName: string, attrs?: Record<string, string>) {
    this.ownerDocument = doc;
    this.tagName = tagName.toUpperCase();
    if (attrs) {
      for (const [k, v] of Object.entries(attrs)) {
        this.setAttribute(k, v);
      }
    }
  }

  get tabIndex(): number {
    const raw = this.attrs.get("tabindex");
    if (raw !== undefined) {
      const parsed = Number.parseInt(raw, 10);
      return Number.isNaN(parsed) ? 0 : parsed;
    }
    if (["BUTTON", "INPUT", "SELECT", "TEXTAREA", "A", "AREA", "SUMMARY", "IFRAME"].includes(this.tagName)) {
      return 0;
    }
    return -1;
  }

  setAttribute(name: string, value: string): void {
    const key = name.toLowerCase();
    this.attrs.set(key, value);
    if (key === "id") this.id = value;
    if (key === "disabled") this.disabled = true;
    if (key === "hidden") this.hidden = true;
    if (key === "type") this.type = value;
    if (key === "name") this.name = value;
  }

  removeAttribute(name: string): void {
    const key = name.toLowerCase();
    this.attrs.delete(key);
    if (key === "disabled") this.disabled = false;
    if (key === "hidden") this.hidden = false;
  }

  getAttribute(name: string): string | null {
    return this.attrs.get(name.toLowerCase()) ?? null;
  }

  hasAttribute(name: string): boolean {
    return this.attrs.has(name.toLowerCase());
  }

  appendChild(child: FakeElement): FakeElement {
    if (child.parentElement) {
      child.parentElement.removeChild(child);
    }
    child.parentElement = this;
    child.setConnectedTree(this.isConnected);
    this.children.push(child);
    return child;
  }

  removeChild(child: FakeElement): void {
    const idx = this.children.indexOf(child);
    if (idx >= 0) {
      this.children.splice(idx, 1);
      child.parentElement = null;
      child.setConnectedTree(false);
    }
  }

  private setConnectedTree(connected: boolean): void {
    this.isConnected = connected;
    for (const c of this.children) c.setConnectedTree(connected);
  }

  contains(target: unknown): boolean {
    let curr = target as FakeElement | null;
    while (curr) {
      if (curr === this) return true;
      curr = curr.parentElement;
    }
    return false;
  }

  focus(): void {
    this.ownerDocument.activeElement = this;
  }

  matches(selector: string): boolean {
    const parts = selector.split(",").map((s) => s.trim()).filter(Boolean);
    return parts.some((part) => this.matchesSingle(part));
  }

  private matchesSingle(sel: string): boolean {
    if (sel === ":disabled") return this.disabled || this.hasAttribute("disabled");
    if (sel === "[hidden]") return this.hidden || this.hasAttribute("hidden");
    if (sel === "[inert]") return this.hasAttribute("inert");
    if (sel === "dialog[open]") return this.tagName === "DIALOG" && this.hasAttribute("open");
    if (sel === '[role="dialog"][aria-modal="true"]') {
      return this.getAttribute("role") === "dialog" && this.getAttribute("aria-modal") === "true";
    }
    if (sel === '[role="alertdialog"][aria-modal="true"]') {
      return this.getAttribute("role") === "alertdialog" && this.getAttribute("aria-modal") === "true";
    }
    if (sel === '[role="dialog"]') return this.getAttribute("role") === "dialog";
    if (sel === '[role="alertdialog"]') return this.getAttribute("role") === "alertdialog";
    if (sel === '[role="listbox"]') return this.getAttribute("role") === "listbox";
    if (sel === '[role="menu"]') return this.getAttribute("role") === "menu";
    if (sel === "a[href]") return this.tagName === "A" && this.hasAttribute("href");
    if (sel === "area[href]") return this.tagName === "AREA" && this.hasAttribute("href");
    if (sel === "button:not([disabled])") return this.tagName === "BUTTON" && !this.disabled && !this.hasAttribute("disabled");
    if (sel === 'input:not([disabled]):not([type="hidden"])') {
      return this.tagName === "INPUT" && !this.disabled && !this.hasAttribute("disabled") && this.type !== "hidden";
    }
    if (sel === "select:not([disabled])") return this.tagName === "SELECT" && !this.disabled && !this.hasAttribute("disabled");
    if (sel === "textarea:not([disabled])") return this.tagName === "TEXTAREA" && !this.disabled && !this.hasAttribute("disabled");
    if (sel === "summary") return this.tagName === "SUMMARY";
    if (sel === "iframe") return this.tagName === "IFRAME";
    if (sel === "audio[controls]") return this.tagName === "AUDIO" && this.hasAttribute("controls");
    if (sel === "video[controls]") return this.tagName === "VIDEO" && this.hasAttribute("controls");
    if (sel === '[contenteditable]:not([contenteditable="false"])') {
      return this.hasAttribute("contenteditable") && this.getAttribute("contenteditable") !== "false";
    }
    if (sel === '[tabindex]:not([tabindex="-1"])') {
      return this.hasAttribute("tabindex") && this.getAttribute("tabindex") !== "-1";
    }
    return false;
  }

  closest(selector: string): FakeElement | null {
    let curr: FakeElement | null = this;
    while (curr) {
      if (curr.matches(selector)) return curr;
      curr = curr.parentElement;
    }
    return null;
  }

  querySelectorAll(selector: string): FakeElement[] {
    const out: FakeElement[] = [];
    const walk = (node: FakeElement) => {
      for (const child of node.children) {
        if (child.matches(selector)) out.push(child);
        walk(child);
      }
    };
    walk(this);
    return out;
  }

  compareDocumentPosition(other: FakeElement): number {
    const order = this.ownerDocument.flatOrder();
    const a = order.indexOf(this);
    const b = order.indexOf(other);
    if (a < 0 || b < 0 || a === b) return 0;
    return b > a ? 4 : 2;
  }
}

class FakeDocument {
  documentElement: FakeElement;
  body: FakeElement;
  activeElement: FakeElement | null;
  defaultView = null;
  private listeners = new Map<string, Set<(e: KeyboardEvent) => void>>();

  constructor() {
    this.documentElement = new FakeElement(this, "html");
    this.body = new FakeElement(this, "body");
    this.documentElement.appendChild(this.body);
    this.activeElement = this.body;
  }

  createElement(tag: string, attrs?: Record<string, string>): FakeElement {
    return new FakeElement(this, tag, attrs);
  }

  querySelectorAll(selector: string): FakeElement[] {
    return this.documentElement.querySelectorAll(selector);
  }

  flatOrder(): FakeElement[] {
    const out: FakeElement[] = [];
    const walk = (node: FakeElement) => {
      out.push(node);
      for (const child of node.children) walk(child);
    };
    walk(this.documentElement);
    return out;
  }

  addEventListener(type: string, fn: (e: KeyboardEvent) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(fn);
  }

  removeEventListener(type: string, fn: (e: KeyboardEvent) => void): void {
    this.listeners.get(type)?.delete(fn);
  }

  dispatchKeyDown(init: {
    key: string;
    shiftKey?: boolean;
    ctrlKey?: boolean;
    altKey?: boolean;
    metaKey?: boolean;
    defaultPrevented?: boolean;
  }): { defaultPrevented: boolean } {
    const event = {
      key: init.key,
      shiftKey: Boolean(init.shiftKey),
      ctrlKey: Boolean(init.ctrlKey),
      altKey: Boolean(init.altKey),
      metaKey: Boolean(init.metaKey),
      defaultPrevented: Boolean(init.defaultPrevented),
      preventDefault() {
        this.defaultPrevented = true;
      },
    };
    for (const fn of Array.from(this.listeners.get("keydown") ?? [])) {
      fn(event as unknown as KeyboardEvent);
    }
    return event;
  }
}

test("busy menu and dialog controls hand off focus before or after native blur", () => {
  for (const role of ["menu", "dialog"]) {
    const doc = new FakeDocument();
    const layer = doc.body.appendChild(doc.createElement("div", { role }));
    const action = layer.appendChild(doc.createElement("button"));
    const fallback = layer.appendChild(doc.createElement("button"));
    const other = layer.appendChild(doc.createElement("button"));
    const outside = doc.body.appendChild(doc.createElement("button"));
    const recover = () => recoverFocusAfterDisable(layer as unknown as HTMLElement);

    action.focus();
    action.disabled = true;
    recover();
    assert.equal(doc.activeElement, fallback, "disabled action still owns focus");
    doc.body.focus();
    recover();
    assert.equal(doc.activeElement, fallback, "native blur already ran");
    for (const target of [other, outside]) {
      target.focus();
      recover();
      assert.equal(doc.activeElement, target, "preserve a newer focus target");
    }
  }
});

test("dialog focus trap moves focus into dialog on open, cycles Tab/Shift+Tab without leaking to background, and restores focus on close", () => {
  const doc = new FakeDocument();
  const sidebar = doc.createElement("aside");
  const bgTrigger = doc.createElement("button", { id: "bg-settings-btn" });
  const bgOther = doc.createElement("button", { id: "bg-other-btn" });
  sidebar.appendChild(bgTrigger);
  sidebar.appendChild(bgOther);
  doc.body.appendChild(sidebar);

  // Trigger button has focus before opening SettingsModal.
  bgTrigger.focus();
  assert.equal(doc.activeElement, bgTrigger);

  // Mount dialog with mixed focusable and non-focusable elements.
  const dialog = doc.createElement("div", {
    role: "dialog",
    "aria-modal": "true",
    tabindex: "-1",
  });
  const hiddenBtn = doc.createElement("button", { id: "hidden-btn", hidden: "" });
  const disabledBtn = doc.createElement("button", { id: "disabled-btn", disabled: "" });
  const negTabBtn = doc.createElement("button", { id: "neg-tab", tabindex: "-1" });
  const navGeneral = doc.createElement("button", { id: "nav-general" });
  const closeBtn = doc.createElement("button", { id: "close-btn" });
  const saveBtn = doc.createElement("button", { id: "save-btn" });
  dialog.appendChild(hiddenBtn);
  dialog.appendChild(disabledBtn);
  dialog.appendChild(negTabBtn);
  dialog.appendChild(navGeneral);
  dialog.appendChild(closeBtn);
  dialog.appendChild(saveBtn);
  doc.body.appendChild(dialog);

  const deactivate = activateDialogFocusTrap(
    dialog as unknown as HTMLElement,
    { doc: doc as unknown as Document },
  );

  try {
    // 1. Focus automatically moves into the first visible enabled control inside dialog.
    assert.equal(doc.activeElement, navGeneral);
    assert.deepEqual(
      getFocusableElements(dialog as unknown as HTMLElement, doc as unknown as Document),
      [navGeneral, closeBtn, saveBtn],
    );

    // 2. Shift+Tab from first element wraps to last element (never enters background sidebar).
    const shiftWrap = doc.dispatchKeyDown({ key: "Tab", shiftKey: true });
    assert.equal(shiftWrap.defaultPrevented, true);
    assert.equal(doc.activeElement, saveBtn);

    // 3. Tab from last element wraps to first element.
    const fwdWrap = doc.dispatchKeyDown({ key: "Tab" });
    assert.equal(fwdWrap.defaultPrevented, true);
    assert.equal(doc.activeElement, navGeneral);

    // 4. Tab from a middle element is not intercepted (lets browser advance naturally).
    closeBtn.focus();
    const middleTab = doc.dispatchKeyDown({ key: "Tab" });
    assert.equal(middleTab.defaultPrevented, false);

    // 5. Modifier shortcuts (Ctrl+Tab / Alt+Tab / Meta+Tab) are not hijacked.
    saveBtn.focus();
    assert.equal(doc.dispatchKeyDown({ key: "Tab", ctrlKey: true }).defaultPrevented, false);
    assert.equal(doc.dispatchKeyDown({ key: "Tab", altKey: true }).defaultPrevented, false);
    assert.equal(doc.dispatchKeyDown({ key: "Tab", metaKey: true }).defaultPrevented, false);

    // 6. If focus drifts to background sidebar or body, Tab/Shift+Tab pulls it back into dialog.
    bgOther.focus();
    const pullFwd = doc.dispatchKeyDown({ key: "Tab" });
    assert.equal(pullFwd.defaultPrevented, true);
    assert.equal(doc.activeElement, navGeneral);

    doc.activeElement = doc.body;
    const pullBack = doc.dispatchKeyDown({ key: "Tab", shiftKey: true });
    assert.equal(pullBack.defaultPrevented, true);
    assert.equal(doc.activeElement, saveBtn);

    // 7. If focus is on the dialog container itself (tabIndex=-1), Shift+Tab wraps to last and Tab moves to first.
    dialog.focus();
    const containerBack = doc.dispatchKeyDown({ key: "Tab", shiftKey: true });
    assert.equal(containerBack.defaultPrevented, true);
    assert.equal(doc.activeElement, saveBtn);

    dialog.focus();
    const containerFwd = doc.dispatchKeyDown({ key: "Tab" });
    assert.equal(containerFwd.defaultPrevented, true);
    assert.equal(doc.activeElement, navGeneral);
  } finally {
    // 8. Closing restores focus reliably to the original background trigger button.
    doc.body.removeChild(dialog);
    doc.activeElement = doc.body;
    deactivate();
  }

  assert.equal(doc.activeElement, bgTrigger);
});

test("dialog focus trap respects explicit initialFocus (e.g. initialFocusMemberAdd) and falls back to container when empty", () => {
  const doc = new FakeDocument();
  const trigger = doc.createElement("button", { id: "open-members" });
  doc.body.appendChild(trigger);
  trigger.focus();

  const dialog = doc.createElement("div", {
    role: "dialog",
    "aria-modal": "true",
    tabindex: "-1",
  });
  const navBtn = doc.createElement("button", { id: "nav-members" });
  const addMemberBtn = doc.createElement("button", { id: "add-member" });
  dialog.appendChild(navBtn);
  dialog.appendChild(addMemberBtn);
  doc.body.appendChild(dialog);

  const deactivatePreferred = activateDialogFocusTrap(
    dialog as unknown as HTMLElement,
    {
      initialFocus: addMemberBtn as unknown as HTMLElement,
      doc: doc as unknown as Document,
    },
  );
  assert.equal(doc.activeElement, addMemberBtn);
  deactivatePreferred();
  assert.equal(doc.activeElement, trigger);

  // Empty dialog falls back to container (tabIndex=-1) and traps Tab on container.
  const emptyDialog = doc.createElement("div", {
    role: "dialog",
    "aria-modal": "true",
    tabindex: "-1",
  });
  doc.body.appendChild(emptyDialog);
  const deactivateEmpty = activateDialogFocusTrap(
    emptyDialog as unknown as HTMLElement,
    { doc: doc as unknown as Document },
  );
  try {
    assert.equal(doc.activeElement, emptyDialog);
    const tabEv = doc.dispatchKeyDown({ key: "Tab" });
    assert.equal(tabEv.defaultPrevented, true);
    assert.equal(doc.activeElement, emptyDialog);
  } finally {
    deactivateEmpty();
  }
  assert.equal(doc.activeElement, trigger);
});

test("stacked submodals (AddAccountModal / HarnessLoginModal) and floating popovers (ModelPickerPopover / FactoryResetModal) do not conflict with SettingsModal trap", () => {
  const doc = new FakeDocument();
  const settingsTrigger = doc.createElement("button", { id: "settings-trigger" });
  doc.body.appendChild(settingsTrigger);
  settingsTrigger.focus();

  const settingsDialog = doc.createElement("div", {
    role: "dialog",
    "aria-modal": "true",
    tabindex: "-1",
  });
  const settingsNavBtn = doc.createElement("button", { id: "settings-nav" });
  const openAddAccountBtn = doc.createElement("button", { id: "open-add-account" });
  settingsDialog.appendChild(settingsNavBtn);
  settingsDialog.appendChild(openAddAccountBtn);
  doc.body.appendChild(settingsDialog);

  const deactivateSettings = activateDialogFocusTrap(
    settingsDialog as unknown as HTMLElement,
    { doc: doc as unknown as Document },
  );

  try {
    assert.equal(doc.activeElement, settingsNavBtn);

    // 1. Nested managed submodal (AddAccountModal inside SettingsModal).
    openAddAccountBtn.focus();
    const submodal = doc.createElement("div", {
      role: "dialog",
      "aria-modal": "true",
      tabindex: "-1",
    });
    const subFirst = doc.createElement("button", { id: "sub-first" });
    const subLast = doc.createElement("button", { id: "sub-last" });
    submodal.appendChild(subFirst);
    submodal.appendChild(subLast);
    settingsDialog.appendChild(submodal);

    const deactivateSub = activateDialogFocusTrap(
      submodal as unknown as HTMLElement,
      { doc: doc as unknown as Document },
    );
    assert.equal(doc.activeElement, subFirst);
    assert.equal(
      hasBlockingOverlay(
        settingsDialog as unknown as HTMLElement,
        doc.activeElement as unknown as Element,
        doc as unknown as Document,
      ),
      true,
    );

    // Tab wraps strictly inside submodal, never jumps into settingsDialog.
    subLast.focus();
    const subWrap = doc.dispatchKeyDown({ key: "Tab" });
    assert.equal(subWrap.defaultPrevented, true);
    assert.equal(doc.activeElement, subFirst);

    // Closing submodal restores focus to openAddAccountBtn inside settingsDialog.
    settingsDialog.removeChild(submodal);
    doc.activeElement = doc.body;
    deactivateSub();
    assert.equal(doc.activeElement, openAddAccountBtn);

    // SettingsModal trap is active again.
    const settingsWrap = doc.dispatchKeyDown({ key: "Tab" });
    assert.equal(settingsWrap.defaultPrevented, true);
    assert.equal(doc.activeElement, settingsNavBtn);

    // 2. Portaled floating popover outside SettingsModal (ModelPickerPopover role="dialog").
    const modelPopover = doc.createElement("div", { role: "dialog" });
    const modelSearchInput = doc.createElement("input", { id: "model-search" });
    modelPopover.appendChild(modelSearchInput);
    doc.body.appendChild(modelPopover);
    modelSearchInput.focus();

    const popTab = doc.dispatchKeyDown({ key: "Tab" });
    assert.equal(popTab.defaultPrevented, false);
    assert.equal(doc.activeElement, modelSearchInput);
    doc.body.removeChild(modelPopover);

    // 3. Unmanaged native <dialog open> (FactoryResetModal) yields cleanly.
    const nativeDialog = doc.createElement("dialog", { open: "" });
    const nativeCancel = doc.createElement("button", { id: "native-cancel" });
    nativeDialog.appendChild(nativeCancel);
    doc.body.appendChild(nativeDialog);
    nativeCancel.focus();

    const nativeTab = doc.dispatchKeyDown({ key: "Tab" });
    assert.equal(nativeTab.defaultPrevented, false);
    assert.equal(doc.activeElement, nativeCancel);
    doc.body.removeChild(nativeDialog);

    // 4. Unmanaged sibling aria-modal dialog mounted after SettingsModal (e.g. SearchModal / UpdateModal) yields cleanly.
    const siblingModal = doc.createElement("div", {
      role: "dialog",
      "aria-modal": "true",
    });
    const siblingInput = doc.createElement("input", { id: "sibling-input" });
    siblingModal.appendChild(siblingInput);
    doc.body.appendChild(siblingModal);
    siblingInput.focus();

    const siblingTab = doc.dispatchKeyDown({ key: "Tab" });
    assert.equal(siblingTab.defaultPrevented, false);
    assert.equal(doc.activeElement, siblingInput);
    doc.body.removeChild(siblingModal);
  } finally {
    doc.body.removeChild(settingsDialog);
    doc.activeElement = doc.body;
    deactivateSettings();
  }

  // Closing SettingsModal restores focus all the way back to the original sidebar trigger.
  assert.equal(doc.activeElement, settingsTrigger);
});

test("focus trap skips unchecked radio peers and ignores restore when trigger was detached or focus moved intentionally", () => {
  const doc = new FakeDocument();
  const trigger = doc.createElement("button", { id: "trigger" });
  const composer = doc.createElement("textarea", { id: "composer" });
  doc.body.appendChild(trigger);
  doc.body.appendChild(composer);
  trigger.focus();

  const dialog = doc.createElement("div", {
    role: "dialog",
    "aria-modal": "true",
    tabindex: "-1",
  });
  const radioA = doc.createElement("input", { type: "radio", name: "theme", id: "r-a" });
  const radioB = doc.createElement("input", { type: "radio", name: "theme", id: "r-b" });
  radioA.checked = true;
  const doneBtn = doc.createElement("button", { id: "done" });
  dialog.appendChild(radioA);
  dialog.appendChild(radioB);
  dialog.appendChild(doneBtn);
  doc.body.appendChild(dialog);

  const focusables = getFocusableElements(
    dialog as unknown as HTMLElement,
    doc as unknown as Document,
  );
  assert.deepEqual(focusables, [radioA, doneBtn]);

  // If focus moved intentionally to an unrelated interactive control outside dialog (e.g. composer),
  // closing dialog must not yank focus back to trigger.
  const deactivate = activateDialogFocusTrap(
    dialog as unknown as HTMLElement,
    { doc: doc as unknown as Document },
  );
  composer.focus();
  deactivate();
  assert.equal(doc.activeElement, composer);

  // If the original trigger is detached before closing, restoration is safely skipped.
  const detachedTrigger = doc.createElement("button", { id: "detached-trigger" });
  doc.body.appendChild(detachedTrigger);
  detachedTrigger.focus();
  const deactivateDetached = activateDialogFocusTrap(
    dialog as unknown as HTMLElement,
    { doc: doc as unknown as Document },
  );
  doc.body.removeChild(detachedTrigger);
  doc.activeElement = doc.body;
  deactivateDetached();
  assert.equal(doc.activeElement, doc.body);

  // If handleDialogTabKeyDown sees defaultPrevented=true, it does nothing.
  const prevented = {
    key: "Tab",
    shiftKey: false,
    altKey: false,
    ctrlKey: false,
    metaKey: false,
    defaultPrevented: true,
    preventDefault() {},
  };
  assert.equal(
    handleDialogTabKeyDown(
      prevented as unknown as KeyboardEvent,
      dialog as unknown as HTMLElement,
      doc as unknown as Document,
    ),
    false,
  );
});

test("SettingsModal, AddAccountModal, and HarnessLoginModal render aria-modal='true' and tabIndex='-1'", async () => {
  const vite = await createServer({
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true },
    esbuild: { jsx: "automatic" },
  });

  try {
    const { SettingsModal } = await vite.ssrLoadModule("/src/components/SettingsModal.tsx");
    const { AddAccountModal } = await vite.ssrLoadModule("/src/components/accounts/AddAccountModal.tsx");
    const { HarnessLoginModal } = await vite.ssrLoadModule("/src/ui/HarnessLoginModal.tsx");

    const settingsHtml = renderToStaticMarkup(
      createElement(SettingsModal, {
        onMigrationStarted: () => {},
        agents: [],
        projects: [],
        themePref: "system",
        uiStyle: "catcafe",
        localePref: "zh-CN",
        resolvedLocale: "zh-CN",
        newTopicButtonPosition: "sidebar",
        replyFoldMode: "auto",
        notificationPrefs: DEFAULT_NOTIFICATION_PREFS,
        onChangeTheme: () => {},
        onChangeUIStyle: () => {},
        onChangeLocale: () => {},
        onChangeNewTopicButtonPosition: () => {},
        onChangeReplyFoldMode: () => {},
        onChangeNotificationPrefs: () => {},
        onAgentsChanged: () => {},
        onRegisterProject: async () => {},
        onOpenWorks: () => {},
        onFeedbackOpenTopic: () => {},
        onFeedbackCreateAnalysisTopic: async () => ({ id: "t1", title: "t" }),
        onClose: () => {},
      }),
    );
    assert.match(settingsHtml, /class="settings-modal"[^>]*role="dialog"[^>]*aria-modal="true"[^>]*tabindex="-1"/i);

    const addAccountHtml = renderToStaticMarkup(
      createElement(AddAccountModal, {
        request: {
          entityKind: "account",
          adapterId: "codex",
          lockAdapter: false,
          presetAlias: "",
          keyTargetProvider: null,
        },
        snap: null,
        adapterMap: new Map(),
        addableAdapters: [],
        providerPresets: [],
        providerTargets: [],
        onClose: () => {},
        onOpenCLITools: () => {},
        onApplySnap: () => {},
        onSelectAdapter: () => {},
        onSelectProvider: () => {},
        onReloadAccounts: async () => {},
        onImportMagpie: async () => ({ imported: 0 }),
        onNotice: () => {},
      }),
    );
    assert.match(addAccountHtml, /class="acct-submodal"[^>]*role="dialog"[^>]*aria-modal="true"[^>]*tabindex="-1"/i);

    const loginHtml = renderToStaticMarkup(
      createElement(HarnessLoginModal, {
        request: { adapter: "codex" },
        onClose: () => {},
      }),
    );
    assert.match(loginHtml, /class="modal-backdrop"[^>]*role="dialog"[^>]*aria-modal="true"[^>]*tabindex="-1"/i);
  } finally {
    await vite.close();
  }
});
