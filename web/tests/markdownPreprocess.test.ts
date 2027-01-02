import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import rehypeKatex from "rehype-katex";
import { REMARK_PLUGINS } from "../src/components/markdown/markdownPlugins.ts";
import { isTrailingUnclosedFence, preprocessMarkdown } from "../src/components/markdown/preprocess.ts";

function joinedText(raw: string, streaming = false): string {
  return preprocessMarkdown(raw, streaming)
    .segments.filter((s) => s.kind === "markdown")
    .map((s) => s.text)
    .join("\n");
}

test("preprocessMarkdown preserves inline and fenced clowder-action text verbatim", () => {
  const samples = [
    "1. **当前话题接力**\n" +
      "   - 跑 `clowder handoff`（或在回复里提到 ```clowder-action` 字样）。\n" +
      "2. **后台私聊唤醒**\n" +
      "   - 跑 `clowder peer send`。\n" +
      "3. 也可以说明 `<clowder-action>` 标签。",
    "历史示例：\n```clowder-action\n{\"action\":\"done\",\"title\":\"普通代码块\"}\n```\n\n正文收尾。",
    "半截示例：\n```clowder-action\n{\"action\":\"done\"",
  ];

  for (const raw of samples) {
    for (const streaming of [false, true]) {
      const out = joinedText(raw, streaming);
      assert.equal(out, raw, `streaming=${streaming}: markdown prose must never be stripped`);
    }
  }
});

test("preprocessMarkdown splits long streaming markdown into stable prefix chunks and rejoins cleanly when complete", () => {
  const para = (n: number) =>
    `### Section ${n}\n\n` +
    `Paragraph ${n} with code \`const x${n} = ${n};\` and prose explaining rendering behavior.\n\n` +
    "```ts\n" +
    `export const v${n} = ${n};\n` +
    "```";
  const prefix = Array.from({ length: 10 }, (_, idx) => para(idx + 1)).join("\n\n");
  const snap1 = `${prefix}\n\nTail chunk alpha`;
  const snap2 = `${prefix}\n\nTail chunk alpha + beta`;

  const res1 = preprocessMarkdown(snap1, true);
  const res2 = preprocessMarkdown(snap2, true);
  assert.ok(res1.segments.length >= 2, `expected streaming split into >=2 segments, got ${res1.segments.length}`);
  assert.equal(res1.segments.length, res2.segments.length);
  // Every sealed prefix segment must stay byte-identical so React.memo skips re-parsing it.
  for (let i = 0; i < res1.segments.length - 1; i += 1) {
    assert.deepEqual(res1.segments[i], res2.segments[i]);
  }
  // Once streaming finishes, merge back to a single markdown segment for full cross-document syntax.
  const done = preprocessMarkdown(snap2, false);
  assert.equal(done.segments.length, 1);
  assert.equal(done.segments[0].kind, "markdown");
});

test("preprocessMarkdown disables visual directives and html-preview rewrites in untrusted mode", () => {
  const raw = [
    "外部好友同步：",
    '::clowder-visual{file="secret.html" title="Demo"}',
    "```html preview",
    "<script>window.clowder?.fill('oops')</script>",
    "```",
  ].join("\n");

  const trusted = preprocessMarkdown(raw, false);
  assert.equal(trusted.segments.some((s) => s.kind === "visual"), true);
  assert.ok(
    trusted.segments.some((s) => s.kind === "markdown" && s.text.includes("```html-preview")),
  );

  const untrusted = preprocessMarkdown(raw, false, { disableVisuals: true });
  assert.equal(untrusted.segments.some((s) => s.kind === "visual"), false);
  assert.equal(untrusted.segments.length, 1);
  assert.equal(untrusted.segments[0].kind, "markdown");
  assert.ok(untrusted.segments[0].text.includes('::clowder-visual{file="secret.html"'));
  assert.ok(untrusted.segments[0].text.includes("```html preview"));
  assert.equal(untrusted.segments[0].text.includes("```html-preview"), false);
});

