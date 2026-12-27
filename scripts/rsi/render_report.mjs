#!/usr/bin/env node
// 薄转发：渲染器实现位于 rsi-evolution 技能目录的 scripts/render_report.mjs。
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runCli } from "../../.agents/skills/rsi-evolution/scripts/render_report.mjs";

export * from "../../.agents/skills/rsi-evolution/scripts/render_report.mjs";

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  runCli();
}
