import assert from "node:assert/strict";
import test from "node:test";
import {
  extractTableFromElement,
  serializeTableMarkdown,
  serializeTableTsv,
} from "../src/components/markdown/tableSerialize.ts";
import {
  extractCleanElementText,
  extractCleanSelectionTextIfSpecial,
  installRichCopyHandler,
  readCleanSelectionText,
  serializeCleanDomText,
} from "../src/lib/selectionText.ts";

interface FakeNode {
  nodeType: number;
  nodeValue?: string;
  tagName?: string;
  classes?: string[];
  attrs?: Record<string, string>;
  parentElement: FakeNode | null;
  firstChild: FakeNode | null;
  nextSibling: FakeNode | null;
  children: FakeNode[];
  ownerDocument?: FakeDoc;
  classList?: { contains: (cls: string) => boolean };
  getAttribute?: (name: string) => string | null;
  hasAttribute?: (name: string) => boolean;
  matches?: (selector: string) => boolean;
  closest?: (selector: string) => FakeNode | null;
  querySelector?: (selector: string) => FakeNode | null;
  querySelectorAll?: (selector: string) => FakeNode[];
  textContent: string;
}

interface FakeRange {
  startContainer: FakeNode;
  endContainer: FakeNode;
  commonAncestorContainer: FakeNode;
  _start: number;
  _end: number;
  _fragment: FakeNode;
  cloneRange: () => FakeRange;
  selectNodeContents: (node: FakeNode) => void;
  collapse: (toStart?: boolean) => void;
  compareBoundaryPoints: (how: number, source: FakeRange) => number;
  setStartBefore: (node: FakeNode) => void;
  setEndAfter: (node: FakeNode) => void;
  cloneContents: () => FakeNode;
}

interface FakeDoc {
  activeElement: FakeNode | null;
  defaultView: { getSelection: () => Selection | null };
  createRange: () => FakeRange;
  addEventListener: (type: string, fn: (e: ClipboardEvent) => void) => void;
  removeEventListener: (type: string, fn: (e: ClipboardEvent) => void) => void;
  dispatchCopy: (event: ClipboardEvent) => void;
}

const textNode = (value: string): FakeNode => ({
  nodeType: 3, nodeValue: value, parentElement: null, firstChild: null, nextSibling: null, children: [], textContent: value,
});

function matchSimple(node: FakeNode, rawSel: string): boolean {
  if (node.nodeType !== 1) return false;
  const sel = rawSel.trim();
  if (sel.includes(">")) {
    const [p, c] = sel.split(">").map((s) => s.trim());
    return Boolean(node.parentElement && matchSimple(node.parentElement, p) && matchSimple(node, c));
  }
  const tag = sel.match(/^[a-zA-Z0-9-]+/)?.[0];
  let rest = sel;
  if (tag) {
    if ((node.tagName ?? "").toUpperCase() !== tag.toUpperCase()) return false;
    rest = rest.slice(tag.length);
  }
  const attrRe = /\[([^\]=]+)(?:="([^"]*)")?\]/g;
  for (const [, k, v] of rest.matchAll(attrRe)) {
    const attrs = node.attrs ?? {};
    if (!Object.prototype.hasOwnProperty.call(attrs, k)) return false;
    if (v !== undefined && attrs[k] !== v) return false;
  }
  for (const [, cls] of rest.replace(attrRe, "").matchAll(/\.([a-zA-Z0-9_-]+)/g)) {
    if (!(node.classes ?? []).includes(cls)) return false;
  }
  return true;
}

const matchSel = (node: FakeNode, sel: string) => sel.split(",").some((p) => matchSimple(node, p));

function queryAll(root: FakeNode, sel: string, out: FakeNode[] = []): FakeNode[] {
  for (let c = root.firstChild; c; c = c.nextSibling) {
    if (c.nodeType === 1) {
      if (matchSel(c, sel)) out.push(c);
      queryAll(c, sel, out);
    }
  }
  return out;
}

