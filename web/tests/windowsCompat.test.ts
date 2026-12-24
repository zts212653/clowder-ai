import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import ts from "typescript";
import { formatFileChipLabel } from "../src/lib/composerHighlight.ts";

test("formatFileChipLabel extracts basename for both POSIX and Windows paths", () => {
  assert.equal(
    formatFileChipLabel({
      raw: "`internal/server/server.go:42`",
      path: "internal/server/server.go",
      startLine: 42,
    }),
    "server.go:42",
  );
  assert.equal(
    formatFileChipLabel({
      raw: "`C:\\Users\\dev\\repo\\src\\App.tsx:10-20`",
      path: "C:\\Users\\dev\\repo\\src\\App.tsx",
      startLine: 10,
      endLine: 20,
    }),
    "App.tsx:10-20",
  );
});

test("UI components never hardcode bare macOS command symbol without cross-platform fallback", () => {
  const srcRoot = path.resolve(import.meta.dirname, "..", "src");
  const violations: string[] = [];

  function walk(dir: string) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.name.endsWith(".ts") && !entry.name.endsWith(".tsx")) {
        continue;
      }
      const lines = fs.readFileSync(full, "utf8").split(/\r?\n/);
      lines.forEach((line, idx) => {
        if (line.includes("⌘") && !line.includes("Ctrl+") && !line.includes("isMac")) {
          violations.push(`${path.relative(srcRoot, full)}:${idx + 1}: ${line.trim()}`);
        }
      });
    }
  }

  walk(srcRoot);
  assert.deepEqual(
    violations,
    [],
    `Found hardcoded macOS '⌘' without cross-platform Ctrl+ fallback:\n${violations.join("\n")}`,
  );
});

test("UI components never hardcode bare macOS '访达' without cross-platform fallback", () => {
  const srcRoot = path.resolve(import.meta.dirname, "..", "src");
  const violations: string[] = [];

  function walk(dir: string) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
        continue;
      }
      if (!entry.name.endsWith(".ts") && !entry.name.endsWith(".tsx")) {
        continue;
      }
      const lines = fs.readFileSync(full, "utf8").split(/\r?\n/);
      lines.forEach((line, idx) => {
        if (line.includes("访达") && !line.includes("isMac") && !line.includes("darwin")) {
          violations.push(`${path.relative(srcRoot, full)}:${idx + 1}: ${line.trim()}`);
        }
      });
    }
  }

  walk(srcRoot);
  assert.deepEqual(
    violations,
    [],
    `Found hardcoded macOS '访达' without cross-platform fallback:\n${violations.join("\n")}`,
  );
});

function unwrapExpr(node: ts.Expression): ts.Expression {
  let cur = node;
  while (true) {
    if (ts.isParenthesizedExpression(cur)) {
      cur = cur.expression;
    } else if (ts.isAsExpression(cur)) {
      cur = cur.expression;
    } else if (ts.isTypeAssertionExpression(cur)) {
      cur = cur.expression;
    } else if (ts.isNonNullExpression(cur)) {
      cur = cur.expression;
    } else if (ts.isSatisfiesExpression(cur)) {
      cur = cur.expression;
    } else {
      return cur;
    }
  }
}

type VarBindingKind = "metaUrl" | "url" | "other";

function isImportMetaExpr(node: ts.Expression): boolean {
  const expr = unwrapExpr(node);
  return (
    ts.isMetaProperty(expr) &&
    expr.keywordToken === ts.SyntaxKind.ImportKeyword &&
    expr.name.text === "meta"
  );
}

function isDirectImportMetaUrlExpr(node: ts.Expression): boolean {
  const expr = unwrapExpr(node);
  if (
    ts.isPropertyAccessExpression(expr) &&
    expr.name.text === "url" &&
    isImportMetaExpr(expr.expression)
  ) {
    return true;
  }
  if (
    ts.isElementAccessExpression(expr) &&
    ts.isStringLiteralLike(expr.argumentExpression) &&
    expr.argumentExpression.text === "url" &&
    isImportMetaExpr(expr.expression)
  ) {
    return true;
  }
  return false;
}

