import assert from "node:assert/strict";
import test from "node:test";
import {
  classifyElementOverflow,
  expandPseudoLongText,
  type ElementLayoutMetrics,
} from "../src/lib/layoutAudit.ts";

function baseMetrics(overrides: Partial<ElementLayoutMetrics> = {}): ElementLayoutMetrics {
  return {
    clientWidth: 160,
    clientHeight: 30,
    scrollWidth: 160,
    scrollHeight: 30,
    overflowX: "visible",
    overflowY: "visible",
    textOverflow: "clip",
    webkitLineClamp: "none",
    position: "static",
    zIndex: 0,
    rectLeft: 40,
    rectRight: 200,
    rectWidth: 160,
    rectHeight: 30,
    viewportWidth: 1280,
    hasTextContent: true,
    ...overrides,
  };
}

test("classifyElementOverflow flags fixed-height vertical text wrap overflow", () => {
  assert.equal(
    classifyElementOverflow(baseMetrics({ clientHeight: 30, scrollHeight: 44 })),
    "vertical-clip",
  );
  // Scrollable containers and line-clamped blocks are intentional, not bugs.
  assert.equal(
    classifyElementOverflow(baseMetrics({ clientHeight: 30, scrollHeight: 80, overflowY: "auto" })),
    null,
  );
  assert.equal(
    classifyElementOverflow(
      baseMetrics({ clientHeight: 36, scrollHeight: 72, overflowY: "hidden", webkitLineClamp: "2" }),
    ),
    null,
  );
});

test("classifyElementOverflow flags unclipped horizontal spill but allows ellipsis", () => {
  assert.equal(
    classifyElementOverflow(baseMetrics({ clientWidth: 120, scrollWidth: 164 })),
    "horizontal-overflow",
  );
  assert.equal(
    classifyElementOverflow(
      baseMetrics({
        clientWidth: 120,
        scrollWidth: 164,
        overflowX: "hidden",
        textOverflow: "ellipsis",
      }),
    ),
    null,
  );
});

test("classifyElementOverflow flags floating popovers clipped past viewport edges", () => {
  assert.equal(
    classifyElementOverflow(
      baseMetrics({
        position: "fixed",
        zIndex: 100,
        rectLeft: -12,
        rectRight: 224,
        rectWidth: 236,
        viewportWidth: 1280,
        hasTextContent: false,
      }),
    ),
    "viewport-clip",
  );
  assert.equal(
    classifyElementOverflow(
      baseMetrics({
        position: "fixed",
        zIndex: 100,
        rectLeft: 1080,
        rectRight: 1316,
        rectWidth: 236,
        viewportWidth: 1280,
        hasTextContent: false,
      }),
    ),
    "viewport-clip",
  );
});

test("expandPseudoLongText stretches short CJK/Latin labels while skipping numbers and long prose", () => {
  assert.equal(expandPseudoLongText("DeepSeek (DSH)"), "DeepSeek (DSH) (LongTestLabel)");
  assert.equal(expandPseudoLongText("重新扫描本机 CLI"), "重新扫描本机 CLI · 重新扫描本机重新扫描");
  assert.equal(expandPseudoLongText("  保存  "), "  保存 · 保存保存  ");
  assert.equal(expandPseudoLongText("42"), "42");
  assert.equal(expandPseudoLongText("v0.2.2-rc.5"), "v0.2.2-rc.5 (LongTestLabel)");
  const longText = "这是一段明显超过六十四字的说明文案，本身就已经是段落折行内容，不需要再被伪本地化拉长器重复追加后缀，以免干扰正常段落与多行说明的布局测试体验。";
  assert.ok(longText.length > 64);
  assert.equal(expandPseudoLongText(longText), longText);
});
