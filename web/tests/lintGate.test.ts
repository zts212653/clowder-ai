import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import ts from "typescript";

const WEB_ROOT = path.resolve(import.meta.dirname, "..");
const SRC_ROOT = path.join(WEB_ROOT, "src");
const OXLINT_BIN = path.join(WEB_ROOT, "node_modules", "oxlint", "bin", "oxlint");
const OXLINT_CFG = path.join(WEB_ROOT, ".oxlintrc.json");

const REACT_HOOK_NAME_RE = /^use[A-Z]/;
const PASCAL_CASE_RE = /^[A-Z]/;

interface OxlintDiagnostic {
  code?: string;
  severity?: string;
  message?: string;
}

function runOxlintJson(files: string[]): { status: number | null; codes: string[]; stderr: string } {
  const res = spawnSync(
    process.execPath,
    [OXLINT_BIN, "-c", OXLINT_CFG, "-f", "json", ...files],
    { cwd: WEB_ROOT, encoding: "utf8" },
  );
  const parsed = JSON.parse(res.stdout || "{}") as { diagnostics?: OxlintDiagnostic[] };
  const codes = (parsed.diagnostics ?? []).map((d) => String(d.code ?? ""));
  return { status: res.status, codes, stderr: res.stderr };
}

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

test("oxlint rules-of-hooks catches early-return, conditional, loop, try/catch, and custom-hook violations independently", (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "clowder-oxlint-hooks-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const cases: Array<[string, string]> = [
    [
      "EarlyReturn.tsx",
      'import { useMemo, useState } from "react";\nexport function EarlyReturn({ flag }: { flag: boolean }) { const [a] = useState(0); if (flag) return <div>{a}</div>; const b = useMemo(() => 1, []); return <div>{b}</div>; }\n',
    ],
    [
      "Conditional.tsx",
      'import { useMemo } from "react";\nexport function Conditional({ flag }: { flag: boolean }) { const v = flag ? useMemo(() => 1, []) : 0; return <div>{v}</div>; }\n',
    ],
    [
      "Loop.tsx",
      'import { useState } from "react";\nexport function Loop({ items }: { items: string[] }) { for (const _item of items) { useState(0); } return <div />;\n}\n',
    ],
    [
      "TryCatch.tsx",
      'import { useState } from "react";\nexport function TryCatch() { try { useState(0); } catch { return null; } return <div />;\n}\n',
    ],
    [
      "CustomHook.ts",
      'import { useState } from "react";\nexport function useBroken(flag: boolean) { if (flag) return 0; const [n] = useState(1); return n; }\n',
    ],
  ];

  for (const [name, source] of cases) {
    const file = path.join(tmpDir, name);
    fs.writeFileSync(file, source, "utf8");
    const res = runOxlintJson([file]);
    assert.notEqual(res.status, 0, `${name} must fail oxlint`);
    assert.ok(
      res.codes.some((c) => c.includes("rules-of-hooks")),
      `${name}: expected rules-of-hooks error, got ${JSON.stringify(res.codes)}`,
    );
  }
});

test("oxlint catches missing JSX keys, unused vars, and bad comparison sequences independently", (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "clowder-oxlint-rules-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const cases: Array<[string, string, string]> = [
    [
      "MissingKey.tsx",
      "export function MissingKey({ items }: { items: string[] }) { return <div>{items.map((x) => <span>{x}</span>)}</div>; }\n",
      "jsx-key",
    ],
    [
      "UnusedImport.ts",
      'import { unusedSymbol } from "./missing";\nexport const ok = 1;\n',
      "no-unused-vars",
    ],
    [
      "BadComparison.ts",
      'export function badCmp(side: string, reading: boolean): number { return side === "left" !== reading ? 1 : -1; }\n',
      "bad-comparison-sequence",
    ],
  ];

  for (const [name, source, expectedCode] of cases) {
    const file = path.join(tmpDir, name);
    fs.writeFileSync(file, source, "utf8");
    const res = runOxlintJson([file]);
    assert.notEqual(res.status, 0, `${name} must fail oxlint`);
    assert.ok(
      res.codes.some((c) => c.includes(expectedCode)),
      `${name}: expected ${expectedCode}, got ${JSON.stringify(res.codes)}`,
    );
  }
});

test("oxlint allows clean React patterns, underscore unused args, and defensive listener snapshots", (t) => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "clowder-oxlint-pos-"));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const cleanFile = path.join(tmpDir, "CleanSample.tsx");
  fs.writeFileSync(
    cleanFile,
    [
      'import { useMemo, useRef, useState } from "react";',
      "",
      "const listeners = new Set<() => void>();",
      "export function emitSnapshot(_reason: string): void {",
      "  for (const cb of [...listeners]) cb();",
      "}",
      "",
      "export function CleanComp({ items, onSelect }: { items: string[]; onSelect: (v: string) => void }) {",
      "  const [selected, setSelected] = useState('');",
      "  const latestOnSelect = useRef(onSelect);",
      "  latestOnSelect.current = onSelect;",
      "  const count = useMemo(() => items.length, [items]);",
      "  return (",
      "    <div>",
      "      <span>{count}:{selected}</span>",
      "      {items.map((item) => (",
      "        <button key={item} type='button' onClick={() => { setSelected(item); latestOnSelect.current(item); }}>",
      "          {item}",
      "        </button>",
      "      ))}",
      "    </div>",
      "  );",
      "}",
      "",
    ].join("\n"),
    "utf8",
  );

  const res = runOxlintJson([cleanFile]);
  assert.equal(res.status, 0, `expected clean sample to pass, got codes=${JSON.stringify(res.codes)} stderr=${res.stderr}`);
  assert.deepEqual(res.codes, []);
});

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
