import assert from "node:assert/strict";
import test from "node:test";
import {
  formatFindShortcutLabel,
  isFindShortcutEvent,
  resolveFindShortcutTarget,
  type FindTargetCandidate,
} from "../src/lib/findShortcut.ts";
import {
  collectViewerTextRuns,
  findMatchesInRuns,
  findOffsetsInText,
  formatFindCountLabel,
  sliceHighlightWindow,
  stepMatchIndex,
  type TextRun,
} from "../src/lib/viewerFind.ts";

function makeRun(parts: readonly string[]): TextRun<string> {
  let offset = 0;
  const segments = parts.map((text, idx) => {
    const start = offset;
    offset += text.length;
    return { node: `n${idx}`, text, start, end: offset };
  });
  return { text: parts.join(""), segments };
}

test("findMatchesInRuns matches across highlighted spans, isolates block boundaries, and handles case sensitivity & Unicode", () => {
  const runs = [
    makeRun(["const", " ", "handleFind", " = ", "true;"]),
    makeRun(["HANDLEFIND", "()"]),
    makeRun(["aaaa"]),
    makeRun(["İSTANBUL"]),
  ];

  // Case-insensitive match spanning multiple syntax-highlighted tokens without bleeding across lines
  const ci = findMatchesInRuns(runs, "const handleFind", false);
  assert.equal(ci.capped, false);
  assert.deepEqual(ci.matches, [
    { startNode: "n0", startOffset: 0, endNode: "n2", endOffset: 10 },
  ]);

  // Same query across two blocks (case-insensitive vs case-sensitive)
  const both = findMatchesInRuns(runs, "handlefind", false);
  assert.equal(both.matches.length, 2);
  const exact = findMatchesInRuns(runs, "handleFind", true);
  assert.equal(exact.matches.length, 1);
  assert.equal(exact.matches[0].startNode, "n2");

  // Does not falsely match across separate lines / diff columns
  assert.equal(findMatchesInRuns(runs, "true;HANDLEFIND", false).matches.length, 0);

  // Non-overlapping forward stepping ("aa" in "aaaa" -> 2 hits)
  assert.deepEqual(findOffsetsInText("aaaa", "aa", false, 10), [
    [0, 2],
    [2, 4],
  ]);

  // Preserves significant whitespace in queries
  assert.equal(findMatchesInRuns(runs, " = ", false).matches.length, 1);

  // Unicode expanding lowercase (U+0130 -> "i\u0307") keeps valid source UTF-16 bounds
  assert.deepEqual(findOffsetsInText("İSTANBUL", "i\u0307stanbul", false, 10), [[0, 8]]);

  // Match cap: same-run & cross-run exact limit vs overflow
  const sameRunOver = findMatchesInRuns([makeRun(["x".repeat(20)])], "x", false, 5);
  assert.equal(sameRunOver.matches.length, 5);
  assert.equal(sameRunOver.capped, true);

  const crossRunExact = findMatchesInRuns(
    Array.from({ length: 5 }, () => makeRun(["value"])),
    "value",
    false,
    5,
  );
  assert.equal(crossRunExact.matches.length, 5);
  assert.equal(crossRunExact.capped, false);

  const crossRunOver = findMatchesInRuns(
    Array.from({ length: 6 }, () => makeRun(["value"])),
    "value",
    false,
    5,
  );
  assert.equal(crossRunOver.matches.length, 5);
  assert.equal(crossRunOver.capped, true);
});

test("stepMatchIndex, formatFindCountLabel, and sliceHighlightWindow boundaries", () => {
  assert.equal(stepMatchIndex(-1, 0, 1), -1);
  assert.equal(stepMatchIndex(0, 3, 1), 1);
  assert.equal(stepMatchIndex(2, 3, 1), 0);
  assert.equal(stepMatchIndex(0, 3, -1), 2);
  assert.equal(stepMatchIndex(0, 1, 1), 0);

  assert.equal(formatFindCountLabel(-1, 0, false, false, "无匹配"), "");
  assert.equal(formatFindCountLabel(-1, 0, false, true, "无匹配"), "无匹配");
  assert.equal(formatFindCountLabel(1, 15, false, true, "无匹配"), "2 / 15");
  assert.equal(formatFindCountLabel(0, 5000, true, true, "No matches"), "1 / 5000+");

  assert.deepEqual(sliceHighlightWindow(Array.from({ length: 10 }), 5, 20), { start: 0, end: 10 });
  assert.deepEqual(sliceHighlightWindow(Array.from({ length: 100 }), 50, 20), { start: 40, end: 60 });
  assert.deepEqual(sliceHighlightWindow(Array.from({ length: 100 }), 2, 20), { start: 0, end: 20 });
  assert.deepEqual(sliceHighlightWindow(Array.from({ length: 100 }), 98, 20), { start: 80, end: 100 });
});

