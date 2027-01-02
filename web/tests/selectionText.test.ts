import assert from "node:assert/strict";
import test from "node:test";
import {
  extractTableFromElement,
  serializeTableMarkdown,
  serializeTableTsv,
} from "../src/components/markdown/tableSerialize.ts";
import {
  extractCleanElementText,
  extractCleanSelectionPayloadIfSpecial,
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
  checked?: boolean;
  style?: { textAlign?: string };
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

function el(
  tagName: string,
  opts: { classes?: string[]; attrs?: Record<string, string>; checked?: boolean; textAlign?: string } = {},
  children: FakeNode[] = [],
): FakeNode {
  const classes = opts.classes ?? [];
  const attrs = opts.attrs ?? {};
  const node: FakeNode = {
    nodeType: 1, tagName: tagName.toUpperCase(), classes, attrs,
    checked: opts.checked,
    style: opts.textAlign ? { textAlign: opts.textAlign } : undefined,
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

test("lists, task checkboxes, fenced code blocks, blockquotes, alerts, chips, and chrome stripping", () => {
  const richDoc = frag([
    el("p", {}, [
      el("span", { classes: ["md-mention-chip"], attrs: { "data-copy-text": "@斑斑" } }, [
        el("span", { classes: ["agent-avatar-wrap"] }, [textNode("斑")]),
        el("span", {}, [textNode("斑斑")]),
      ]),
      textNode(" 看 "),
      el("button", { classes: ["md-work-ref"], attrs: { "data-copy-text": "实验报告 v2" } }, [
        el("span", {}, [textNode("实验报告")]),
        el("span", {}, [textNode("v2")]),
      ]),
      textNode(" "),
      el("img", { classes: ["md-cat-emote"], attrs: { alt: "[猫笑]" } }),
      el("a", { attrs: { "data-footnote-backref": "" } }, [textNode("↩")]),
    ]),
    el("ul", { classes: ["contains-task-list"] }, [
      el("li", { classes: ["task-list-item"] }, [
        el("input", { attrs: { type: "checkbox" }, checked: true }),
        textNode(" 已完成"),
        el("ol", { attrs: { start: "3" } }, [
          el("li", {}, [textNode("子步三")]),
          el("li", {}, [textNode("子步四")]),
        ]),
      ]),
      el("li", { classes: ["task-list-item"] }, [
        el("input", { attrs: { type: "checkbox" }, checked: false }),
        textNode(" 待办"),
      ]),
    ]),
    el("div", { classes: ["md-code-block"], attrs: { "data-code-lang": "python" } }, [
      el("div", { classes: ["md-block-head"] }, [el("span", { classes: ["md-block-lang"] }, [textNode("python")]), el("button", {}, [textNode("复制")])]),
      el("div", { classes: ["md-code-scroll"] }, [el("pre", { classes: ["md-code-pre"] }, [el("code", {}, [textNode("  x = ```1```\n  y = 2")])])]),
      el("button", { classes: ["md-code-fold-btn"] }, [textNode("展开全部 40 行")]),
    ]),
    el("div", { classes: ["md-rich-block"], attrs: { "data-code-lang": "mermaid" } }, [
      el("div", { classes: ["md-block-head"] }, [textNode("Mermaid 复制")]),
      el("div", { classes: ["md-mermaid-canvas"] }, [el("svg", {}, [textNode("DiagramNoise")])]),
    ]),
    el("blockquote", {}, [el("p", {}, [textNode("引用一句")])]),
    el("div", { classes: ["md-alert", "is-warning"], attrs: { "data-alert-kind": "warning" } }, [
      el("div", { classes: ["md-alert-title"] }, [textNode("注意")]),
      el("div", { classes: ["md-alert-body"] }, [el("p", {}, [textNode("高风险操作")])]),
    ]),
    el("div", { classes: ["md-file-line"] }, [
      el("button", { classes: ["md-file-ln"] }, [textNode("12")]),
      el("span", { classes: ["md-file-code"] }, [textNode("  return x;")]),
    ]),
    el("details", {}, [el("summary", {}, [textNode("属性 · 2")]), el("div", {}, [textNode("隐藏字段")])]),
    el("h2", { classes: ["sr-only"] }, [textNode("Footnotes")]),
  ]);

  assert.equal(
    serializeCleanDomText(richDoc as unknown as Node),
    [
      "@斑斑 看 实验报告 v2 [猫笑]",
      "",
      "- [x] 已完成",
      "  3. 子步三",
      "  4. 子步四",
      "- [ ] 待办",
      "",
      "````python",
      "  x = ```1```",
      "  y = 2",
      "````",
      "",
      "> 引用一句",
      "",
      "> [!WARNING]",
      "> 高风险操作",
      "",
      "  return x;",
      "属性 · 2",
    ].join("\n"),
  );
});

test("table copying formats Markdown for full/partial selections, escapes pipes/breaks, and skips single-cell plain text", () => {
  const fullTable = el("div", { classes: ["md-table-outer"] }, [
    el("div", { classes: ["md-table-sticky-bar"] }, [el("div", { classes: ["md-table-actions"] }, [textNode("复制 展开")])]),
    el("div", { classes: ["md-table-wrap"] }, [
      el("table", {}, [
        el("thead", {}, [el("tr", {}, [
          el("th", { textAlign: "left" }, [textNode("算子")]),
          el("th", { textAlign: "center" }, [textNode("备注")]),
          el("th", { textAlign: "right" }, [textNode("复杂度")]),
        ])]),
        el("tbody", {}, [el("tr", {}, [
          el("td", {}, [textNode("A|B"), el("br"), textNode("Line2")]),
          el("td", {}, []),
          el("td", {}, [katexInline("O(K^2)")]),
        ])]),
      ]),
    ]),
  ]);

  assert.equal(
    serializeCleanDomText(fullTable as unknown as Node),
    "| 算子 | 备注 | 复杂度 |\n| :--- | :---: | ---: |\n| A\\|B<br>Line2 |  | $O(K^2)$ |",
  );

  // Fragment cloned from partial drag across thead + tbody without outer <table> wrapper
  const headlessFrag = frag([
    el("thead", {}, [el("tr", {}, [el("th", {}, [textNode("路径")]), el("th", {}, [textNode("复杂度")])])]),
    el("tbody", {}, [el("tr", {}, [el("td", {}, [textNode("Vector")]), el("td", {}, [katexInline("O(K^2)")])])]),
  ]);
  assert.equal(
    serializeCleanDomText(headlessFrag as unknown as Node),
    "| 路径 | 复杂度 |\n| --- | --- |\n| Vector | $O(K^2)$ |",
  );

  // Partial body-only rows (no header -> no synthetic separator row)
  const bodyRowsFrag = frag([
    el("tr", {}, [el("td", {}, [textNode("Vector")]), el("td", {}, [textNode("慢")])]),
    el("tr", {}, [el("td", {}, [textNode("Matrix")]), el("td", {}, [textNode("快")])]),
  ]);
  assert.equal(
    serializeCleanDomText(bodyRowsFrag as unknown as Node),
    "| Vector | 慢 |\n| Matrix | 快 |",
  );

  // Single cell fragment stays plain text (never wrapped in `| ... |`)
  assert.equal(serializeCleanDomText(frag([el("td", {}, [textNode("Vector")])]) as unknown as Node), "Vector");

  // tableSerialize.ts toolbar copy button parity
  const tblEl = fullTable.querySelector!("table")!;
  const extracted = extractTableFromElement(tblEl as unknown as HTMLTableElement);
  assert.equal(serializeTableMarkdown(extracted), "| 算子 | 备注 | 复杂度 |\n| :--- | :---: | ---: |\n| A\\|B Line2 |  | $O(K^2)$ |");
  assert.equal(serializeTableTsv(extracted), "算子\t备注\t复杂度\nA|B Line2\t\t$O(K^2)$");
  assert.equal(extractCleanElementText(el("span", {}, [textNode("plain")]) as unknown as Element), "plain");
});

test("selection cleaning, partial <ol> numbering, dual plain+HTML table copy, and editable/plain pass-through", () => {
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
    // 1. Plain selection -> native pass-through
    const plainLeaf = textNode("hello");
    plainLeaf.ownerDocument = doc;
    const plainSel = asSel({ ...mkRange(0, 5), startContainer: plainLeaf, endContainer: plainLeaf, commonAncestorContainer: plainLeaf, _fragment: frag([textNode("hello")]) }, "hello");
    assert.equal(extractCleanSelectionTextIfSpecial(plainSel), null);
    assert.equal(readCleanSelectionText(plainSel), "hello");

    // 2. Partial selection inside display math -> expands cloned range to full display formula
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

    // 3. Selection starting at exact trailing boundary of math does NOT pull formula in
    const afterLeaf = textNode(" 后文");
    afterLeaf.ownerDocument = doc;
    let edgePulled = false;
    const edgeSel = asSel({
      ...mkRange(10, 13), startContainer: leaf, endContainer: afterLeaf, commonAncestorContainer: el("p", {}, [mathEl, afterLeaf]), _fragment: frag([textNode(" 后文")]),
      cloneRange() { return { ...this, setStartBefore() { edgePulled = true; }, setEndAfter() { edgePulled = true; } }; },
    }, " 后文");
    assert.equal(extractCleanSelectionTextIfSpecial(edgeSel), null);
    assert.equal(edgePulled, false);

    // 4. Partial <ol> drag starting at item 2 keeps real numbering (2., 3.)
    const li1 = el("li", {}, [textNode("第一步")]);
    const li2 = el("li", {}, [textNode("第二步")]);
    const li3 = el("li", {}, [textNode("第三步")]);
    const ol = el("ol", {}, [li1, li2, li3]);
    li2.firstChild!.ownerDocument = doc;
    li3.firstChild!.ownerDocument = doc;
    const partialOlSel = asSel({
      ...mkRange(0, 6), startContainer: li2.firstChild!, endContainer: li3.firstChild!, commonAncestorContainer: ol,
      _fragment: frag([el("li", {}, [textNode("第二步")]), el("li", {}, [textNode("第三步")])]),
    }, "第二步\n第三步");
    assert.equal(readCleanSelectionText(partialOlSel), "2. 第二步\n3. 第三步");

    // 5. Pure table selection writes Markdown to text/plain AND clean <table> to text/html
    const tblHost = el("div", {}, [textNode("")]);
    tblHost.ownerDocument = doc;
    const pureTableSel = asSel({
      ...mkRange(0, 10), startContainer: tblHost, endContainer: tblHost, commonAncestorContainer: tblHost,
      _fragment: frag([
        el("thead", {}, [el("tr", {}, [el("th", {}, [textNode("算子")]), el("th", {}, [textNode("复杂度")])])]),
        el("tbody", {}, [el("tr", {}, [el("td", {}, [textNode("Vector")]), el("td", {}, [katexInline("O(K^2)")])])]),
      ]),
    }, "算子\t复杂度");
    const purePayload = extractCleanSelectionPayloadIfSpecial(pureTableSel);
    assert.equal(purePayload?.plain, "| 算子 | 复杂度 |\n| --- | --- |\n| Vector | $O(K^2)$ |");
    assert.equal(purePayload?.html, "<table><thead><tr><th>算子</th><th>复杂度</th></tr></thead><tbody><tr><td>Vector</td><td>$O(K^2)$</td></tr></tbody></table>");

    // Mixed prose + table writes text/plain only (no partial styled HTML)
    const mixedTableSel = asSel({
      ...mkRange(0, 10), startContainer: tblHost, endContainer: tblHost, commonAncestorContainer: tblHost,
      _fragment: frag([
        el("p", {}, [textNode("总结：")]),
        el("table", {}, [el("tbody", {}, [el("tr", {}, [el("td", {}, [textNode("A")]), el("td", {}, [textNode("B")])])])]),
      ]),
    }, "总结：\nA\tB");
    const mixedPayload = extractCleanSelectionPayloadIfSpecial(mixedTableSel);
    assert.equal(mixedPayload?.plain, "总结：\n\n| A | B |");
    assert.equal(mixedPayload?.html, undefined);

    // 6. Editable input bypass & global copy handler
    const ta = el("textarea", {}, [textNode("$x$")]);
    ta.ownerDocument = doc;
    assert.equal(extractCleanSelectionTextIfSpecial(asSel({ ...mkRange(0, 3), startContainer: ta, endContainer: ta, commonAncestorContainer: ta, _fragment: frag([katexInline("x")]) }, "$x$")), null);

    const uninstall = installRichCopyHandler(doc as unknown as Document);
    const written = new Map<string, string>();
    let prevented = false;
    const fire = () => {
      written.clear();
      prevented = false;
      doc.dispatchCopy({ defaultPrevented: false, clipboardData: { setData: (k: string, v: string) => written.set(k, v) }, preventDefault: () => { prevented = true; } } as unknown as ClipboardEvent);
    };
    activeSel = pureTableSel;
    fire();
    assert.equal(prevented, true);
    assert.equal(written.get("text/plain"), "| 算子 | 复杂度 |\n| --- | --- |\n| Vector | $O(K^2)$ |");
    assert.equal(written.get("text/html"), "<table><thead><tr><th>算子</th><th>复杂度</th></tr></thead><tbody><tr><td>Vector</td><td>$O(K^2)$</td></tr></tbody></table>");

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
