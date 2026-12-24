import assert from "node:assert/strict";
import test from "node:test";
import {
  WORK_FIT_DESKTOP_WIDTH,
  WORK_FIT_MEDIUM_WIDTH,
  buildWorkPreviewSrcDoc,
  mergeDetectedWideWidth,
  parseWorkPreviewMetrics,
  resolveWorkOpenExternalUrl,
  resolveWorkPreviewFit,
} from "../src/lib/workPreviewFit.ts";

test("resolveWorkPreviewFit keeps narrow responsive works at crisp 100% with zero hints", () => {
  const fit = resolveWorkPreviewFit({
    mode: "auto",
    stageWidth: 680,
    stageHeight: 720,
    windowExpanded: false,
    detectedWideWidth: null,
    measuredHeight: 540,
  });
  assert.equal(fit.scaled, false);
  assert.equal(fit.scale, 1);
  assert.equal(fit.virtualWidth, null);
  assert.equal(fit.autoApplied, false);
  assert.equal(fit.isOverflowing, false);
  assert.equal(fit.label, "100%");
  assert.equal(fit.showQuietHint, null);
});

test("resolveWorkPreviewFit auto-scales wide overflowing prototype inside narrow right pane", () => {
  const fit = resolveWorkPreviewFit({
    mode: "auto",
    stageWidth: 680,
    stageHeight: 700,
    windowExpanded: false,
    detectedWideWidth: 1280,
    measuredHeight: 760,
  });
  assert.equal(fit.scaled, true);
  assert.equal(fit.autoApplied, true);
  assert.equal(fit.virtualWidth, 1280);
  // (680 - 24) / 1280 = 0.5125
  assert.ok(Math.abs(fit.scale - 656 / 1280) < 1e-6);
  assert.equal(fit.scaledWidth, Math.round(1280 * fit.scale));
  assert.ok((fit.virtualHeight ?? 0) >= Math.ceil((700 - 24) / fit.scale));
  assert.equal(fit.label, "适配 51%");
  assert.equal(fit.showQuietHint, "auto-scaled");
});

test("resolveWorkPreviewFit restores 100% automatically when expanded to window fullscreen", () => {
  const fit = resolveWorkPreviewFit({
    mode: "auto",
    stageWidth: 1440,
    stageHeight: 860,
    windowExpanded: true,
    detectedWideWidth: 1280,
    measuredHeight: 760,
  });
  assert.equal(fit.scaled, false);
  assert.equal(fit.scale, 1);
  assert.equal(fit.virtualWidth, null);
  assert.equal(fit.label, "100%");
  assert.equal(fit.showQuietHint, null);
});

test("resolveWorkPreviewFit honors manual 100% mode and offers quiet overflow hint only in narrow pane", () => {
  const narrow = resolveWorkPreviewFit({
    mode: "actual",
    stageWidth: 680,
    stageHeight: 700,
    windowExpanded: false,
    detectedWideWidth: 1280,
    measuredHeight: 760,
  });
  assert.equal(narrow.scaled, false);
  assert.equal(narrow.scale, 1);
  assert.equal(narrow.isOverflowing, true);
  assert.equal(narrow.showQuietHint, "overflow-actual");

  const fullscreen = resolveWorkPreviewFit({
    mode: "actual",
    stageWidth: 1440,
    stageHeight: 860,
    windowExpanded: true,
    detectedWideWidth: 1280,
    measuredHeight: 760,
  });
  assert.equal(fullscreen.showQuietHint, null);
});

test("resolveWorkPreviewFit supports manual fit1280 / fit1024 and unscales when pane is wide enough", () => {
  const f1024 = resolveWorkPreviewFit({
    mode: "fit1024",
    stageWidth: 680,
    stageHeight: 700,
    windowExpanded: false,
    detectedWideWidth: null,
    measuredHeight: 600,
  });
  assert.equal(f1024.scaled, true);
  assert.equal(f1024.virtualWidth, WORK_FIT_MEDIUM_WIDTH);
  assert.equal(f1024.autoApplied, false);
  assert.equal(f1024.showQuietHint, null);
  assert.match(f1024.label, /^1024 · \d+%$/);

  const wideEnough = resolveWorkPreviewFit({
    mode: "fit1280",
    stageWidth: WORK_FIT_DESKTOP_WIDTH + 40,
    stageHeight: 800,
    windowExpanded: true,
    detectedWideWidth: 1280,
    measuredHeight: 600,
  });
  assert.equal(wideEnough.scaled, false);
  assert.equal(wideEnough.scale, 1);
  assert.equal(wideEnough.label, "100%");
});

