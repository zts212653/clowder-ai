import assert from "node:assert/strict";
import test from "node:test";
import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { remarkAutolinkBoundary } from "../src/components/markdown/remarkAutolinkBoundary.ts";

function renderMd(md: string): string {
  return renderToStaticMarkup(
    React.createElement(
      ReactMarkdown,
      { remarkPlugins: [remarkGfm, remarkAutolinkBoundary] },
      md,
    ),
  );
}

test("bare autolink stops before fullwidth Chinese punctuation and brackets", () => {
  assert.equal(
    renderMd("Issue #63 已回读确认为 `CLOSED`（https://github.com/meow-club/clowder-ai-air/issues/63）。"),
    '<p>Issue #63 已回读确认为 <code>CLOSED</code>（<a href="https://github.com/meow-club/clowder-ai-air/issues/63">https://github.com/meow-club/clowder-ai-air/issues/63</a>）。</p>',
  );

  assert.equal(
    renderMd("详见 https://example.com/path，以及 https://example.com/a?b=1；最后看 https://example.com/c！"),
    '<p>详见 <a href="https://example.com/path">https://example.com/path</a>，以及 <a href="https://example.com/a?b=1">https://example.com/a?b=1</a>；最后看 <a href="https://example.com/c">https://example.com/c</a>！</p>',
  );

  assert.equal(
    renderMd("《https://example.com/bar》和【https://example.com/baz】与「https://example.com/qux」"),
    '<p>《<a href="https://example.com/bar">https://example.com/bar</a>》和【<a href="https://example.com/baz">https://example.com/baz</a>】与「<a href="https://example.com/qux">https://example.com/qux</a>」</p>',
  );

  assert.equal(
    renderMd("“https://example.com/q1”和‘https://example.com/q2’"),
    '<p>“<a href="https://example.com/q1">https://example.com/q1</a>”和‘<a href="https://example.com/q2">https://example.com/q2</a>’</p>',
  );

  assert.equal(
    renderMd("https://example.com/a（已关闭）"),
    '<p><a href="https://example.com/a">https://example.com/a</a>（已关闭）</p>',
  );

  assert.equal(
    renderMd("（https://example.com/a）。（https://example.com/b）。"),
    '<p>（<a href="https://example.com/a">https://example.com/a</a>）。（<a href="https://example.com/b">https://example.com/b</a>）。</p>',
  );
});

test("bare autolink stops before adjacent Chinese prose, emoji, and backticks without corrupting following Markdown", () => {
  assert.equal(
    renderMd("访问http://localhost:3030查看"),
    '<p>访问<a href="http://localhost:3030">http://localhost:3030</a>查看</p>',
  );

  assert.equal(
    renderMd("访问https://github.com查看"),
    '<p>访问<a href="https://github.com">https://github.com</a>查看</p>',
  );

  assert.equal(
    renderMd("打开https://example.com/docs即可"),
    '<p>打开<a href="https://example.com/docs">https://example.com/docs</a>即可</p>',
  );

  assert.equal(
    renderMd("https://example.com/a👍"),
    '<p><a href="https://example.com/a">https://example.com/a</a>👍</p>',
  );

  assert.equal(
    renderMd("详情见https://example.com/a，跑`make test`看看"),
    '<p>详情见<a href="https://example.com/a">https://example.com/a</a>，跑<code>make test</code>看看</p>',
  );

  assert.equal(
    renderMd("详情见https://example.com/a，还有**加粗**文字"),
    '<p>详情见<a href="https://example.com/a">https://example.com/a</a>，还有<strong>加粗</strong>文字</p>',
  );

  assert.equal(
    renderMd("详情见https://example.com/a，见[这里](https://example.com/b)"),
    '<p>详情见<a href="https://example.com/a">https://example.com/a</a>，见<a href="https://example.com/b">这里</a></p>',
  );

  assert.equal(
    renderMd("https://example.com/a`code`"),
    '<p><a href="https://example.com/a">https://example.com/a</a><code>code</code></p>',
  );
});