test("preprocessMarkdown sets hasMath accurately without triggering on env vars, currency, or code spans", () => {
  const cases: Array<[string, boolean]> = [
    ["运行 `$CLOWDER_BIN` 和 `$HOME`", false],
    ["价格从 $10 涨到 $20，路径 $HOME:$PATH", false],
    ["```bash\necho $HOME $$ $1\n```", false],
    ["进程号 $$ 在行尾", false],
    ["支持 $HOME、$PATH 和 $10、$20", false],
    ["时间复杂度 $O(n \\log n)$ 足够快", true],
    ["最初你提出的 $x^2、x^3、x^n$，现在有了一种具体的解释路径。", true],
    ["概率 $P(成功) = 1 - P(失败)$ 与 $x_1，x_2$", true],
    ["行内 \\(a + b = c\\) 公式", true],
    ["块级 \\[E = mc^2\\]", true],
    ["单行 $$x^2 + y^2 = z^2$$ 块", true],
    ["$$\n\\sum_{i=1}^n i\n$$", true],
    ["- $$\n  x + y", true],
    ["```math\nE = mc^2\n```", true],
  ];
  for (const [input, expected] of cases) {
    assert.equal(preprocessMarkdown(input, false).hasMath, expected, input);
  }
});

test("isTrailingUnclosedFence only marks the trailing unclosed fence during streaming", () => {
  const sample = "```mermaid\ngraph TD\nA-->B\n```\n\n```ts\nconst x = 1;\n";
  const seg = preprocessMarkdown(sample, true).segments[0];
  assert.equal(seg.kind, "markdown");
  assert.equal(seg.unclosedFence, true);
  const trimmedLen = seg.text.trimEnd().length;
  const firstEnd = seg.text.indexOf("```\n\n") + 3;

  // Earlier closed mermaid block must stay closed (not streaming) while a later fence streams.
  assert.equal(isTrailingUnclosedFence(firstEnd, trimmedLen, true), false);
  // Trailing unclosed block reaches EOF / trimmed end.
  assert.equal(isTrailingUnclosedFence(seg.text.length, trimmedLen, true), true);
  assert.equal(isTrailingUnclosedFence(trimmedLen, trimmedLen, true), true);
  // Closed segments never mark any block as streaming.
  assert.equal(isTrailingUnclosedFence(seg.text.length, trimmedLen, false), false);
  assert.equal(isTrailingUnclosedFence(undefined, trimmedLen, false), false);
  // Missing position on an unclosed segment safely falls back to streaming.
  assert.equal(isTrailingUnclosedFence(undefined, trimmedLen, true), true);
});

function renderKatexHtml(raw: string): string {
  const prep = preprocessMarkdown(raw, false);
  const md = prep.segments
    .filter((s) => s.kind === "markdown")
    .map((s) => s.text)
    .join("\n");
  return renderToStaticMarkup(
    React.createElement(
      ReactMarkdown,
      {
        remarkPlugins: REMARK_PLUGINS,
        rehypePlugins: [[rehypeKatex, { throwOnError: false, strict: false }]],
      },
      md,
    ),
  );
}