function el(tagName: string, opts: { classes?: string[]; attrs?: Record<string, string> } = {}, children: FakeNode[] = []): FakeNode {
  const classes = opts.classes ?? [];
  const attrs = opts.attrs ?? {};
  const node: FakeNode = {
    nodeType: 1, tagName: tagName.toUpperCase(), classes, attrs,
    parentElement: null, firstChild: children[0] ?? null, nextSibling: null,
    children: children.filter((c) => c.nodeType === 1),
    classList: { contains: (cls) => classes.includes(cls) },
    getAttribute: (name) => (Object.prototype.hasOwnProperty.call(attrs, name) ? attrs[name] : null),
    hasAttribute: (name) => Object.prototype.hasOwnProperty.call(attrs, name),
    matches: (sel) => matchSel(node, sel),
    closest: (sel) => {
      for (let cur: FakeNode | null = node; cur; cur = cur.parentElement) {
        if (cur.nodeType === 1 && matchSel(cur, sel)) return cur;
      }
      return null;
    },
    querySelector: (sel) => queryAll(node, sel)[0] ?? null,
    querySelectorAll: (sel) => queryAll(node, sel),
    get textContent() {
      let acc = "";
      for (let c = node.firstChild; c; c = c.nextSibling) acc += c.textContent;
      return acc;
    },
  };
  children.forEach((c, i) => { c.parentElement = node; c.nextSibling = children[i + 1] ?? null; });
  return node;
}

function frag(children: FakeNode[]): FakeNode {
  const node: FakeNode = {
    nodeType: 11, parentElement: null, firstChild: children[0] ?? null, nextSibling: null,
    children: children.filter((c) => c.nodeType === 1),
    querySelector: (sel) => queryAll(node, sel)[0] ?? null,
    querySelectorAll: (sel) => queryAll(node, sel),
    get textContent() {
      let acc = "";
      for (let c = node.firstChild; c; c = c.nextSibling) acc += c.textContent;
      return acc;
    },
  };
  children.forEach((c, i) => { c.nextSibling = children[i + 1] ?? null; });
  return node;
}

const katexInline = (tex: string, visual = "O(K 2 )") =>
  el("span", { classes: ["katex"] }, [
    el("span", { classes: ["katex-mathml"] }, [
      el("math", {}, [el("semantics", {}, [
        el("mrow", {}, [el("mi", {}, [textNode("O")]), el("mn", {}, [textNode("2")])]),
        el("annotation", { attrs: { encoding: "application/x-tex" } }, [textNode(tex)]),
      ])]),
    ]),
    el("span", { classes: ["katex-html"], attrs: { "aria-hidden": "true" } }, [textNode(visual)]),
  ]);

const katexDisplay = (tex: string) => el("span", { classes: ["katex-display"] }, [katexInline(tex, tex)]);

test("KaTeX inline, display, multiline, and missing-annotation fallback serialize cleanly", () => {
  assert.equal(
    serializeCleanDomText(frag([textNode("在 Vector 工人上就是 "), katexInline("O(K^2)"), textNode(" 算力与带宽双地狱")]) as unknown as Node),
    "在 Vector 工人上就是 $O(K^2)$ 算力与带宽双地狱",
  );
  assert.equal(
    serializeCleanDomText(frag([
      el("p", {}, [textNode("第一段："), katexInline("\\alpha + \\beta", "a+b")]),
      katexDisplay("E = mc^2"),
      katexDisplay("\\begin{aligned}\na &= 1 \\\\\nb &= 2\n\\end{aligned}"),
      el("p", {}, [textNode("结论成立。")]),
    ]) as unknown as Node),
    "第一段：$\\alpha + \\beta$\n\n$$E = mc^2$$\n\n$$\n\\begin{aligned}\na &= 1 \\\\\nb &= 2\n\\end{aligned}\n$$\n\n结论成立。",
  );
  const noAnnotation = el("span", { classes: ["katex"] }, [
    el("span", { classes: ["katex-mathml"] }, [textNode("O(K2)")]),
    el("span", { classes: ["katex-html"] }, [textNode("O(K²)")]),
  ]);
  assert.equal(serializeCleanDomText(noAnnotation as unknown as Node), "O(K²)");
});

