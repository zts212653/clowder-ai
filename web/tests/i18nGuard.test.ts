import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import ts from "typescript";

const CJK_RE = /[\u4e00-\u9fff]/;

// Dictionaries where bilingual zh/en literals are intentionally defined.
const DICTIONARY_FILES = new Set(["lib/i18n.ts", "lib/uiStyle.tsx", "lib/avatarCatalog.ts", "lib/catEmotes.ts"]);

// Explicit narrow allowlist of non-UI protocol/backend matcher literals.
// Never add display copy here — wrap UI copy in t(...), L(zh, en), or tr(zh, en).
const PROTOCOL_CJK_ALLOWLIST: Record<string, ReadonlySet<string>> = {
  "components/chat/ChatPane.tsx": new Set(["自动重试"]),
  "components/mobile/MobileComposer.tsx": new Set(["全体"]),
  "lib/changelogView.ts": new Set(["新功能", "改进", "优化", "修复"]),
  "lib/composerHighlight.ts": new Set(["全体", "本帖", "本话题"]),
  "lib/notifications.ts": new Set(["外部事件提醒：", "已暂停自动接力"]),
  "lib/sidebarCatGroups.ts": new Set(["好友对话", "的好友对话", "我的猫咖"]),
  "lib/routingPreview.ts": new Set([
    "本帖",
    "本话题",
    "统筹",
    "上次",
    "最近",
    "将实时插话给正在干活的成员",
    "按 #ideate 并行交给偏好成员",
    "默认交给话题统筹",
    "沿用上次 @ 的首位成员",
    "沿用最近回复的成员",
    "默认交给话题偏好成员",
    "默认交给可用成员",
  ]),
};

function walkTsFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      walkTsFiles(full, out);
    } else if (entry.name.endsWith(".ts") || entry.name.endsWith(".tsx")) {
      out.push(full);
    }
  }
  return out;
}

function isInsideLocaleTernary(node: ts.Node, sf: ts.SourceFile): boolean {
  let cur: ts.Node | undefined = node.parent;
  while (cur) {
    if (ts.isConditionalExpression(cur)) {
      const condText = cur.condition.getText(sf);
      if (/\b(isEn|resolvedLocale|locale)\b/.test(condText)) {
        return true;
      }
    }
    cur = cur.parent;
  }
  return false;
}

test("frontend source contains no bare CJK user-facing literals outside i18n helpers", () => {
  const srcRoot = path.resolve(import.meta.dirname, "..", "src");
  const violations: string[] = [];

  for (const full of walkTsFiles(srcRoot)) {
    const rel = path.relative(srcRoot, full).replace(/\\/g, "/");
    if (DICTIONARY_FILES.has(rel)) continue;
    const allowed = PROTOCOL_CJK_ALLOWLIST[rel];
    const source = fs.readFileSync(full, "utf8");
    if (!CJK_RE.test(source)) continue;
    const sf = ts.createSourceFile(
      full,
      source,
      ts.ScriptTarget.Latest,
      true,
      full.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
    );

    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node)) {
        const expr = node.expression;
        const callee = ts.isIdentifier(expr)
          ? expr.text
          : ts.isPropertyAccessExpression(expr)
            ? expr.name.text
            : "";
        if (callee === "L" || callee === "tr" || callee === "pickLocale") {
          return;
        }
      }

      if (
        ts.isStringLiteral(node) ||
        ts.isNoSubstitutionTemplateLiteral(node) ||
        ts.isTemplateHead(node) ||
        ts.isTemplateMiddle(node) ||
        ts.isTemplateTail(node) ||
        ts.isJsxText(node)
      ) {
        const text = node.text;
        if (CJK_RE.test(text) && !isInsideLocaleTernary(node, sf)) {
          const trimmed = text.trim();
          if (!allowed?.has(trimmed)) {
            const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
            violations.push(`${rel}:${line + 1}: ${JSON.stringify(trimmed.slice(0, 80))}`);
          }
        }
      }
      ts.forEachChild(node, visit);
    };

    visit(sf);
  }

  assert.deepEqual(
    violations,
    [],
    `Found bare CJK literals outside t()/L()/tr() (wrap in i18n helpers):\n${violations.join("\n")}`,
  );
});

test("frontend source never hardcodes zh-CN in date/number/collation formatting", () => {
  const srcRoot = path.resolve(import.meta.dirname, "..", "src");
  const violations: string[] = [];
  const FORMAT_METHODS = new Set([
    "toLocaleString",
    "toLocaleDateString",
    "toLocaleTimeString",
    "localeCompare",
  ]);

  for (const full of walkTsFiles(srcRoot)) {
    const rel = path.relative(srcRoot, full).replace(/\\/g, "/");
    if (rel === "lib/i18n.ts") continue;
    const source = fs.readFileSync(full, "utf8");
    if (!source.includes("zh-CN")) continue;
    const sf = ts.createSourceFile(
      full,
      source,
      ts.ScriptTarget.Latest,
      true,
      full.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
    );

    const visit = (node: ts.Node) => {
      if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
        const method = node.expression.name.text;
        if (FORMAT_METHODS.has(method)) {
          for (const arg of node.arguments) {
            if (ts.isStringLiteral(arg) && arg.text === "zh-CN") {
              const { line } = sf.getLineAndCharacterOfPosition(arg.getStart(sf));
              violations.push(`${rel}:${line + 1}: ${method}(..."zh-CN")`);
            }
          }
        }
      } else if (ts.isNewExpression(node) && node.expression.getText(sf).startsWith("Intl.")) {
        for (const arg of node.arguments ?? []) {
          if (ts.isStringLiteral(arg) && arg.text === "zh-CN") {
            const { line } = sf.getLineAndCharacterOfPosition(arg.getStart(sf));
            violations.push(`${rel}:${line + 1}: new ${node.expression.getText(sf)}("zh-CN")`);
          }
        }
      }
      ts.forEachChild(node, visit);
    };

    visit(sf);
  }

  assert.deepEqual(
    violations,
    [],
    `Found hardcoded "zh-CN" formatting call (use formatLocaleTag() instead):\n${violations.join("\n")}`,
  );
});