function bindingDestructuresPathname(pattern: ts.ObjectBindingPattern): boolean {
  return pattern.elements.some((el) => {
    if (el.propertyName) {
      if (ts.isIdentifier(el.propertyName) && el.propertyName.text === "pathname") return true;
      if (ts.isStringLiteralLike(el.propertyName) && el.propertyName.text === "pathname") return true;
      if (
        ts.isComputedPropertyName(el.propertyName) &&
        ts.isStringLiteralLike(el.propertyName.expression) &&
        el.propertyName.expression.text === "pathname"
      ) {
        return true;
      }
      return false;
    }
    return ts.isIdentifier(el.name) && el.name.text === "pathname";
  });
}

function collectBindingIdentifiers(name: ts.BindingName, out: string[]) {
  if (ts.isIdentifier(name)) {
    out.push(name.text);
    return;
  }
  for (const el of name.elements) {
    if (ts.isBindingElement(el)) {
      collectBindingIdentifiers(el.name, out);
    }
  }
}

function createsLexicalScope(node: ts.Node): boolean {
  return (
    ts.isBlock(node) ||
    ts.isFunctionLike(node) ||
    ts.isCatchClause(node) ||
    ts.isForStatement(node) ||
    ts.isForInStatement(node) ||
    ts.isForOfStatement(node)
  );
}

export function findImportMetaUrlPathnameViolations(filePath: string, sourceText: string): string[] {
  const sf = ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true);
  const violations: string[] = [];
  const scopes: Map<string, VarBindingKind>[] = [new Map()];

  function currentScope(): Map<string, VarBindingKind> {
    return scopes[scopes.length - 1];
  }

  function lookupVar(name: string): VarBindingKind | undefined {
    for (let i = scopes.length - 1; i >= 0; i--) {
      const hit = scopes[i].get(name);
      if (hit !== undefined) return hit;
    }
    return undefined;
  }

  function isImportMetaUrlExpr(node: ts.Expression): boolean {
    const expr = unwrapExpr(node);
    if (isDirectImportMetaUrlExpr(expr)) return true;
    return ts.isIdentifier(expr) && lookupVar(expr.text) === "metaUrl";
  }

  function containsImportMetaUrl(node: ts.Node): boolean {
    if (ts.isExpression(node) && isImportMetaUrlExpr(node)) {
      return true;
    }
    let found = false;
    ts.forEachChild(node, (child) => {
      if (!found && containsImportMetaUrl(child)) {
        found = true;
      }
    });
    return found;
  }

  function isImportMetaUrlNewExpression(node: ts.Expression): boolean {
    const expr = unwrapExpr(node);
    if (!ts.isNewExpression(expr)) return false;
    if (!ts.isIdentifier(expr.expression) || expr.expression.text !== "URL") return false;
    return Boolean(expr.arguments?.some((arg) => containsImportMetaUrl(arg)));
  }

  function isTrackedImportMetaUrlTarget(expr: ts.Expression): boolean {
    const unwrapped = unwrapExpr(expr);
    return (
      isImportMetaUrlNewExpression(unwrapped) ||
      (ts.isIdentifier(unwrapped) && lookupVar(unwrapped.text) === "url")
    );
  }

  function recordViolation(node: ts.Node) {
    const { line } = sf.getLineAndCharacterOfPosition(node.getStart(sf));
    violations.push(
      `${filePath}:${line + 1}: avoid .pathname on URL constructed from import.meta.url (returns '/D:/...' on Windows); use fileURLToPath(import.meta.url), import.meta.dirname, or pass the URL directly to fs`,
    );
  }

  function visit(node: ts.Node) {
    const pushedScope = createsLexicalScope(node);
    if (pushedScope) {
      const next = new Map<string, VarBindingKind>();
      if (ts.isFunctionLike(node)) {
        for (const param of node.parameters) {
          const names: string[] = [];
          collectBindingIdentifiers(param.name, names);
          for (const n of names) {
            next.set(n, "other");
          }
        }
      }
      if (ts.isCatchClause(node) && node.variableDeclaration) {
        const names: string[] = [];
        collectBindingIdentifiers(node.variableDeclaration.name, names);
        for (const n of names) {
          next.set(n, "other");
        }
      }
      scopes.push(next);
    }

    let target: ts.Expression | null = null;
    if (ts.isPropertyAccessExpression(node) && node.name.text === "pathname") {
      target = node.expression;
    } else if (
      ts.isElementAccessExpression(node) &&
      ts.isStringLiteralLike(node.argumentExpression) &&
      node.argumentExpression.text === "pathname"
    ) {
      target = node.expression;
    }

    if (target && isTrackedImportMetaUrlTarget(target)) {
      recordViolation(node);
    } else if (ts.isVariableDeclaration(node)) {
      if (
        ts.isObjectBindingPattern(node.name) &&
        node.initializer &&
        bindingDestructuresPathname(node.name) &&
        isTrackedImportMetaUrlTarget(node.initializer)
      ) {
        recordViolation(node);
      }
      const scope = currentScope();
      if (ts.isIdentifier(node.name)) {
        if (node.initializer && isImportMetaUrlNewExpression(node.initializer)) {
          scope.set(node.name.text, "url");
        } else if (node.initializer && isImportMetaUrlExpr(node.initializer)) {
          scope.set(node.name.text, "metaUrl");
        } else {
          scope.set(node.name.text, "other");
        }
      } else {
        const names: string[] = [];
        collectBindingIdentifiers(node.name, names);
        for (const n of names) {
          scope.set(n, "other");
        }
      }
    }

    ts.forEachChild(node, visit);

    if (pushedScope) {
      scopes.pop();
    }
  }

  visit(sf);
  return violations;
}

