import assert from "node:assert/strict";
import test from "node:test";
import {
  decodeAnchorTargetId,
  githubHeadingSlug,
  isMediaOnlyHastElement,
  rehypeGithubHeadingSlugs,
  resolveImageSrcSet,
  type HastLikeNode,
} from "../src/components/markdown/githubCompat.ts";
import { preprocessMarkdown } from "../src/components/markdown/preprocess.ts";
import { rehypeNormalizeLocalFileHrefs } from "../src/lib/fileRef.ts";

test("githubHeadingSlug matches GitHub slug rules for CJK, punctuation, and ASCII", () => {
  assert.equal(githubHeadingSlug("核心功能"), "核心功能");
  assert.equal(githubHeadingSlug("多账号、自动化与远程掌控"), "多账号自动化与远程掌控");
  assert.equal(githubHeadingSlug("猫咖 · Clowder"), "猫咖--clowder");
  assert.equal(githubHeadingSlug("Quick Start (v2.0)!"), "quick-start-v20");
  assert.equal(githubHeadingSlug("API_v1 & CLI-Tools"), "api_v1--cli-tools");
});

test("rehypeGithubHeadingSlugs assigns unique GitHub slugs and preserves explicit IDs", () => {
  const tree: HastLikeNode = {
    type: "root",
    children: [
      {
        type: "element",
        tagName: "h2",
        properties: {},
        children: [{ type: "text", value: "核心功能" }],
      },
      {
        type: "element",
        tagName: "h2",
        properties: {},
        children: [{ type: "text", value: "核心功能" }],
      },
      {
        type: "element",
        tagName: "h2",
        properties: { id: "footnote-label" },
        children: [{ type: "text", value: "Footnotes" }],
      },
      {
        type: "element",
        tagName: "h3",
        properties: {},
        children: [
          { type: "text", value: "多账号、" },
          { type: "element", tagName: "code", properties: {}, children: [{ type: "text", value: "CLI" }] },
        ],
      },
    ],
  };

  rehypeGithubHeadingSlugs()(tree);

  assert.equal(tree.children?.[0].properties?.id, "核心功能");
  assert.equal(tree.children?.[1].properties?.id, "核心功能-1");
  assert.equal(tree.children?.[2].properties?.id, "footnote-label");
  assert.equal(tree.children?.[3].properties?.id, "多账号cli");
});

test("isMediaOnlyHastElement distinguishes badge links from text/mixed links", () => {
  assert.equal(
    isMediaOnlyHastElement({
      type: "element",
      tagName: "a",
      children: [{ type: "element", tagName: "img", properties: { src: "badge.svg" } }],
    }),
    true,
  );
  assert.equal(
    isMediaOnlyHastElement({
      type: "element",
      tagName: "a",
      children: [
        { type: "text", value: "  \n" },
        { type: "element", tagName: "picture", children: [] },
        { type: "text", value: " " },
      ],
    }),
    true,
  );
  assert.equal(
    isMediaOnlyHastElement({
      type: "element",
      tagName: "a",
      children: [{ type: "text", value: "LICENSE" }],
    }),
    false,
  );
  assert.equal(
    isMediaOnlyHastElement({
      type: "element",
      tagName: "a",
      children: [
        { type: "element", tagName: "img", properties: { src: "icon.png" } },
        { type: "text", value: " Read docs" },
      ],
    }),
    false,
  );
});

test("resolveImageSrcSet resolves local relative paths, preserves descriptors & CDN commas, and skips relay tunnel paths", () => {
  assert.equal(
    resolveImageSrcSet("assets/dark.png", "topic-1", "docs"),
    "/api/v1/topics/topic-1/file?path=docs%2Fassets%2Fdark.png&raw=1",
  );
  assert.equal(
    resolveImageSrcSet("a.png 1x, b.png 2x", "topic-1", "docs"),
    "/api/v1/topics/topic-1/file?path=docs%2Fa.png&raw=1 1x, /api/v1/topics/topic-1/file?path=docs%2Fb.png&raw=1 2x",
  );
  assert.equal(
    resolveImageSrcSet("https://res.cloudinary.com/demo/image/upload/w_300,h_200/sample.jpg 2x"),
    "https://res.cloudinary.com/demo/image/upload/w_300,h_200/sample.jpg 2x",
  );
  assert.equal(
    resolveImageSrcSet("assets/dark.png", "topic-1", "docs", true),
    undefined,
  );
  assert.equal(
    resolveImageSrcSet(
      "assets/dark.png 1x, https://example.com/remote.png 2x",
      "topic-1",
      "docs",
      false,
      false,
    ),
    "https://example.com/remote.png 2x",
  );
  assert.equal(
    resolveImageSrcSet("https://example.com/dark.png", "topic-1", "docs", true),
    "https://example.com/dark.png",
  );
});

test("rehypeNormalizeLocalFileHrefs normalizes Windows drive paths inside <source srcset>", () => {
  const tree: HastLikeNode = {
    type: "root",
    children: [
      {
        type: "element",
        tagName: "source",
        properties: {
          srcSet: "C:\\Users\\alice\\dark.png 2x",
        },
      },
    ],
  };
  rehypeNormalizeLocalFileHrefs()(tree);
  assert.equal(tree.children?.[0].properties?.srcSet, "file:///C:/Users/alice/dark.png 2x");
});

