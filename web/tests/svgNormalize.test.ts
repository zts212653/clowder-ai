import assert from "node:assert/strict";
import test from "node:test";
import {
  computeFitScale,
  extractSvgSize,
  prepareSvgForCanvas,
  scopeSvgIds,
} from "../src/components/markdown/svgNormalize.ts";

test("extractSvgSize parses Mermaid 12 output (width=100%, inline max-width, viewBox)", () => {
  const mermaidSvg =
    '<svg id="clowder-mmd-r1-1" width="100%" xmlns="http://www.w3.org/2000/svg" viewBox="-8 -8 1582.5 420.25" style="max-width: 1582.5px;" role="graphics-document"><g/></svg>';
  assert.deepEqual(extractSvgSize(mermaidSvg), { width: 1582.5, height: 420.25 });
});

test("extractSvgSize handles explicit numeric px width/height, viewBox-only, and mixed inputs", () => {
  assert.deepEqual(
    extractSvgSize('<svg viewBox="0 0 100 50" width="800" height="400"></svg>'),
    { width: 800, height: 400 },
  );
  assert.deepEqual(
    extractSvgSize('<svg viewBox="0,0,640,320"></svg>'),
    { width: 640, height: 320 },
  );
  assert.deepEqual(
    extractSvgSize('<svg width="100%" height="360px" viewBox="0 0 900 360"></svg>'),
    { width: 900, height: 360 },
  );
  assert.deepEqual(
    extractSvgSize('<svg width="640" height="480"></svg>'),
    { width: 640, height: 480 },
  );
  assert.equal(extractSvgSize('<svg width="100%" height="100%"></svg>'), null);
  assert.equal(extractSvgSize('<svg viewBox="0 0 0 100"></svg>'), null);
  assert.equal(extractSvgSize("<div>not svg</div>"), null);
});

test("prepareSvgForCanvas strips Mermaid inline max-width and injects missing viewBox", () => {
  const mermaidSvg =
    '<svg id="m1" width="100%" style="max-width: 1582.5px; background-color: transparent;" viewBox="0 0 1582.5 420"><g/></svg>';
  const res = prepareSvgForCanvas(mermaidSvg);
  assert.equal(res.width, 1582.5);
  assert.equal(res.height, 420);
  assert.doesNotMatch(res.html, /max-width:/i);
  assert.match(res.html, /background-color:\s*transparent/i);
  assert.match(res.html, /\bwidth="100%"\s+height="100%"/);

  const noViewBox = '<svg width="640" height="360"><rect width="640" height="360"/></svg>';
  const res2 = prepareSvgForCanvas(noViewBox);
  assert.equal(res2.width, 640);
  assert.equal(res2.height, 360);
  assert.match(res2.html, /\bviewBox="0 0 640 360"/);
  assert.match(res2.html, /\bwidth="100%"\s+height="100%"/);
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
  assert.match(scoped, /id="clowder-mmd-1_arrow-zoom"/);
  assert.match(scoped, /marker-end="url\(#clowder-mmd-1_arrow-zoom\)"/);
  assert.match(scoped, /fill="url\('#g1-zoom'\)"/);
  assert.match(scoped, /xlink:href="#clowder-mmd-1_arrow-zoom"/);
  assert.match(scoped, /\bhref="#g1-zoom"/);
});

test("computeFitScale fits large diagrams inside stage and keeps small diagrams at 100%", () => {
  // Wide Mermaid diagram (1582x420) in 1200x760 stage -> fits width cleanly (~0.758)
  const wideScale = computeFitScale(1582, 420, 1200, 760);
  assert.ok(wideScale > 0.75 && wideScale < 0.77, `expected ~0.758, got ${wideScale}`);

  // Small diagram (400x260) in 1200x760 stage -> stays at 100%
  assert.equal(computeFitScale(400, 260, 1200, 760), 1);

  // Ultra-wide diagram clamps to minScale
  assert.equal(computeFitScale(10000, 200, 1000, 600), 0.2);

  // Invalid dimensions fall back safely to 1
  assert.equal(computeFitScale(0, 100, 1000, 600), 1);
  assert.equal(computeFitScale(100, 100, 0, 600), 1);
});