test("resolveWorkPreviewFit handles zero / NaN / extreme tiny stage widths safely", () => {
  const invalid = resolveWorkPreviewFit({
    mode: "auto",
    stageWidth: Number.NaN,
    stageHeight: 0,
    windowExpanded: false,
    detectedWideWidth: 1280,
    measuredHeight: 0,
  });
  assert.equal(invalid.scaled, false);
  assert.equal(invalid.scale, 1);

  const tiny = resolveWorkPreviewFit({
    mode: "fit1280",
    stageWidth: 180,
    stageHeight: 400,
    windowExpanded: false,
    detectedWideWidth: 1280,
    measuredHeight: 500,
  });
  assert.equal(tiny.scaled, true);
  assert.ok(tiny.scale >= 0.25);
});

test("mergeDetectedWideWidth avoids oscillation when scaled iframe reports no overflow", () => {
  // Step 1: Narrow pane detects squished layout
  const first = mergeDetectedWideWidth(
    null,
    {
      viewportWidth: 680,
      naturalWidth: 680,
      naturalHeight: 900,
      overflow: false,
      squished: true,
      suggestedWidth: 1280,
    },
    false,
  );
  assert.equal(first, 1280);

  // Step 2: After scaling to 1280px virtual width, iframe reports no overflow -> must stay sticky!
  const second = mergeDetectedWideWidth(
    first,
    {
      viewportWidth: 1280,
      naturalWidth: 1280,
      naturalHeight: 740,
      overflow: false,
      squished: false,
      suggestedWidth: null,
    },
    true,
  );
  assert.equal(second, 1280);

  // Step 3: Narrow responsive page stays null
  const narrowClean = mergeDetectedWideWidth(
    null,
    {
      viewportWidth: 680,
      naturalWidth: 640,
      naturalHeight: 520,
      overflow: false,
      squished: false,
      suggestedWidth: null,
    },
    false,
  );
  assert.equal(narrowClean, null);
});

test("parseWorkPreviewMetrics rejects malformed or mismatched frameId messages", () => {
  assert.equal(parseWorkPreviewMetrics(null, "f1"), null);
  assert.equal(
    parseWorkPreviewMetrics({ __clowderWorkMetrics: true, id: "other", viewportWidth: 680, naturalWidth: 1200 }, "f1"),
    null,
  );
  assert.equal(
    parseWorkPreviewMetrics({ __clowderWorkMetrics: true, id: "f1", viewportWidth: -1, naturalWidth: 1200 }, "f1"),
    null,
  );

  const ok = parseWorkPreviewMetrics(
    {
      __clowderWorkMetrics: true,
      id: "f1",
      viewportWidth: 680,
      naturalWidth: 1220,
      naturalHeight: 780,
      overflow: true,
      squished: false,
      suggestedWidth: 1244,
    },
    "f1",
  );
  assert.deepEqual(ok, {
    viewportWidth: 680,
    naturalWidth: 1220,
    naturalHeight: 780,
    overflow: true,
    squished: false,
    suggestedWidth: 1244,
  });
});

test("buildWorkPreviewSrcDoc injects strict CSP, base origin, and probe script without altering author CSS", () => {
  const html = "<!doctype html><html><head><title>Demo</title></head><body><div>Hi</div></body></html>";
  const doc = buildWorkPreviewSrcDoc(html, "frame-1", "http://127.0.0.1:4190");
  assert.match(doc, /Content-Security-Policy/);
  assert.match(doc, /connect-src 'none'/);
  assert.match(doc, /<base href="http:\/\/127\.0\.0\.1:4190\/">/);
  assert.match(doc, /__clowderWorkMetrics/);
  assert.match(doc, /"frame-1"/);

  // Respect existing <base> tag without duplicating
  const withBase = '<html><head><base href="https://example.com/"></head><body></body></html>';
  const docWithBase = buildWorkPreviewSrcDoc(withBase, "frame-2", "http://127.0.0.1:4190");
  assert.equal((docWithBase.match(/<base\b/gi) ?? []).length, 1);
});

test("resolveWorkOpenExternalUrl normalizes relative API urls and blocks unsafe/blob urls", () => {
  assert.equal(
    resolveWorkOpenExternalUrl("/api/v1/works/wk_1/versions/1/raw?csp=2", "http://127.0.0.1:4190"),
    "http://127.0.0.1:4190/api/v1/works/wk_1/versions/1/raw?csp=2",
  );
  assert.equal(resolveWorkOpenExternalUrl("blob:http://localhost/abc", "http://localhost:4190"), null);
  assert.equal(resolveWorkOpenExternalUrl("javascript:alert(1)", "http://localhost:4190"), null);
  assert.equal(resolveWorkOpenExternalUrl("", "http://localhost:4190"), null);
});