test("strips UI chrome and restores mentions, mode chips, emotes, code blocks, and tables", () => {
  const richDoc = frag([
    el("p", {}, [
      el("span", { classes: ["md-mention-chip"], attrs: { "data-copy-text": "@斑斑" } }, [
        el("span", { classes: ["agent-avatar-wrap"] }, [textNode("斑")]),
        el("span", {}, [textNode("斑斑")]),
      ]),
      textNode(" 看下 "),
      el("span", { classes: ["md-mode-chip"], attrs: { "data-copy-text": "#execute" } }, [
        el("svg", {}, [textNode("icon")]),
        el("span", {}, [textNode("串行执行")]),
      ]),
      textNode(" "),
      el("img", { classes: ["md-cat-emote"], attrs: { alt: "[猫笑]" } }),
    ]),
    el("div", { classes: ["md-code-block"] }, [
      el("div", { classes: ["md-block-head"] }, [el("span", { classes: ["md-block-lang"] }, [textNode("python")]), el("button", {}, [textNode("复制")])]),
      el("div", { classes: ["md-code-scroll"] }, [el("pre", { classes: ["md-code-pre"] }, [el("code", {}, [textNode("  x = 1\n  y = 2")])])]),
      el("button", { classes: ["md-code-fold-btn"] }, [textNode("展开全部 40 行")]),
    ]),
    el("div", { classes: ["md-file-line"] }, [
      el("button", { classes: ["md-file-ln"] }, [textNode("12")]),
      el("span", { classes: ["md-file-code"] }, [textNode("  return x + y;")]),
    ]),
    el("div", { classes: ["md-file-truncated"] }, [textNode("已截取前 500 行")]),
    el("details", {}, [el("summary", {}, [textNode("属性 · 2")]), el("div", {}, [textNode("隐藏字段")])]),
    el("h2", { classes: ["sr-only"] }, [textNode("Footnotes")]),
  ]);
  assert.equal(
    serializeCleanDomText(richDoc as unknown as Node),
    "@斑斑 看下 #execute [猫笑]\n\n  x = 1\n  y = 2\n\n  return x + y;\n属性 · 2",
  );

  const table = el("table", {}, [
    el("thead", {}, [el("tr", {}, [el("th", {}, [textNode("算子")]), el("th", {}, [textNode("备注")]), el("th", {}, [textNode("复杂度")])])]),
    el("tbody", {}, [el("tr", {}, [el("td", {}, [textNode("Vector")]), el("td", {}, []), el("td", {}, [katexInline("O(K^2)")])])]),
  ]);
  const extracted = extractTableFromElement(table as unknown as HTMLTableElement);
  assert.deepEqual(extracted.rows, [["Vector", "", "$O(K^2)$"]]);
  assert.equal(serializeTableMarkdown(extracted), "| 算子 | 备注 | 复杂度 |\n| --- | --- | --- |\n| Vector |  | $O(K^2)$ |");
  assert.equal(serializeTableTsv(extracted), "算子\t备注\t复杂度\nVector\t\t$O(K^2)$");
  assert.equal(extractCleanElementText(el("span", {}, [textNode("plain")]) as unknown as Element), "plain");
});

