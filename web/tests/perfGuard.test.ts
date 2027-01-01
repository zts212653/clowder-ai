import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import ts from "typescript";

const srcRoot = new URL("../src/", import.meta.url);

// Explicit allowlist for sub-second (<1000ms) setInterval timers.
// Each entry must be bounded in lifetime or shared as a single idle-stopping clock.
const SUB_SECOND_INTERVAL_ALLOWLIST = new Set([
  "lib/workingTicker.ts", // single shared 150ms ticker that stops immediately when idle
  "ui/HarnessLoginModal.tsx", // 650ms interactive login modal poll, cleared on close
  "components/accounts/AddAccountModal.tsx", // 650ms interactive login modal poll, cleared on close
]);

// Explicit allowlist for components that render <iframe>.
// List/grid cards must gate iframe mounting on viewport visibility (IntersectionObserver).
const IFRAME_COMPONENT_ALLOWLIST = new Set([
  // Only mounted for the single open theme editor. Script-free sample, no external navigation.
  "components/general/ThemePreview.tsx",
  "components/WorkCard.tsx", // lazy-unmounted via observeHtmlThumbVisibility
  "components/works/WorkPreviewFrames.tsx", // single active work detail preview
  "components/CenterTabViewer.tsx", // single active center viewer tab
  "ui/PluginViewFrame.tsx", // single active plugin view
  "components/markdown/HtmlVisualFrame.tsx", // explicit inline HTML visual card
]);

// Explicit allowlist for CSS files using backdrop-filter (expensive compositor layer on WebView2).
const BACKDROP_FILTER_CSS_ALLOWLIST = new Set([
  "components/LibraryView.css",
  "components/markdown/ImageLightbox.css",
  "styles/markdown.css",
  "styles/primitives.css",
  "styles/works.css",
]);

function normalizeRelPath(file: string): string {
  return file.replaceAll("\\", "/");
}