test("web/tests and scripts forbid .pathname on URL constructed from import.meta.url", () => {
  const badSample = [
    'import path from "node:path";',
    "const a = path.dirname(new URL(import.meta.url).pathname);",
    "const b = path.dirname(new URL('../src/App.tsx', import.meta.url).pathname);",
    "const c = path.dirname(\n  new URL(\n    '../src/App.tsx',\n    import.meta.url,\n  ).pathname,\n);",
    "const fileUrl = new URL('../src/App.tsx', import.meta.url);",
    "const d = fileUrl.pathname;",
    'const e = fileUrl["pathname"];',
    "const { pathname: f } = new URL('../src/App.tsx', import.meta.url);",
    "const { pathname } = fileUrl;",
    "const metaUrl = import.meta.url;",
    "const g = new URL('../src/App.tsx', metaUrl).pathname;",
    "const h = (new URL('.', import.meta.url) as URL).pathname;",
    "const i = new URL('.', import.meta.url)!.pathname;",
    "const j = (new URL('.', import.meta.url) satisfies URL).pathname;",
    "const k = new URL('.', import.meta['url']).pathname;",
    'const metaBracket = import.meta["url"];',
    "const l = new URL('../src/App.tsx', metaBracket).pathname;",
    "void [a, b, c, d, e, f, pathname, g, h, i, j, k, l];",
  ].join("\n");
  assert.equal(findImportMetaUrlPathnameViolations("Bad.ts", badSample).length, 13);

  const okSample = [
    'import fs from "node:fs";',
    'import path from "node:path";',
    'import { fileURLToPath } from "node:url";',
    "const a = path.dirname(fileURLToPath(import.meta.url));",
    "const b = path.resolve(import.meta.dirname, '../src');",
    "const c = fs.readFileSync(new URL('../src/App.tsx', import.meta.url), 'utf8');",
    'const reqUrl = new URL("http://127.0.0.1/api/v1/health");',
    "const d = reqUrl.pathname;",
    "function helperA() {",
    "  const base = import.meta.url;",
    "  return fileURLToPath(base);",
    "}",
    "function helperB(base: string) {",
    "  return new URL('/api', base).pathname;",
    "}",
    "function helperShadow() {",
    "  const fileUrl = new URL('.', import.meta.url);",
    "  void fileUrl;",
    "  {",
    "    const fileUrl = new URL('http://127.0.0.1/ok');",
    "    return fileUrl.pathname;",
    "  }",
    "}",
    "void [a, b, c, d, helperA, helperB, helperShadow];",
  ].join("\n");
  assert.deepEqual(findImportMetaUrlPathnameViolations("Good.ts", okSample), []);

  const repoRoot = path.resolve(import.meta.dirname, "..", "..");
  const scanRoots = [path.join(repoRoot, "web", "tests"), path.join(repoRoot, "scripts")];
  const violations: string[] = [];

  function walk(dir: string) {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name === "node_modules" || entry.name === "dist") continue;
        walk(full);
        continue;
      }
      if (!/\.(?:[mc]?[jt]s|tsx|jsx)$/.test(entry.name)) {
        continue;
      }
      const rel = path.relative(repoRoot, full).replaceAll("\\", "/");
      const source = fs.readFileSync(full, "utf8");
      violations.push(...findImportMetaUrlPathnameViolations(rel, source));
    }
  }

  for (const root of scanRoots) {
    walk(root);
  }

  assert.deepEqual(violations, [], violations.join("\n"));
});
