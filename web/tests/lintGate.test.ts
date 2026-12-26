import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import ts from "typescript";

const WEB_ROOT = path.resolve(import.meta.dirname, "..");
const SRC_ROOT = path.join(WEB_ROOT, "src");

const REACT_HOOK_NAME_RE = /^use[A-Z]/;
const PASCAL_CASE_RE = /^[A-Z]/;

// oxlint's react-hooks/rules-of-hooks tracks direct `useX()` and PascalCase namespace `React.useX()` calls,
// while computed access and lowercase namespaces can both bypass that check.
export function findUnsupportedHookCalls(filePath: string, sourceText: string): string[] {
  if (!/(?:\.|["'`])use[A-Z]/.test(sourceText)) return [];
  const sf = ts.createSourceFile(
    filePath,
    sourceText,
    ts.ScriptTarget.Latest,
    true,
    filePath.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );
  const violations: string[] = [];

  function visit(node: ts.Node) {
    if (ts.isCallExpression(node)) {
      const expr = node.expression;
      let hookName = "";
      let receiver: ts.Expression | null = null;
      if (ts.isPropertyAccessExpression(expr)) {
        hookName = expr.name.text;
        receiver = expr.expression;
      } else if (ts.isElementAccessExpression(expr) && ts.isStringLiteralLike(expr.argumentExpression)) {
        hookName = expr.argumentExpression.text;
        receiver = expr.expression;
      }
      if (receiver && REACT_HOOK_NAME_RE.test(hookName)) {
        const isPascalNamespace = ts.isPropertyAccessExpression(expr) && ts.isIdentifier(receiver) && PASCAL_CASE_RE.test(receiver.text);
        if (!isPascalNamespace) {
          const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
          violations.push(
            `${filePath}:${line + 1}: avoid unsupported Hook member call "${expr.getText(sf)}()" (use named ${hookName}() or PascalCase namespace like React.${hookName}() so oxlint rules-of-hooks enforces ordering)`,
          );
        }
      }
    }
    ts.forEachChild(node, visit);
  }

  visit(sf);
  return violations;
}

function listSrcCodeFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...listSrcCodeFiles(full));
    } else if (/\.(?:tsx?|[mc]ts)$/.test(entry.name)) {
      out.push(full);
    }
  }
  return out.sort();
}

test("web/src forbids member Hook calls that bypass oxlint rules-of-hooks", () => {
  const badSample = [
    'import * as react from "react";',
    "export function Probe({ flag }: { flag: boolean }) {",
    "  const [a] = react.useState(0);",
    "  if (!flag) return null;",
    "  const [b] = hooks.useCustom();",
    "  const [c] = react['useState'](1);",
    "  const [d] = React['useState'](2);",
    "  const [e] = React[`useState`](3);",
    "  return <b>{a + b + c + d + e}</b>;",
    "}",
  ].join("\n");
  assert.equal(findUnsupportedHookCalls("Probe.tsx", badSample).length, 5);

  const okSample = [
    'import * as React from "react";',
    "export function Good() {",
    "  const [a] = React.useState(0);",
    "  const b = Hooks.useCustom();",
    "  const c = obj.userName();",
    "  return <b>{a + b + c}</b>;",
    "}",
  ].join("\n");
  assert.deepEqual(findUnsupportedHookCalls("Good.tsx", okSample), []);

  const violations: string[] = [];
  for (const full of listSrcCodeFiles(SRC_ROOT)) {
    const rel = path.relative(SRC_ROOT, full).replaceAll("\\", "/");
    const source = fs.readFileSync(full, "utf8");
    violations.push(...findUnsupportedHookCalls(rel, source));
  }
  assert.deepEqual(violations, [], violations.join("\n"));
});