test("collectViewerTextRuns excludes line numbers, truncation notices, code headers, KaTeX MathML, and closed details body", () => {
  interface FakeNode {
    nodeType: number;
    data?: string;
    tagName?: string;
    classes?: string[];
    attrs?: Record<string, string>;
    children?: FakeNode[];
    firstChild: FakeNode | null;
    nextSibling: FakeNode | null;
    matches?: (sel: string) => boolean;
    hasAttribute?: (name: string) => boolean;
  }
  const textNode = (data: string): FakeNode => ({
    nodeType: 3,
    data,
    firstChild: null,
    nextSibling: null,
  });
  const el = (
    tagName: string,
    opts: { classes?: string[]; attrs?: Record<string, string> },
    children: FakeNode[],
  ): FakeNode => {
    for (let i = 0; i < children.length; i += 1) {
      children[i].nextSibling = children[i + 1] ?? null;
    }
    const classes = opts.classes ?? [];
    const attrs = opts.attrs ?? {};
    return {
      nodeType: 1,
      tagName: tagName.toUpperCase(),
      classes,
      attrs,
      children,
      firstChild: children[0] ?? null,
      nextSibling: null,
      hasAttribute: (name: string) => Object.prototype.hasOwnProperty.call(attrs, name),
      matches: (sel: string) =>
        sel.split(",").some((part) => {
          const s = part.trim();
          if (s.startsWith(".")) return classes.includes(s.slice(1));
          if (s.startsWith("[") && s.endsWith("]")) return Object.prototype.hasOwnProperty.call(attrs, s.slice(1, -1));
          return false;
        }),
    };
  };

  const savedNode = (globalThis as Record<string, unknown>).Node;
  (globalThis as Record<string, unknown>).Node = { ELEMENT_NODE: 1, TEXT_NODE: 3 };
  try {
    const root = el("div", {}, [
      // Code line: line number excluded, syntax spans merged
      el("div", { classes: ["md-file-line"] }, [
        el("button", { classes: ["md-file-ln"] }, [textNode("42")]),
        el("span", { classes: ["md-file-code"] }, [
          el("span", {}, [textNode("export ")]),
          el("span", {}, [textNode("const foo = 42;")]),
        ]),
      ]),
      // Markdown code block header & fold button excluded
      el("div", { classes: ["md-block-head"] }, [textNode("typescript Copy")]),
      // Closed details: summary included, hidden body excluded
      el("details", {}, [
        el("summary", {}, [textNode("Frontmatter")]),
        el("div", {}, [textNode("HiddenSecret")]),
      ]),
      // Open details: both summary and body included
      el("details", { attrs: { open: "" } }, [
        el("summary", {}, [textNode("OpenSummary")]),
        el("div", {}, [textNode("VisibleSecret")]),
      ]),
      // KaTeX MathML hidden duplicate excluded
      el("span", { classes: ["katex-mathml"] }, [textNode("x+y")]),
      // Truncated notice excluded
      el("div", { classes: ["md-file-truncated"] }, [textNode("已截取第 1–500 行")]),
    ]);

    const runs = collectViewerTextRuns(root as unknown as HTMLElement);
    assert.deepEqual(
      runs.map((r) => r.text),
      ["export const foo = 42;", "Frontmatter", "OpenSummary", "VisibleSecret"],
    );
  } finally {
    if (savedNode === undefined) delete (globalThis as Record<string, unknown>).Node;
    else (globalThis as Record<string, unknown>).Node = savedNode;
  }
});

