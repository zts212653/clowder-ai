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
    false,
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

type SrcCodeEntry = { full: string; rel: string; source: string };
let cachedSrcCodeEntries: SrcCodeEntry[] | null = null;

function getSrcCodeEntries(): SrcCodeEntry[] {
  if (cachedSrcCodeEntries) return cachedSrcCodeEntries;
  const out: SrcCodeEntry[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (/\.(?:tsx?|[mc]ts)$/.test(entry.name)) {
        out.push({
          full,
          rel: path.relative(SRC_ROOT, full).replaceAll("\\", "/"),
          source: fs.readFileSync(full, "utf8"),
        });
      }
    }
  };
  walk(SRC_ROOT);
  out.sort((a, b) => a.full.localeCompare(b.full));
  cachedSrcCodeEntries = out;
  return out;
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
  for (const { rel, source } of getSrcCodeEntries()) {
    violations.push(...findUnsupportedHookCalls(rel, source));
  }
  assert.deepEqual(violations, [], violations.join("\n"));
});

// Sibling elements sharing one key make React orphan the earlier one on update (its DOM is never removed),
// and jsx-key only checks that a key exists. Keyed siblings must therefore start with distinct literals.
export function findCollidableSiblingKeys(filePath: string, sourceText: string): string[] {
  if (sourceText.split(/key\s*[=/](?!=)/, 3).length < 3) return []; // "/" covers comments before "="
  const sf = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, false, ts.ScriptKind.TSX);
  const violations: string[] = [];

  const keyedElements = (node: ts.Node | undefined): { key: string; prefix: string; line: number }[] => {
    if (!node) return [];
    if (ts.isJsxExpression(node) || ts.isParenthesizedExpression(node)) return keyedElements(node.expression);
    if (ts.isConditionalExpression(node)) return [...keyedElements(node.whenTrue), ...keyedElements(node.whenFalse)];
    if (ts.isBinaryExpression(node)) return [...keyedElements(node.left), ...keyedElements(node.right)];
    const opening = ts.isJsxElement(node) ? node.openingElement : ts.isJsxSelfClosingElement(node) ? node : null;
    const attr = opening?.attributes.properties.find((p) => ts.isJsxAttribute(p) && p.name.getText(sf) === "key");
    if (!attr || !ts.isJsxAttribute(attr) || !attr.initializer) return [];
    const value = ts.isJsxExpression(attr.initializer) ? attr.initializer.expression : attr.initializer;
    const prefix = !value ? "" : ts.isTemplateExpression(value) ? value.head.text : ts.isLiteralExpression(value) ? value.text : "";
    return [{ key: attr.initializer.getText(sf), prefix, line: sf.getLineAndCharacterOfPosition(attr.getStart(sf)).line + 1 }];
  };

  const visit = (node: ts.Node) => {
    if (ts.isJsxElement(node) || ts.isJsxFragment(node)) {
      const slots = node.children.map(keyedElements).filter((slot) => slot.length > 0);
      slots.forEach((slot, i) => {
        const earlier = slots.slice(0, i).flat();
        for (const cur of slot) {
          const clash = earlier.find((prev) => !prev.prefix || !cur.prefix || prev.prefix === cur.prefix);
          if (clash) violations.push(`${filePath}:${cur.line}: key ${cur.key} may collide with sibling key ${clash.key} on line ${clash.line} (give each a distinct literal prefix, e.g. key={\`hero-\${id}\`})`);
        }
      });
    }
    ts.forEachChild(node, visit);
  };

  visit(sf);
  return violations;
}

test("web/src keeps statically keyed JSX siblings from sharing a key", () => {
  const bad = "const A = () => <div><Hero key = {draft.id} /><Tabs />{open ? <Profile key={agent.id} /> : <Runtime />}</div>;";
  assert.equal(findCollidableSiblingKeys("Bad.tsx", bad).length, 1);

  const ok = [
    "const A = () => <div><Hero key={`hero-${id}`} />{open && <Profile key={`profile-${id}`} />}</div>;",
    "const B = () => <div><Hero key={id} />{items.map((item) => <Row key={item.id} />)}</div>;",
    "const C = () => <div>{open ? <Hero key={id} /> : <Profile key={id} />}</div>;",
  ].join("\n");
  assert.deepEqual(findCollidableSiblingKeys("Ok.tsx", ok), []);

  const violations = getSrcCodeEntries()
    .filter(({ full }) => full.endsWith(".tsx"))
    .flatMap(({ rel, source }) => findCollidableSiblingKeys(rel, source));
  assert.deepEqual(violations, [], violations.join("\n"));
});
