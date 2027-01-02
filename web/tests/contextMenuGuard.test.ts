import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import ts from "typescript";
import {
  buildStandardEditMenuEntries,
  closeContextMenu,
  dispatchDocumentContextMenu,
  getContextMenuState,
  resolveContextMenuKeyEvent,
} from "../src/lib/contextMenu.ts";

const SRC_DIR = path.resolve(import.meta.dirname, "../src");

function listTsxRelPaths(): string[] {
  return (fs.readdirSync(SRC_DIR, { recursive: true }) as string[])
    .filter((p) => typeof p === "string" && p.endsWith(".tsx"))
    .map((p) => p.split(path.sep).join("/"))
    .sort();
}

const parsedSourceCache = new Map<string, ts.SourceFile>();

function parseSource(relPath: string, preReadText?: string): ts.SourceFile {
  const cached = parsedSourceCache.get(relPath);
  if (cached) return cached;
  const full = path.join(SRC_DIR, relPath);
  const text = preReadText ?? fs.readFileSync(full, "utf8");
  const sf = ts.createSourceFile(
    full,
    text,
    ts.ScriptTarget.Latest,
    false,
    full.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  parsedSourceCache.set(relPath, sf);
  return sf;
}

function calleeName(expr: ts.Expression): string {
  if (ts.isIdentifier(expr)) return expr.text;
  if (ts.isPropertyAccessExpression(expr)) return expr.name.text;
  return "";
}

function collectCallNames(node: ts.Node): Set<string> {
  const calls = new Set<string>();
  const visit = (n: ts.Node) => {
    if (ts.isCallExpression(n)) {
      const name = calleeName(n.expression);
      if (name) calls.add(name);
    }
    ts.forEachChild(n, visit);
  };
  visit(node);
  return calls;
}

function hasJsxElementNamed(sf: ts.SourceFile, tagName: string): boolean {
  let found = false;
  const visit = (n: ts.Node) => {
    if (found) return;
    if (
      (ts.isJsxSelfClosingElement(n) || ts.isJsxOpeningElement(n)) &&
      ts.isIdentifier(n.tagName) &&
      n.tagName.text === tagName
    ) {
      found = true;
      return;
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return found;
}

function hasJsxAttr(sf: ts.SourceFile, attrName: string): boolean {
  let found = false;
  const visit = (n: ts.Node) => {
    if (found) return;
    if (ts.isJsxAttribute(n) && ts.isIdentifier(n.name) && n.name.text === attrName) {
      found = true;
      return;
    }
    ts.forEachChild(n, visit);
  };
  visit(sf);
  return found;
}

const noop = () => {};
const testHandlers = {
  buildEditableItems: (_target: unknown, decision: { canCut: boolean; canCopy: boolean; canPaste: boolean; canSelectAll: boolean }) =>
    buildStandardEditMenuEntries({
      labels: { cut: "Cut", copy: "Copy", paste: "Paste", selectAll: "Select all" },
      ...decision,
      onCut: noop,
      onCopy: noop,
      onPaste: noop,
      onSelectAll: noop,
    }),
  buildLinkItems: () => [{ kind: "item" as const, id: "link-open", label: "Open", onSelect: noop }],
  buildSelectionItems: () => [{ kind: "item" as const, id: "selection-copy", label: "Copy", onSelect: noop }],
  labels: { editable: "Edit", link: "Link", selection: "Selection" },
};

test("behavior guard: document contextmenu gate cancels native menus on blank/field/link/selection and honors Alt+Shift", () => {
  closeContextMenu();
  try {
    // 1. Blank UI surface suppresses browser native context menu without opening an empty menu.
    let prevented = false;
    dispatchDocumentContextMenu(
      {
        defaultPrevented: false,
        altKey: false,
        shiftKey: false,
        clientX: 40,
        clientY: 50,
        preventDefault: () => {
          prevented = true;
        },
      },
      { editable: null, linkUrl: null, selectedText: "" },
      testHandlers,
    );
    assert.equal(prevented, true, "blank chrome right-click must call preventDefault()");
    assert.equal(getContextMenuState(), null);

    // 2. Plain text selection opens Copy menu and cancels native menu.
    prevented = false;
    dispatchDocumentContextMenu(
      {
        defaultPrevented: false,
        altKey: false,
        shiftKey: false,
        clientX: 120,
        clientY: 90,
        preventDefault: () => {
          prevented = true;
        },
      },
      { editable: null, linkUrl: null, selectedText: "selected text" },
      testHandlers,
    );
    assert.equal(prevented, true);
    assert.deepEqual(
      getContextMenuState()?.items.filter((i) => i.kind === "item").map((i) => i.id),
      ["selection-copy"],
    );

    // 3. Editable input opens standard 4-item edit menu and cancels native menu.
    prevented = false;
    dispatchDocumentContextMenu(
      {
        defaultPrevented: false,
        altKey: false,
        shiftKey: false,
        clientX: 200,
        clientY: 100,
        preventDefault: () => {
          prevented = true;
        },
      },
      {
        editable: {
          target: null,
          snapshot: {
            tagName: "INPUT",
            inputType: "text",
            readOnly: false,
            disabled: false,
            hasSelection: true,
            hasValue: true,
          },
        },
        linkUrl: null,
        selectedText: "",
      },
      testHandlers,
    );
    assert.equal(prevented, true);
    assert.deepEqual(
      getContextMenuState()?.items.filter((i) => i.kind === "item").map((i) => i.id),
      ["edit-cut", "edit-copy", "edit-paste", "edit-select-all"],
    );

    // 4. Alt+Shift+Right-Click leaves event un-prevented and dismisses any open custom menu.
    prevented = false;
    dispatchDocumentContextMenu(
      {
        defaultPrevented: false,
        altKey: true,
        shiftKey: true,
        clientX: 10,
        clientY: 10,
        preventDefault: () => {
          prevented = true;
        },
      },
      { editable: null, linkUrl: null, selectedText: "" },
      testHandlers,
    );
    assert.equal(prevented, false, "Alt+Shift+Right-Click must leave event un-prevented");
    assert.equal(getContextMenuState(), null);
  } finally {
    closeContextMenu();
  }
});

test("behavior guard: open context menu contains Enter, Space, Escape, Arrows, Tab, and bare keys", () => {
  for (const key of ["Enter", " ", "Escape", "Tab", "ArrowDown", "ArrowUp", "Home", "End", "a"]) {
    let prevented = false;
    let stopped = false;
    let immediateStopped = false;
    const action = resolveContextMenuKeyEvent(
      {
        key,
        preventDefault: () => {
          prevented = true;
        },
        stopPropagation: () => {
          stopped = true;
        },
        stopImmediatePropagation: () => {
          immediateStopped = true;
        },
      },
      false,
    );
    assert.ok(action, `key ${JSON.stringify(key)} must be handled`);
    assert.equal(prevented, true, `key ${JSON.stringify(key)} must call preventDefault()`);
    assert.equal(stopped, true, `key ${JSON.stringify(key)} must call stopPropagation()`);
    assert.equal(
      immediateStopped,
      true,
      `key ${JSON.stringify(key)} must call stopImmediatePropagation() so composer/terminal never sees it`,
    );
  }
});

test("AST guard: App mounts <GlobalContextMenu /> and GlobalContextMenu binds dispatchDocumentContextMenu to document", () => {
  const appSf = parseSource("App.tsx");
  assert.ok(
    hasJsxElementNamed(appSf, "GlobalContextMenu"),
    "App.tsx must render <GlobalContextMenu /> JSX element",
  );

  const globalSf = parseSource("ui/GlobalContextMenu.tsx");
  let bindsDocumentGate = false;
  const visit = (n: ts.Node) => {
    if (
      ts.isCallExpression(n) &&
      ts.isPropertyAccessExpression(n.expression) &&
      ts.isIdentifier(n.expression.expression) &&
      n.expression.expression.text === "document" &&
      n.expression.name.text === "addEventListener" &&
      n.arguments.length >= 2 &&
      ts.isStringLiteral(n.arguments[0]) &&
      n.arguments[0].text === "contextmenu"
    ) {
      const handlerCalls = collectCallNames(n.arguments[1]);
      if (handlerCalls.has("dispatchDocumentContextMenu")) {
        bindsDocumentGate = true;
      } else if (ts.isIdentifier(n.arguments[1])) {
        const handlerName = n.arguments[1].text;
        const findDecl = (node: ts.Node) => {
          if (
            ts.isVariableDeclaration(node) &&
            ts.isIdentifier(node.name) &&
            node.name.text === handlerName &&
            node.initializer &&
            collectCallNames(node.initializer).has("dispatchDocumentContextMenu")
          ) {
            bindsDocumentGate = true;
          }
          ts.forEachChild(node, findDecl);
        };
        findDecl(globalSf);
      }
    }
    ts.forEachChild(n, visit);
  };
  visit(globalSf);
  assert.equal(
    bindsDocumentGate,
    true,
    "GlobalContextMenu.tsx must bind dispatchDocumentContextMenu to document contextmenu events",
  );
});

const SPECIALIZED_CONTEXT_MENU_HOSTS = [
  "ui/TopicContextMenu.tsx",
  "ui/FileContextMenu.tsx",
  "components/sidebar/TopicGroupPopup.tsx",
] as const;

test("AST guard: every specialized context menu host calls mutual-exclusion bus APIs", () => {
  for (const rel of SPECIALIZED_CONTEXT_MENU_HOSTS) {
    const sf = parseSource(rel);
    const calls = collectCallNames(sf);
    assert.ok(
      calls.has("notifyExternalContextMenuOpened"),
      `${rel} must actually call notifyExternalContextMenuOpened(...)`,
    );
    assert.ok(
      calls.has("subscribeExternalContextMenuClose"),
      `${rel} must actually call subscribeExternalContextMenuClose(...)`,
    );
  }
});

const ALLOWED_SELF_SUPPRESS_CONTEXT_MENU_HOSTS = new Set([
  "ui/GlobalContextMenuSurface.tsx",
  "ui/TopicContextMenu.tsx",
  "ui/FileContextMenu.tsx",
  "ui/FileContextMenuViews.tsx",
  "components/sidebar/TopicGroupPopup.tsx",
]);

const APPROVED_CONTEXT_MENU_DISPATCH_CALLEES = new Set([
  "openContextMenuFromEvent",
  "openContextMenu",
  "openLinkContextMenu",
  "openActionMenu",
  "onOpenContextMenu",
  "onOpenTopicContextMenu",
  "onMenu",
  "openFolderMenu",
  "handleContextMenu",
  "handleTimelineContextMenu",
  "handleComposerContextMenu",
  "handleTerminalContextMenu",
  "show",
  // Mobile touch long-press action sheet callback (not a desktop right-click menu).
  "onOpenActions",
]);

function exprReferencesApprovedDispatcher(expr: ts.Expression): boolean {
  if (ts.isIdentifier(expr) && APPROVED_CONTEXT_MENU_DISPATCH_CALLEES.has(expr.text)) {
    return true;
  }
  if (
    ts.isPropertyAccessExpression(expr) &&
    APPROVED_CONTEXT_MENU_DISPATCH_CALLEES.has(expr.name.text)
  ) {
    return true;
  }
  const calls = collectCallNames(expr);
  for (const name of calls) {
    if (APPROVED_CONTEXT_MENU_DISPATCH_CALLEES.has(name)) return true;
  }
  return false;
}

test("AST guard: every onContextMenu handler routes through unified dispatchers (no bare stopPropagation or rogue popups)", () => {
  const violations: string[] = [];

  for (const rel of listTsxRelPaths()) {
    if (ALLOWED_SELF_SUPPRESS_CONTEXT_MENU_HOSTS.has(rel)) continue;
    const text = fs.readFileSync(path.join(SRC_DIR, rel), "utf8");
    if (!text.includes("onContextMenu")) continue;
    const sf = parseSource(rel, text);

    const visit = (n: ts.Node) => {
      if (ts.isJsxAttribute(n) && ts.isIdentifier(n.name) && n.name.text === "onContextMenu") {
        const expr =
          n.initializer && ts.isJsxExpression(n.initializer) ? n.initializer.expression : undefined;
        if (!expr || !exprReferencesApprovedDispatcher(expr)) {
          const { line } = sf.getLineAndCharacterOfPosition(n.getStart(sf));
          violations.push(`${rel}:${line + 1}`);
        }
      }
      ts.forEachChild(n, visit);
    };
    visit(sf);
  }

  assert.deepEqual(
    violations,
    [],
    `Every onContextMenu handler must route through openContextMenuFromEvent or a registered menu host (blocks bare stopPropagation leaks and rogue custom popups):\n${violations.join("\n")}`,
  );
});

const REQUIRED_UNIFIED_CONTEXT_MENU_SURFACES: ReadonlyArray<{
  file: string;
  requiredCalls: readonly string[];
}> = [
  {
    file: "components/chat/ChatTimelineView.tsx",
    requiredCalls: ["buildMessageContextMenuItems", "openContextMenuFromEvent"],
  },
  {
    file: "components/composer/RichComposerInput.tsx",
    requiredCalls: ["openContextMenuFromEvent"],
  },
  {
    file: "components/terminal/TerminalTabView.tsx",
    requiredCalls: ["openContextMenuFromEvent"],
  },
  {
    file: "ui/MessageWorkCard.tsx",
    requiredCalls: ["buildWorkContextMenuItems", "openContextMenuFromEvent"],
  },
  {
    file: "components/scene/SceneWorksAndChanges.tsx",
    requiredCalls: ["buildWorkContextMenuItems", "openContextMenuFromEvent"],
  },
  {
    file: "components/WorkCard.tsx",
    requiredCalls: ["buildWorkContextMenuItems", "openContextMenuFromEvent"],
  },
  {
    file: "components/WorksLibrary.tsx",
    requiredCalls: ["buildWorkContextMenuItems", "openContextMenuFromEvent"],
  },
  {
    file: "components/schedules/ScheduleRail.tsx",
    requiredCalls: ["openContextMenuFromEvent"],
  },
  {
    file: "components/friends/SocialRailPane.tsx",
    requiredCalls: ["openContextMenuFromEvent"],
  },
];

test("AST guard: core chat, composer, terminal, works, schedules, and friends surfaces wire unified context menu calls", () => {
  for (const surface of REQUIRED_UNIFIED_CONTEXT_MENU_SURFACES) {
    const sf = parseSource(surface.file);
    assert.ok(
      hasJsxAttr(sf, "onContextMenu"),
      `${surface.file} must bind an onContextMenu JSX handler`,
    );
    const calls = collectCallNames(sf);
    for (const fn of surface.requiredCalls) {
      assert.ok(
        calls.has(fn),
        `${surface.file} must actually call ${fn}(...)`,
      );
    }
  }
});