test("selection range expansion, boundary guard, editable bypass, and document copy listener", () => {
  const savedRange = (globalThis as Record<string, unknown>).Range;
  (globalThis as Record<string, unknown>).Range = { START_TO_START: 0, END_TO_END: 2 };
  const listeners = new Set<(e: ClipboardEvent) => void>();
  let activeSel: Selection | null = null;

  const mkRange = (s = 0, e = 0): FakeRange => ({
    startContainer: textNode(""), endContainer: textNode(""), commonAncestorContainer: textNode(""),
    _start: s, _end: e, _fragment: frag([]),
    cloneRange() { return { ...this }; },
    selectNodeContents(n) { this._start = Number(n.attrs?.["data-s"] ?? 0); this._end = Number(n.attrs?.["data-e"] ?? 10); },
    collapse(toStart) { if (toStart) this._end = this._start; else this._start = this._end; },
    compareBoundaryPoints(how, src) { return how === 0 ? this._start - src._start : this._end - src._end; },
    setStartBefore() {}, setEndAfter() {},
    cloneContents() { return this._fragment; },
  });

  const doc: FakeDoc = {
    activeElement: null,
    defaultView: { getSelection: () => activeSel },
    createRange: () => mkRange(),
    addEventListener: (t, fn) => { if (t === "copy") listeners.add(fn); },
    removeEventListener: (t, fn) => { if (t === "copy") listeners.delete(fn); },
    dispatchCopy: (e) => { for (const fn of listeners) fn(e); },
  };
  const asSel = (range: FakeRange, raw: string) =>
    ({ isCollapsed: false, rangeCount: 1, getRangeAt: () => range, toString: () => raw }) as unknown as Selection;

  try {
    // Plain selection -> native pass-through
    const plainLeaf = textNode("hello");
    plainLeaf.ownerDocument = doc;
    const plainSel = asSel({ ...mkRange(0, 5), startContainer: plainLeaf, endContainer: plainLeaf, commonAncestorContainer: plainLeaf, _fragment: frag([textNode("hello")]) }, "hello");
    assert.equal(extractCleanSelectionTextIfSpecial(plainSel), null);
    assert.equal(readCleanSelectionText(plainSel), "hello");

    // Partial selection inside display math -> expands cloned range to full display formula
    const mathEl = el("span", { classes: ["katex-display"], attrs: { "data-s": "0", "data-e": "10" } }, [katexInline("O(K^2)")]);
    const leaf = mathEl.querySelector!(".katex-html")!.firstChild!;
    leaf.ownerDocument = doc;
    let expandedStart: FakeNode | null = null;
    const mathRange: FakeRange = {
      ...mkRange(2, 6), startContainer: leaf, endContainer: leaf, commonAncestorContainer: mathEl, _fragment: frag([textNode("K 2")]),
      cloneRange() {
        const copy: FakeRange = { ...this, setStartBefore(n) { expandedStart = n; copy._fragment = frag([mathEl]); }, setEndAfter() { copy._fragment = frag([mathEl]); } };
        return copy;
      },
    };
    const mathSel = asSel(mathRange, "O\n(\nK\n2\n)\nO(K 2 )");
    assert.equal(readCleanSelectionText(mathSel), "$$O(K^2)$$");
    assert.equal(expandedStart, mathEl);

    // Selection starting at exact trailing boundary of math does NOT pull formula in
    const afterLeaf = textNode(" 后文");
    afterLeaf.ownerDocument = doc;
    let edgePulled = false;
    const edgeSel = asSel({
      ...mkRange(10, 13), startContainer: leaf, endContainer: afterLeaf, commonAncestorContainer: el("p", {}, [mathEl, afterLeaf]), _fragment: frag([textNode(" 后文")]),
      cloneRange() { return { ...this, setStartBefore() { edgePulled = true; }, setEndAfter() { edgePulled = true; } }; },
    }, " 后文");
    assert.equal(extractCleanSelectionTextIfSpecial(edgeSel), null);
    assert.equal(edgePulled, false);

    // Editable input bypass
    const ta = el("textarea", {}, [textNode("$x$")]);
    ta.ownerDocument = doc;
    assert.equal(extractCleanSelectionTextIfSpecial(asSel({ ...mkRange(0, 3), startContainer: ta, endContainer: ta, commonAncestorContainer: ta, _fragment: frag([katexInline("x")]) }, "$x$")), null);

    // Global copy handler
    const uninstall = installRichCopyHandler(doc as unknown as Document);
    const written = new Map<string, string>();
    let prevented = false;
    const fire = () => {
      written.clear();
      prevented = false;
      doc.dispatchCopy({ defaultPrevented: false, clipboardData: { setData: (k: string, v: string) => written.set(k, v) }, preventDefault: () => { prevented = true; } } as unknown as ClipboardEvent);
    };
    activeSel = mathSel;
    fire();
    assert.equal(prevented, true);
    assert.equal(written.get("text/plain"), "$$O(K^2)$$");

    activeSel = plainSel;
    fire();
    assert.equal(prevented, false);
    assert.equal(written.size, 0);
    uninstall();
  } finally {
    if (savedRange === undefined) delete (globalThis as Record<string, unknown>).Range;
    else (globalThis as Record<string, unknown>).Range = savedRange;
  }
});
