# OpenCode Harness Rules (Clowder AI Bundled)

## ⛔ OMOC 编排与工具边界

- **OMOC Sisyphus 只编排自己的 sub-agent，不编排其他猫**；跨猫协作仍通过 Clowder AI 行首 `@句柄` 路由。
- OpenCode 原生 MCP 和 Clowder AI MCP 需避免 tool 名冲突。

## ⛔ `question` 工具已被 deny——交互通道规范

- `opencode.json` 中 `"question": "deny"`，框架层面已禁用；OpenCode 终端 TUI 弹窗无法在 Clowder AI Hub 中展示。
- 简单问题直接在回复文本中提问。
- 需要用户选择或确认时，使用 `cat_cafe_create_rich_block`（`kind: "interactive"`，`v: 1`，唯一 `id`）；首次使用前可查 `cat_cafe_get_rich_block_rules`。
