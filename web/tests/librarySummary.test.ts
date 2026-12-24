import test from "node:test";
import assert from "node:assert/strict";
import { instrSetSummary } from "../src/components/library/helpers.ts";

test("built-in template summary takes precedence over its first heading line", () => {
  const text = "# 团队协作剧本\n\n> 适用范围：多成员协作任务";
  assert.equal(instrSetSummary(text, "按成员画像分工、独立复核并汇总交付的多成员协作剧本（默认关闭）"),
    "按成员画像分工、独立复核并汇总交付的多成员协作剧本（默认关闭）");
  assert.equal(instrSetSummary("# Team Playbook\n\n> Scope", "Multi-member workflow (off by default)"),
    "Multi-member workflow (off by default)");
});

test("sets without a built-in summary fall back to their first content line", () => {
  assert.equal(instrSetSummary("\n# 我的规则\n正文"), "我的规则");
  assert.equal(instrSetSummary("  "), "");
});
