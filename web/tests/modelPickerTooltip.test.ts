import assert from "node:assert/strict";
import test from "node:test";
import { buildDefaultModelTooltip } from "../src/lib/modelPickerTooltip.ts";
import { parseTooltipContent } from "../src/lib/tooltip.ts";

test("DeepSeek 保留完整标签，元组 ID 和说明放在副行", () => {
  const id = '["deepseek-official","deepseek-v4-flash"]';
  const title = buildDefaultModelTooltip({
    defaultModel: id,
    defaultModelLabel: " DeepSeek API · deepseek-v4-flash ",
    defaultDescription: " 快速响应 ",
  });
  assert.deepEqual(parseTooltipContent(title), {
    main: "CLI 默认 · DeepSeek API · deepseek-v4-flash",
    sub: `${id} · 快速响应`,
  });
});

test("只有 ID、只有标签或两者相同时只展示一次", () => {
  const model = "gpt-5.3-codex";
  for (const input of [
    { defaultModel: model },
    { defaultModelLabel: model, defaultDescription: " " },
    { defaultModel: ` ${model} `, defaultModelLabel: model },
  ]) {
    assert.deepEqual(parseTooltipContent(buildDefaultModelTooltip(input)), {
      main: "CLI 默认",
      sub: model,
    });
  }
});

test("模型信息为空时说明跟随哪个 CLI", () => {
  const title = buildDefaultModelTooltip({ defaultModel: " ", harnessLabel: " Codex " });
  assert.deepEqual(parseTooltipContent(title), { main: "CLI 默认", sub: "跟随 Codex 当前默认模型" });
});

test("没有模型和 CLI 名称时只显示主行", () => {
  assert.deepEqual(parseTooltipContent(buildDefaultModelTooltip({})), { main: "CLI 默认" });
});