test("decodeAnchorTargetId decodes percent-encoded CJK anchors safely", () => {
  assert.equal(decodeAnchorTargetId("#%E6%A0%B8%E5%BF%83%E5%8A%9F%E8%83%BD"), "核心功能");
  assert.equal(decodeAnchorTargetId("#user-content-fn-1"), "user-content-fn-1");
  assert.equal(decodeAnchorTargetId("#%E0%A4%A"), "%E0%A4%A");
  assert.equal(decodeAnchorTargetId("https://example.com/#foo"), "");
});

test("preprocessMarkdown extracts valid leading YAML frontmatter without swallowing horizontal rules", () => {
  const skillDoc = [
    "---",
    "name: my-skill",
    "description: |",
    "  First line",
    "  Second line",
    "tags:",
    "  - ai",
    "  - markdown",
    "---",
    "",
    "# 正文标题",
  ].join("\n");

  const res = preprocessMarkdown(skillDoc);
  assert.equal(res.segments.length, 2);
  assert.equal(res.segments[0].kind, "frontmatter");
  if (res.segments[0].kind === "frontmatter") {
    assert.deepEqual(
      res.segments[0].entries.map((e) => e.key),
      ["name", "description", "tags"],
    );
    assert.equal(res.segments[0].entries[0].value, "my-skill");
    assert.equal(res.segments[0].entries[1].value, "First line\nSecond line");
    assert.equal(res.segments[0].entries[2].value, "• ai\n• markdown");
  }
  assert.equal(res.segments[1].kind, "markdown");
  if (res.segments[1].kind === "markdown") {
    assert.equal(res.segments[1].text.trim(), "# 正文标题");
  }

  // Plain prose separated by `---` horizontal rules must NOT be treated as frontmatter.
  const hrDoc = "---\n\n第一段普通中文\n\n---\n\n第二段";
  const hrRes = preprocessMarkdown(hrDoc);
  assert.equal(hrRes.segments.length, 1);
  assert.equal(hrRes.segments[0].kind, "markdown");
});

test("preprocessMarkdown guards currency and env-var dollars while keeping real inline math", () => {
  const mdText = (raw: string) =>
    preprocessMarkdown(raw)
      .segments.filter((s) => s.kind === "markdown")
      .map((s) => s.text)
      .join("\n");

  // Currencies & env vars escaped so remark-math won't hijack prose
  assert.equal(
    mdText("这个方案只要 $10，比之前的 $20 便宜一半。"),
    "这个方案只要 \\$10，比之前的 \\$20 便宜一半。",
  );
  assert.equal(mdText("预算 $100-$200 之间"), "预算 \\$100-\\$200 之间");
  assert.equal(mdText("检查 $HOME 和 $PATH 变量"), "检查 \\$HOME 和 \\$PATH 变量");
  assert.equal(mdText("路径 $HOME:$PATH"), "路径 \\$HOME:\\$PATH");
  assert.equal(mdText("支持 $foo、$bar 和 $10、$20"), "支持 \\$foo、\\$bar 和 \\$10、\\$20");

  // Mixed currency + real inline math on the same line (including bold & pure ASCII)
  assert.equal(
    mdText("这套方案只要 $10，复杂度仍是 $O(n \\log n)$。"),
    "这套方案只要 \\$10，复杂度仍是 $O(n \\log n)$。",
  );
  assert.equal(mdText("cost $10 and $x+1$ ok"), "cost \\$10 and $x+1$ ok");
  assert.equal(mdText("cost **$10** and **$x+1$**"), "cost **\\$10** and **$x+1$**");

  // Valid inline & display math untouched (including CJK punctuation and prose inside math)
  assert.equal(mdText("设$x=1$，则$y=2x+1$。"), "设$x=1$，则$y=2x+1$。");
  assert.equal(mdText("公式 $\\text{总价} = 10$ 成立"), "公式 $\\text{总价} = 10$ 成立");
  assert.equal(
    mdText("最初你提出的 $x^2、x^3、x^n$，现在有了一种具体的解释路径。"),
    "最初你提出的 $x^2、x^3、x^n$，现在有了一种具体的解释路径。",
  );
  assert.equal(
    mdText("支持 $x_1，x_2$、$P(成功) = 1 - P(失败)$ 与 $W_{新} = W_{旧} + \\Delta W$"),
    "支持 $x_1，x_2$、$P(成功) = 1 - P(失败)$ 与 $W_{新} = W_{旧} + \\Delta W$",
  );
  assert.equal(mdText("反引号 `$10` 和 `$20` 不动"), "反引号 `$10` 和 `$20` 不动");
});

test("preprocessMarkdown preserves blockquote prefixes around \\[...\\] display math", () => {
  const input = "> 推导如下：\n> \\[a^2 + b^2 = c^2\\]\n> 证毕。";
  const out = preprocessMarkdown(input).segments[0];
  assert.equal(out.kind, "markdown");
  if (out.kind === "markdown") {
    assert.equal(out.text, "> 推导如下：\n> $$\n> a^2 + b^2 = c^2\n> $$\n> 证毕。");
  }
});

test("rehypeNormalizeLocalFileHrefs normalizes Windows paths on <video src/poster>", () => {
  const tree: HastLikeNode = {
    type: "root",
    children: [
      {
        type: "element",
        tagName: "video",
        properties: {
          src: "C:\\demo\\clip.mp4",
          poster: "C:\\demo\\cover.png",
        },
      },
    ],
  };
  rehypeNormalizeLocalFileHrefs()(tree);
  assert.equal(tree.children?.[0].properties?.src, "file:///C:/demo/clip.mp4");
  assert.equal(tree.children?.[0].properties?.poster, "file:///C:/demo/cover.png");
});
