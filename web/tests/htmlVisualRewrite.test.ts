import assert from "node:assert/strict";
import test from "node:test";
import { rewriteLocalAssetUrls } from "../src/components/markdown/htmlVisualRewrite.ts";
import { scopeSvgIds } from "../src/components/markdown/svgNormalize.ts";

const ORIGIN = "http://127.0.0.1:4096";
const TOPIC_ID = "topic-123";

test("rewriteLocalAssetUrls does not corrupt <script> template literals or URL() calls", () => {
  const html = `<!doctype html>
<html>
<body>
  <div id="root"></div>
  <script>
    const AVATAR_URI = "data:image/jpeg;base64,/9j/4AAQ";
    const render = (m, im) => \`
      <span class="chip"><img src="\${AVATAR_URI}" alt="\${m.mention}" /></span>
      <img src="\${im.src}" alt="\${im.name}" />
      <div style="background: url(\${im.bg})"></div>
    \`;
    const parsed = new URL("chart.png", "https://example.com/");
    const concat = '<img src="' + AVATAR_URI + '">';
  </script>
</body>
</html>`;

  const out = rewriteLocalAssetUrls(html, TOPIC_ID, ORIGIN);
  assert.equal(out, html);
});

test("rewriteLocalAssetUrls rewrites static <img> and CSS url() while preserving data/http/hash URLs", () => {
  const html = `<!doctype html>
<html>
<head>
  <style>
    .hero { background-image: url("hero.png"); }
    .sub { background: url(./assets/bg.webp) no-repeat; }
    .grad { fill: url(#grad-1); }
    .inline-data { background: url(data:image/png;base64,AAA); }
    .remote { background: url("https://cdn.example.com/a.png"); }
  </style>
</head>
<body>
  <img src="loss_curve.png" alt="loss" />
  <img src="./grad_norm.svg" alt="grad" />
  <img src="plots/sub/fig1.png" alt="sub" />
  <img src="/abs/path/img.png" alt="abs" />
  <img src="file:///Users/demo/pic.png" alt="file" />
  <img src="data:image/png;base64,BBB" alt="data" />
  <img src="https://example.com/x.png" alt="remote" />
  <img src="/api/v1/topics/topic-123/visuals/already.png" alt="api" />
  <div style="background-image: url('tile.png')">See url(not-css.png) in prose</div>
  <div style='background-image: url("tile2.png")'></div>
</body>
</html>`;

  const out = rewriteLocalAssetUrls(html, TOPIC_ID, ORIGIN);

  assert.match(out, /url\("http:\/\/127\.0\.0\.1:4096\/api\/v1\/topics\/topic-123\/visuals\/hero\.png"\)/);
  assert.match(
    out,
    /url\(http:\/\/127\.0\.0\.1:4096\/api\/v1\/topics\/topic-123\/file\?path=\.%2Fassets%2Fbg\.webp&raw=1\)/,
  );
  assert.match(out, /fill: url\(#grad-1\);/);
  assert.match(out, /url\(data:image\/png;base64,AAA\)/);
  assert.match(out, /url\("https:\/\/cdn\.example\.com\/a\.png"\)/);

  assert.match(out, /<img src="http:\/\/127\.0\.0\.1:4096\/api\/v1\/topics\/topic-123\/visuals\/loss_curve\.png"/);
  assert.match(out, /<img src="http:\/\/127\.0\.0\.1:4096\/api\/v1\/topics\/topic-123\/visuals\/grad_norm\.svg"/);
  assert.match(
    out,
    /<img src="http:\/\/127\.0\.0\.1:4096\/api\/v1\/topics\/topic-123\/file\?path=plots%2Fsub%2Ffig1\.png&raw=1"/,
  );
  assert.match(
    out,
    /<img src="http:\/\/127\.0\.0\.1:4096\/api\/v1\/topics\/topic-123\/file\?path=%2Fabs%2Fpath%2Fimg\.png&raw=1"/,
  );
  assert.match(
    out,
    /<img src="http:\/\/127\.0\.0\.1:4096\/api\/v1\/topics\/topic-123\/file\?path=file%3A%2F%2F%2FUsers%2Fdemo%2Fpic\.png&raw=1"/,
  );
  assert.match(out, /<img src="data:image\/png;base64,BBB"/);
  assert.match(out, /<img src="https:\/\/example\.com\/x\.png"/);
  assert.match(out, /<img src="\/api\/v1\/topics\/topic-123\/visuals\/already\.png"/);
  assert.match(
    out,
    /style="background-image: url\('http:\/\/127\.0\.0\.1:4096\/api\/v1\/topics\/topic-123\/visuals\/tile\.png'\)"/,
  );
  assert.match(
    out,
    /style='background-image: url\("http:\/\/127\.0\.0\.1:4096\/api\/v1\/topics\/topic-123\/visuals\/tile2\.png"\)'/,
  );
  // Plain text outside <style> / style="..." must remain untouched.
  assert.match(out, />See url\(not-css\.png\) in prose</);
});

test("rewriteLocalAssetUrls skips comments, textarea, template placeholders, and unclosed script", () => {
  const html = [
    `<!-- <img src="commented.png"> -->`,
    `<textarea><img src="example.png"></textarea>`,
    `<template><img src="{{avatarUrl}}" /><img src="\${dynUrl}" /></template>`,
    `<img src="real.png" />`,
    `<script>const s = \`<img src="\${unclosed}" />\`;`,
  ].join("\n");

  const out = rewriteLocalAssetUrls(html, TOPIC_ID, ORIGIN);

  assert.match(out, /<!-- <img src="commented\.png"> -->/);
  assert.match(out, /<textarea><img src="example\.png"><\/textarea>/);
  assert.match(out, /<img src="\{\{avatarUrl\}\}" \/>/);
  assert.match(out, /<img src="\$\{dynUrl\}" \/>/);
  assert.match(out, /<img src="http:\/\/127\.0\.0\.1:4096\/api\/v1\/topics\/topic-123\/visuals\/real\.png" \/>/);
  assert.match(out, /const s = `<img src="\$\{unclosed\}" \/>`;$/);
});

test("scopeSvgIds rewrites root/defs IDs, url(#...), href, and <style> selectors without touching hex colors", () => {
  const svg = [
    '<svg id="clowder-mmd-1" viewBox="0 0 400 200">',
    "<style>#clowder-mmd-1{fill:#fff;}#clowder-mmd-1 .node rect{stroke:#1f1e1b;}</style>",
    '<defs><marker id="clowder-mmd-1_arrow"><path d="M0,0"/></marker><linearGradient id="g1"/></defs>',
    '<path marker-end="url(#clowder-mmd-1_arrow)" fill="url(\'#g1\')" />',
    '<use xlink:href="#clowder-mmd-1_arrow" href="#g1" />',
    "</svg>",
  ].join("");

  const scoped = scopeSvgIds(svg, "-zoom");
  assert.match(scoped, /id="clowder-mmd-1-zoom"/);
  assert.match(scoped, /#clowder-mmd-1-zoom\{fill:#fff;\}/);
  assert.match(scoped, /#clowder-mmd-1-zoom \.node rect\{stroke:#1f1e1b;\}/);
  assert.match(scoped, /marker-end="url\(#clowder-mmd-1_arrow-zoom\)"/);
  assert.match(scoped, /fill="url\('#g1-zoom'\)"/);
  assert.match(scoped, /\bhref="#g1-zoom"/);
});