test("bare autolink preserves balanced ASCII parentheses and trims unbalanced trailing punctuation before CJK", () => {
  assert.equal(
    renderMd("括号内 (https://github.com/meow-club/clowder-ai-air/issues/63)。"),
    '<p>括号内 (<a href="https://github.com/meow-club/clowder-ai-air/issues/63">https://github.com/meow-club/clowder-ai-air/issues/63</a>)。</p>',
  );

  assert.equal(
    renderMd("(https://en.wikipedia.org/wiki/Foo_(bar))。"),
    '<p>(<a href="https://en.wikipedia.org/wiki/Foo_(bar)">https://en.wikipedia.org/wiki/Foo_(bar)</a>)。</p>',
  );

  assert.equal(
    renderMd("**https://example.com/a**。"),
    '<p><strong><a href="https://example.com/a">https://example.com/a</a></strong>。</p>',
  );

  assert.equal(
    renderMd("~~https://example.com/a~~。"),
    '<p><del><a href="https://example.com/a">https://example.com/a</a></del>。</p>',
  );

  assert.equal(
    renderMd("https://example.com/a?x=1&y=2。"),
    '<p><a href="https://example.com/a?x=1&amp;y=2">https://example.com/a?x=1&amp;y=2</a>。</p>',
  );

  assert.equal(
    renderMd("https://example.com/a_b_c"),
    '<p><a href="https://example.com/a_b_c">https://example.com/a_b_c</a></p>',
  );

  assert.equal(
    renderMd("https://example.com/a*b*c"),
    '<p><a href="https://example.com/a*b*c">https://example.com/a*b*c</a></p>',
  );
});

test("www autolinks and fallback mdast autolinks stop cleanly at CJK boundaries", () => {
  assert.equal(
    renderMd("（www.github.com/meow-club）。"),
    '<p>（<a href="http://www.github.com/meow-club">www.github.com/meow-club</a>）。</p>',
  );

  assert.equal(
    renderMd("链接：www.example.com/test，结束"),
    '<p>链接：<a href="http://www.example.com/test">www.example.com/test</a>，结束</p>',
  );

  assert.equal(
    renderMd("a&nbsp;www.example.com/test）。"),
    '<p>a\u00a0<a href="http://www.example.com/test">www.example.com/test</a>）。</p>',
  );

  assert.equal(
    renderMd("a&nbsp;www.example.com/a(b))）。"),
    '<p>a\u00a0<a href="http://www.example.com/a(b)">www.example.com/a(b)</a>)）。</p>',
  );

  assert.equal(
    renderMd("a&nbsp;www.example.com/a）。（https://example.com/b）。"),
    '<p>a\u00a0<a href="http://www.example.com/a">www.example.com/a</a>）。（<a href="https://example.com/b">https://example.com/b</a>）。</p>',
  );

  // Degenerate prefixes and glued ASCII words must not become broken links.
  assert.equal(renderMd("www.。"), "<p>www.。</p>");
  assert.equal(renderMd("https://。"), "<p>https://。</p>");
  assert.equal(renderMd("barwww.example.com"), "<p>barwww.example.com</p>");
  assert.equal(renderMd("ahttps://example.com"), "<p>ahttps://example.com</p>");
  assert.equal(
    renderMd("https://example.com/a>text"),
    '<p><a href="https://example.com/a">https://example.com/a</a>&gt;text</p>',
  );
});

test("explicit Markdown links, angle-bracket autolinks, and percent-encoded URLs keep full Unicode IRI support", () => {
  assert.equal(
    renderMd("[罗小黑战记](https://zh.wikipedia.org/wiki/罗小黑战记)。"),
    '<p><a href="https://zh.wikipedia.org/wiki/%E7%BD%97%E5%B0%8F%E9%BB%91%E6%88%98%E8%AE%B0">罗小黑战记</a>。</p>',
  );

  assert.equal(
    renderMd("[https://zh.wikipedia.org/wiki/罗小黑战记](https://zh.wikipedia.org/wiki/罗小黑战记)。"),
    '<p><a href="https://zh.wikipedia.org/wiki/%E7%BD%97%E5%B0%8F%E9%BB%91%E6%88%98%E8%AE%B0">https://zh.wikipedia.org/wiki/罗小黑战记</a>。</p>',
  );

  assert.equal(
    renderMd("<https://zh.wikipedia.org/wiki/罗小黑战记>。"),
    '<p><a href="https://zh.wikipedia.org/wiki/%E7%BD%97%E5%B0%8F%E9%BB%91%E6%88%98%E8%AE%B0">https://zh.wikipedia.org/wiki/罗小黑战记</a>。</p>',
  );

  assert.equal(
    renderMd("（https://zh.wikipedia.org/wiki/%E7%BD%97%E5%B0%8F%E9%BB%91）。"),
    '<p>（<a href="https://zh.wikipedia.org/wiki/%E7%BD%97%E5%B0%8F%E9%BB%91">https://zh.wikipedia.org/wiki/%E7%BD%97%E5%B0%8F%E9%BB%91</a>）。</p>',
  );

  // Nested URL inside Markdown link label must not break outer link.
  assert.equal(
    renderMd("[https://example.com/a](https://example.com/b)"),
    '<p><a href="https://example.com/b">https://example.com/a</a></p>',
  );
});
