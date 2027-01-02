import assert from "node:assert/strict";
import test from "node:test";
import { findDomPointForOffset, focusEditorAtCaretOrEnd, serializeEditorDom } from "../src/lib/richEditorDom.ts";

Object.assign(globalThis, { Node: { ELEMENT_NODE: 1, TEXT_NODE: 3 } });

type Child = string | { br: "newline" | "sentinel" } | { chip: string };
const BR: Child = { br: "newline" };
const SENTINEL: Child = { br: "sentinel" };

/** Minimal flat editor DOM: text nodes, <br>s and atomic chips. */
function editor(children: Child[], log: string[] = []): HTMLElement {
  const nodes = children.map((c) => {
    if (typeof c === "string") return { nodeType: 3, nodeValue: c, nextSibling: null as unknown };
    const attrs: Record<string, string> = "chip" in c ? { "data-token": c.chip } : c.br === "sentinel" ? { "data-trailing-br": "true" } : {};
    return {
      nodeType: 1, tagName: "chip" in c ? "SPAN" : "BR", childNodes: [], nextSibling: null as unknown,
      hasAttribute: (k: string) => k in attrs, getAttribute: (k: string) => attrs[k] ?? null,
    };
  });
  nodes.forEach((n, i) => { n.nextSibling = nodes[i + 1] ?? null; });
  return { nodeType: 1, childNodes: nodes, contains: () => false, focus: () => log.push("focus") } as unknown as HTMLElement;
}

test("a closing <br> the browser adds after deletions is not a newline; real newlines survive", () => {
  for (const [children, text] of [
    [[BR], ""],
    [["@刘政", BR], "@刘政"],
    [[{ chip: "@刘政东" }, BR], "@刘政东"],
    [["a", BR, SENTINEL], "a\n"],
    [["a", BR, BR], "a\n"],
    [["a", BR, BR, SENTINEL], "a\n\n"],
    [["a", BR, "b"], "a\nb"],
  ] as [Child[], string][]) {
    const root = editor(children);
    assert.equal(serializeEditorDom(root), text);
    const end = findDomPointForOffset(root, text.length);
    if (end.container === root) assert.ok(end.offset < children.length || !children.length, "caret stays before the closing <br>");
  }
});

test("focusing an editor without a caret places it at the end before native focus", () => {
  const log: string[] = [];
  const range = { setStart: (_: unknown, offset: number) => log.push(`caret@${offset}`), setEnd: () => {} };
  Object.assign(globalThis, {
    window: { getSelection: () => ({ rangeCount: 0, removeAllRanges: () => {}, addRange: () => {} }) },
    document: { createRange: () => range },
  });
  focusEditorAtCaretOrEnd(editor(["hello"], log), "hello");
  assert.deepEqual(log, ["caret@5", "focus"]);
});
