import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import { REMARK_PLUGINS } from "../src/components/markdown/markdownPlugins.ts";
import { preprocessMarkdown } from "../src/components/markdown/preprocess.ts";

function renderMd(raw: string): string {
  const prep = preprocessMarkdown(raw)
    .segments.filter((s) => s.kind === "markdown")
    .map((s) => s.text)
    .join("\n");
  return renderToStaticMarkup(
    React.createElement(ReactMarkdown, { remarkPlugins: REMARK_PLUGINS }, prep),
  );
}

test("renders bold and italic adjacent to CJK brackets, quotes, and punctuation", () => {
  assert.equal(
    renderMd(
      "因为现在市面上 90% 的团队都停在这套**「AI 写代码 → 提 MR → AI 批量审 → 合入」**的三段式流水线上",
    ),
    "<p>因为现在市面上 90% 的团队都停在这套<strong>「AI 写代码 → 提 MR → AI 批量审 → 合入」</strong>的三段式流水线上</p>",
  );

  assert.equal(
    renderMd(
      "如果你想在直播里把**“为什么这套看着闭环的流程，依然会架构腐化、BUG 频出”**一刀扎透",
    ),
    "<p>如果你想在直播里把<strong>“为什么这套看着闭环的流程，依然会架构腐化、BUG 频出”</strong>一刀扎透</p>",
  );

  assert.equal(
    renderMd("中文**（括号）**测试，中文**《书名》**测试，中文**【方括号】**测试"),
    "<p>中文<strong>（括号）</strong>测试，中文<strong>《书名》</strong>测试，中文<strong>【方括号】</strong>测试</p>",
  );

  assert.equal(
    renderMd('中文**(English)**测试，中文**"quote"**测试，中文**100%**确定'),
    "<p>中文<strong>(English)</strong>测试，中文<strong>&quot;quote&quot;</strong>测试，中文<strong>100%</strong>确定</p>",
  );

  assert.equal(
    renderMd("中文**加粗：**后面，中文*斜体（说明）*后续，中文***粗斜「重点」***后续"),
    "<p>中文<strong>加粗：</strong>后面，中文<em>斜体（说明）</em>后续，中文<em><strong>粗斜「重点」</strong></em>后续</p>",
  );

  assert.equal(
    renderMd("中文**C++**语言、中文**C#**开发、中文**@斑斑**你好、用**`clowder`（CLI）**跑一遍"),
    "<p>中文<strong>C++</strong>语言、中文<strong>C#</strong>开发、中文<strong>@斑斑</strong>你好、用<strong><code>clowder</code>（CLI）</strong>跑一遍</p>",
  );

  assert.equal(
    renderMd("v2.1**（正式版）**发布，English**「中文」**English"),
    "<p>v2.1<strong>（正式版）</strong>发布，English<strong>「中文」</strong>English</p>",
  );
});

test("renders GFM double-tilde strikethrough around CJK punctuation without mis-striking single-tilde ranges", () => {
  assert.equal(
    renderMd("旧方案~~「已废弃」~~新方案，把~~“错误前提”~~砍掉，删掉~~（过时）~~内容"),
    "<p>旧方案<del>「已废弃」</del>新方案，把<del>“错误前提”</del>砍掉，删掉<del>（过时）</del>内容</p>",
  );

  assert.equal(
    renderMd("不要用~~C++~~改用 Go"),
    "<p>不要用<del>C++</del>改用 Go</p>",
  );

  // Single tilde ranges & approximations must remain literal text.
  assert.equal(
    renderMd("预计 3~5 天完成，大约 10~20 分钟"),
    "<p>预计 3~5 天完成，大约 10~20 分钟</p>",
  );

  assert.equal(
    renderMd("耗时 ~3s 到 ~5s，检查 ~/notes/app.log 和 ~/other.md 文件"),
    "<p>耗时 ~3s 到 ~5s，检查 ~/notes/app.log 和 ~/other.md 文件</p>",
  );
});

test("preserves CommonMark English rules, inline code, math, autolinks, and tables", () => {
  // Pure non-CJK prose stays 100% CommonMark compliant.
  assert.equal(
    renderMd("foo**(bar)**baz and foo_bar_baz"),
    "<p>foo**(bar)**baz and foo_bar_baz</p>",
  );

  // Inline code & escaped markers stay literal.
  assert.equal(
    renderMd("行内代码 `**「不变」**` 与转义 \\*\\*「不变」\\*\\*"),
    "<p>行内代码 <code>**「不变」**</code> 与转义 **「不变」**</p>",
  );

  // Interoperability with autolink boundary & nested formatting.
  assert.equal(
    renderMd("详情见**「https://example.com/a」**即可，或者~~https://example.com/b~~。"),
    '<p>详情见<strong>「<a href="https://example.com/a">https://example.com/a</a>」</strong>即可，或者<del><a href="https://example.com/b">https://example.com/b</a></del>。</p>',
  );

  assert.equal(
    renderMd("把**外层「*内层（斜体）*与~~（删除）~~」**收口"),
    "<p>把<strong>外层「<em>内层（斜体）</em>与<del>（删除）</del>」</strong>收口</p>",
  );

  // Interoperability with dollar guard & inline math.
  assert.equal(
    renderMd("中文**$10**价格与中文**$x+1$**公式"),
    '<p>中文<strong>$10</strong>价格与中文<strong><code class="language-math math-inline">x+1</code></strong>公式</p>',
  );

  // Interoperability inside GFM tables.
  assert.equal(
    renderMd("| 停在这套**「AI」**流水线 | 旧~~「方案」~~ |\n| --- | --- |\n| 把**“问题”**砍掉 | 3~5 天 |"),
    "<table><thead><tr><th>停在这套<strong>「AI」</strong>流水线</th><th>旧<del>「方案」</del></th></tr></thead><tbody><tr><td>把<strong>“问题”</strong>砍掉</td><td>3~5 天</td></tr></tbody></table>",
  );
});