function getLine(sf: ts.SourceFile, node: ts.Node): number {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

function unwrapExpression(expr: ts.Expression): ts.Expression {
  let cur = expr;
  while (
    ts.isParenthesizedExpression(cur) ||
    ts.isAsExpression(cur) ||
    ts.isTypeAssertionExpression(cur) ||
    ts.isSatisfiesExpression(cur) ||
    ts.isNonNullExpression(cur)
  ) {
    cur = cur.expression;
  }
  return cur;
}

function calleeName(expr: ts.Expression): string {
  const node = unwrapExpression(expr);
  if (ts.isIdentifier(node)) return node.text;
  if (ts.isPropertyAccessExpression(node)) return node.name.text;
  return "";
}

function resolveNumericDelay(
  expr: ts.Expression,
  constNumbers: Map<string, number>,
): number | null {
  const node = unwrapExpression(expr);
  if (ts.isNumericLiteral(node)) {
    const n = Number(node.text);
    return Number.isFinite(n) ? n : null;
  }
  if (ts.isIdentifier(node) && constNumbers.has(node.text)) {
    return constNumbers.get(node.text) ?? null;
  }
  return null;
}

function isCleanupReturnExpr(raw: ts.Expression): boolean {
  const expr = unwrapExpression(raw);
  if (ts.isIdentifier(expr) && expr.text === "undefined") return false;
  if (expr.kind === ts.SyntaxKind.NullKeyword) return false;
  if (ts.isVoidExpression(expr)) return false;
  return true;
}

export interface WebPerfScanResult {
  effectLeaks: string[];
  subSecondIntervals: string[];
  iframeComponents: string[];
}

export function scanTsPerfSource(relPath: string, sourceText: string): WebPerfScanResult {
  const rel = normalizeRelPath(relPath);
  if (!/(?:use(?:Layout)?Effect|setInterval|<iframe\b)/.test(sourceText)) {
    return { effectLeaks: [], subSecondIntervals: [], iframeComponents: [] };
  }
  const sf = ts.createSourceFile(
    rel,
    sourceText,
    ts.ScriptTarget.Latest,
    false,
    rel.endsWith(".tsx") ? ts.ScriptKind.TSX : ts.ScriptKind.TS,
  );

  const constNumbers = new Map<string, number>();
  const collectConsts = (node: ts.Node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const init = unwrapExpression(node.initializer);
      if (ts.isNumericLiteral(init)) {
        const val = Number(init.text);
        if (Number.isFinite(val)) constNumbers.set(node.name.text, val);
      }
    }
    ts.forEachChild(node, collectConsts);
  };
  collectConsts(sf);

  const effectLeaks: string[] = [];
  const subSecondIntervals: string[] = [];
  let hasIframe = false;

  const visit = (node: ts.Node) => {
    if (
      (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) &&
      ts.isIdentifier(node.tagName) &&
      node.tagName.text === "iframe"
    ) {
      hasIframe = true;
    }

    if (ts.isCallExpression(node)) {
      const name = calleeName(node.expression);

      // 1. useEffect / useLayoutEffect registering setInterval or addEventListener must return cleanup
      if ((name === "useEffect" || name === "useLayoutEffect") && node.arguments.length >= 1) {
        const cb = unwrapExpression(node.arguments[0]);
        if ((ts.isArrowFunction(cb) || ts.isFunctionExpression(cb)) && ts.isBlock(cb.body)) {
          const subs = new Set<string>();
          let hasCleanupReturn = false;
          const scanEffect = (cur: ts.Node) => {
            if (
              cur !== cb &&
              (ts.isArrowFunction(cur) ||
                ts.isFunctionExpression(cur) ||
                ts.isFunctionDeclaration(cur))
            ) {
              return;
            }
            if (ts.isCallExpression(cur)) {
              const cn = calleeName(cur.expression);
              if (cn === "setInterval" || cn === "addEventListener") {
                subs.add(cn);
              }
            }
            if (ts.isReturnStatement(cur) && cur.expression && isCleanupReturnExpr(cur.expression)) {
              hasCleanupReturn = true;
            }
            ts.forEachChild(cur, scanEffect);
          };
          scanEffect(cb.body);
          if (subs.size > 0 && !hasCleanupReturn) {
            effectLeaks.push(
              `${rel}:${getLine(sf, node)} ${name} registers ${[...subs].join("/")} without returning cleanup`,
            );
          }
        }
      }

      // 2. Sub-second (<1000ms) setInterval must be explicitly allowlisted
      if (name === "setInterval" && node.arguments.length >= 2) {
        const ms = resolveNumericDelay(node.arguments[1], constNumbers);
        if (ms !== null && ms < 1000) {
          subSecondIntervals.push(`${rel}:${getLine(sf, node)} setInterval(${ms}ms)`);
        }
      }
    }

    ts.forEachChild(node, visit);
  };
  visit(sf);

  return {
    effectLeaks,
    subSecondIntervals,
    iframeComponents: hasIframe ? [rel] : [],
  };
}

function listSrcFiles(extRe: RegExp): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(srcRoot, { recursive: true })) {
    if (typeof entry !== "string") continue;
    const rel = normalizeRelPath(entry);
    if (extRe.test(rel)) out.push(rel);
  }
  return out.sort();
}

test("perf guard AST scanner detects effect leaks, sub-second intervals, and raw iframes while allowing clean patterns", () => {
  const bad = scanTsPerfSource(
    "components/Demo.tsx",
    `
      const FAST_MS = 250 as const;
      function Demo() {
        useEffect(() => {
          window.addEventListener("resize", () => {});
          window.setInterval(() => {}, FAST_MS);
        }, []);
        useEffect(() => {
          if (!ready) return undefined;
          if (!active) return void 0;
          window.addEventListener("keydown", () => {});
        }, []);
        useLayoutEffect(() => {
          const id = setInterval(() => {}, 1500);
          return () => clearInterval(id);
        }, []);
        return <iframe src="/x" />;
      }
    `,
  );
  assert.equal(bad.effectLeaks.length, 2);
  assert.match(bad.effectLeaks[0], /useEffect registers .* without returning cleanup/);
  assert.match(bad.effectLeaks[1], /useEffect registers addEventListener without returning cleanup/);
  assert.equal(bad.subSecondIntervals.length, 1);
  assert.match(bad.subSecondIntervals[0], /setInterval\(250ms\)/);
  assert.deepEqual(bad.iframeComponents, ["components/Demo.tsx"]);

  const clean = scanTsPerfSource(
    "components/Clean.tsx",
    `
      function Clean() {
        useEffect(() => {
          const onResize = () => {};
          window.addEventListener("resize", onResize);
          const id = setInterval(() => {}, 2000);
          return () => {
            window.removeEventListener("resize", onResize);
            clearInterval(id);
          };
        }, []);
        return <div />;
      }
    `,
  );
  assert.deepEqual(clean.effectLeaks, []);
  assert.deepEqual(clean.subSecondIntervals, []);
  assert.deepEqual(clean.iframeComponents, []);
});