test("preprocessMarkdown normalizes inline-opened/closed and standalone $$ display blocks cleanly for KaTeX", () => {
  const cases: Array<{ name: string; input: string; expectDisplay: boolean; extra?: (html: string) => void }> = [
    {
      name: "boxed aligned block followed by prose, table, and heading",
      input: [
        "当步长足够小时，取主导项，",
        "",
        "$$\\boxed{",
        "\\begin{aligned}",
        "\\Delta A_2 &\\approx \\eta^2 TKT^\\top A\\\\",
        "\\Delta B_2 &\\approx \\eta^2 BT^\\top GT",
        "\\end{aligned}",
        "}$$",
        "",
        "世界规律 $T$ 出现了**两次**。",
        "",
        "| 经历 | 方向 |",
        "|---|---|",
        "| $+T,+T$ | $+TKT^\\top A$ |",
        "",
        "### 三、再往前一步",
      ].join("\n"),
      expectDisplay: true,
      extra: (html) => {
        assert.ok(html.includes("fbox"), "boxed border should render");
        assert.ok(html.includes("<table>") && html.includes("<h3>"), "trailing table and heading must not be swallowed");
      },
    },
    {
      name: "aligned block with inline open and close delimiters",
      input: "$$\\begin{aligned}\na &= b \\\\\nc &= d\n\\end{aligned}$$",
      expectDisplay: true,
    },
    {
      name: "bare open with inline close and trailing prose",
      input: "$$\n\\begin{aligned}\na &= b\\\\\n\\end{aligned}$$ 证毕。",
      expectDisplay: true,
      extra: (html) => assert.ok(html.includes("证毕。")),
    },
    {
      name: "blockquote and list containers preserve prefixes",
      input: "> 推导：\n> $$\\boxed{\n> a = b\n> }$$\n> 证毕。\n\n- $$E = mc^2$$",
      expectDisplay: true,
      extra: (html) => assert.ok(html.includes("<blockquote>") && html.includes("<ul>")),
    },
    {
      name: "standalone single-line $$ elevates to display math while handling escaped \\$ and \\\\",
      input: "     $$A^\\top A = B + \\$10$$\n\n$$a\\\\$$",
      expectDisplay: true,
    },
    {
      name: "inline $$ and table cells stay inline without breaking layout",
      input: "| 公式 | 值 |\n|---|---|\n| $$x+y$$ | $$a$$ 和 $$b$$ |",
      expectDisplay: false,
      extra: (html) => assert.ok(html.includes("<table>") && html.includes("katex-html")),
    },
  ];

  for (const tc of cases) {
    const html = renderKatexHtml(tc.input);
    assert.equal(html.includes("katex-error"), false, `${tc.name}: unexpected katex-error in ${html}`);
    assert.equal(html.includes("katex-display"), tc.expectDisplay, `${tc.name}: display mismatch`);
    tc.extra?.(html);
  }

  // Exact CommonMark backtick matching: single-backtick span containing triple backticks
  // must not invert subsequent code spans and leak `\[...\]` into display math.
  const nestedTicks = [
    "支持 KaTeX（含 ` ```math ` 块）。",
    "实测：`> 推导如下：\\n> \\[a^2 + b^2 = c^2\\]\\n> 证毕。` 正常。",
    "双反引号 ``foo `$10` bar`` 也保留原样。",
  ].join("\n");
  const nestedHtml = renderKatexHtml(nestedTicks);
  assert.equal(nestedHtml.includes("katex-error"), false, nestedHtml);
  assert.equal(preprocessMarkdown(nestedTicks, false).hasMath, false);

  // Stray unclosed `$$` before a blank line + heading must not swallow later equations.
  const stray = "$$ 表示当前 PID\n\n### 下一节\n\n$$E = mc^2$$";
  assert.ok(joinedText(stray, false).includes("$$\nE = mc^2\n$$"));
});

test("preprocessMarkdown detects raw HTML outside code blocks/spans while ignoring autolinks and comparisons", () => {
  const htmlCases = [
    "<details><summary>展开</summary>内容</details>",
    '![badge](https://a.test/x.svg) <img src="https://img.shields.io/badge/ok-green" />',
    "按 <kbd>Cmd</kbd>+<kbd>K</kbd> 搜索",
    "<!-- comment -->\n正文",
    "换行<br/>继续",
  ];
  for (const s of htmlCases) {
    assert.equal(preprocessMarkdown(s, false).hasHtml, true, `expected hasHtml=true for: ${s}`);
  }

  const plainCases = [
    "普通 **Markdown** 和 [链接](https://example.com)",
    "自动链接 <https://example.com> 和 <user@example.com>",
    "不等式 a < b 且 c > d",
    "行内代码 `<div>ignored</div>` 与 `<span>x</span>`",
    "```html\n<details><summary>in fence</summary></details>\n```",
  ];
  for (const s of plainCases) {
    assert.equal(preprocessMarkdown(s, false).hasHtml, false, `expected hasHtml=false for: ${s}`);
  }
});