test("isFindShortcutEvent and formatFindShortcutLabel handle cross-platform shortcuts cleanly", () => {
  assert.equal(formatFindShortcutLabel(true), "⌘F");
  assert.equal(formatFindShortcutLabel(false), "Ctrl+F");

  assert.equal(isFindShortcutEvent({ key: "f", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false }), true);
  assert.equal(isFindShortcutEvent({ key: "F", metaKey: false, ctrlKey: true, altKey: false, shiftKey: false }), true);
  // Reject macOS Cmd+Ctrl+F fullscreen toggle, Alt/Shift combos, and already-prevented events
  assert.equal(isFindShortcutEvent({ key: "f", metaKey: true, ctrlKey: true, altKey: false, shiftKey: false }), false);
  assert.equal(isFindShortcutEvent({ key: "f", metaKey: true, ctrlKey: false, altKey: true, shiftKey: false }), false);
  assert.equal(isFindShortcutEvent({ key: "f", metaKey: true, ctrlKey: false, altKey: false, shiftKey: true }), false);
  assert.equal(isFindShortcutEvent({ key: "f", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false, defaultPrevented: true }), false);
  assert.equal(isFindShortcutEvent({ key: "k", metaKey: true, ctrlKey: false, altKey: false, shiftKey: false }), false);
});

test("resolveFindShortcutTarget routes Ctrl/Cmd+F by focus ownership without stealing from terminal, non-searchable panes, or modals", () => {
  const viewer = (patch: Partial<FindTargetCandidate> = {}): FindTargetCandidate => ({
    id: "viewer:1",
    kind: "viewer",
    inTopOverlay: false,
    containsFocus: false,
    containsFocusInScope: false,
    ...patch,
  });
  const chat = (patch: Partial<FindTargetCandidate> = {}): FindTargetCandidate => ({
    id: "chat:topic-finder",
    kind: "chat",
    inTopOverlay: false,
    containsFocus: false,
    containsFocusInScope: false,
    ...patch,
  });

  const cases: Array<{ name: string; input: Parameters<typeof resolveFindShortcutTarget>[0]; expected: string | null }> = [
    {
      name: "focus inside right viewer triggers viewer find",
      input: { candidates: [chat(), viewer({ containsFocus: true })], hasTopOverlay: false, focusInRightWorkbenchOrTerminal: true, focusInOtherEditable: false },
      expected: "viewer:1",
    },
    {
      name: "focus inside right workbench tab header routes to active viewer",
      input: { candidates: [chat(), viewer({ containsFocusInScope: true })], hasTopOverlay: false, focusInRightWorkbenchOrTerminal: true, focusInOtherEditable: false },
      expected: "viewer:1",
    },
    {
      name: "focus inside left chat triggers topic message finder",
      input: { candidates: [chat({ containsFocus: true }), viewer()], hasTopOverlay: false, focusInRightWorkbenchOrTerminal: false, focusInOtherEditable: true },
      expected: "chat:topic-finder",
    },
    {
      name: "focus inside right workbench on terminal/iframe/list does not steal to chat",
      input: { candidates: [chat()], hasTopOverlay: false, focusInRightWorkbenchOrTerminal: true, focusInOtherEditable: false },
      expected: null,
    },
    {
      name: "neutral body focus in topic falls back to chat finder",
      input: { candidates: [chat(), viewer()], hasTopOverlay: false, focusInRightWorkbenchOrTerminal: false, focusInOtherEditable: false },
      expected: "chat:topic-finder",
    },
    {
      name: "standalone work preview (WorksLibrary) triggers viewer find",
      input: { candidates: [viewer()], hasTopOverlay: false, focusInRightWorkbenchOrTerminal: false, focusInOtherEditable: false },
      expected: "viewer:1",
    },
    {
      name: "editable input outside chat and viewer is left untouched",
      input: { candidates: [chat(), viewer()], hasTopOverlay: false, focusInRightWorkbenchOrTerminal: false, focusInOtherEditable: true },
      expected: null,
    },
    {
      name: "blocking modal (Settings/Search/Lightbox) suppresses background find",
      input: { candidates: [chat({ containsFocus: true }), viewer()], hasTopOverlay: true, focusInRightWorkbenchOrTerminal: false, focusInOtherEditable: false },
      expected: null,
    },
    {
      name: "fullscreen searchable viewer or ApprovalPreview handles Ctrl/Cmd+F",
      input: { candidates: [chat(), viewer({ inTopOverlay: true })], hasTopOverlay: true, focusInRightWorkbenchOrTerminal: false, focusInOtherEditable: false },
      expected: "viewer:1",
    },
  ];

  for (const tc of cases) {
    assert.equal(resolveFindShortcutTarget(tc.input), tc.expected, tc.name);
  }
});