let cachedRepoPerfScan: Map<string, WebPerfScanResult> | null = null;

function getRepoPerfScan(): Map<string, WebPerfScanResult> {
  if (cachedRepoPerfScan) return cachedRepoPerfScan;
  const map = new Map<string, WebPerfScanResult>();
  for (const rel of listSrcFiles(/\.(ts|tsx)$/)) {
    const text = readFileSync(new URL(rel, srcRoot), "utf8");
    map.set(rel, scanTsPerfSource(rel, text));
  }
  cachedRepoPerfScan = map;
  return map;
}

test("web/src effects that register setInterval or addEventListener always return a cleanup function", () => {
  const leaks: string[] = [];
  for (const res of getRepoPerfScan().values()) {
    leaks.push(...res.effectLeaks);
  }
  assert.deepEqual(leaks, [], `Found effect listener/interval leaks:\n${leaks.join("\n")}`);
});

test("web/src restricts sub-second (<1000ms) setInterval timers to explicit allowlist", () => {
  const violations: string[] = [];
  const seenFiles = new Set<string>();
  for (const [rel, res] of getRepoPerfScan()) {
    const hits = res.subSecondIntervals;
    if (hits.length > 0) {
      seenFiles.add(rel);
      if (!SUB_SECOND_INTERVAL_ALLOWLIST.has(rel)) {
        violations.push(...hits);
      }
    }
  }
  assert.deepEqual(
    violations,
    [],
    `Unapproved <1000ms setInterval (prefer SSE push or >=1000ms interval):\n${violations.join("\n")}`,
  );
  // Keep allowlist tidy: fail if an allowlisted file no longer needs the exemption.
  for (const allowed of SUB_SECOND_INTERVAL_ALLOWLIST) {
    assert.ok(seenFiles.has(allowed), `Stale SUB_SECOND_INTERVAL_ALLOWLIST entry: ${allowed}`);
  }
});

test("web/src restricts <iframe> rendering to explicit allowlisted components", () => {
  const violations: string[] = [];
  const seenFiles = new Set<string>();
  for (const [rel, res] of getRepoPerfScan()) {
    if (!rel.endsWith(".tsx")) continue;
    const hits = res.iframeComponents;
    if (hits.length > 0) {
      seenFiles.add(rel);
      if (!IFRAME_COMPONENT_ALLOWLIST.has(rel)) {
        violations.push(rel);
      }
    }
  }
  assert.deepEqual(
    violations,
    [],
    `Unapproved <iframe> component (ensure viewport lazy-unmount or register in IFRAME_COMPONENT_ALLOWLIST):\n${violations.join("\n")}`,
  );
  for (const allowed of IFRAME_COMPONENT_ALLOWLIST) {
    assert.ok(seenFiles.has(allowed), `Stale IFRAME_COMPONENT_ALLOWLIST entry: ${allowed}`);
  }
});

test("web/src restricts backdrop-filter usage and keeps chat timeline message rows free of blur layers", () => {
  const violations: string[] = [];
  const seenFiles = new Set<string>();
  for (const rel of listSrcFiles(/\.css$/)) {
    const cssText = readFileSync(new URL(rel, srcRoot), "utf8").replace(/\/\*[^]*?\*\//g, "");
    if (!/(?:^|[;\s{])(?:-webkit-)?backdrop-filter\s*:/m.test(cssText)) continue;
    seenFiles.add(rel);
    if (!BACKDROP_FILTER_CSS_ALLOWLIST.has(rel)) {
      violations.push(`${rel}: unapproved backdrop-filter (avoid compositor blur in frequently repainted UI)`);
    }
  }
  assert.deepEqual(violations, [], violations.join("\n"));
  for (const allowed of BACKDROP_FILTER_CSS_ALLOWLIST) {
    assert.ok(seenFiles.has(allowed), `Stale BACKDROP_FILTER_CSS_ALLOWLIST entry: ${allowed}`);
  }
});
