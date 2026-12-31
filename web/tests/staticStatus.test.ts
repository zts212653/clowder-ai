import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { test } from "node:test";
import ts from "typescript";

const src = new URL("../src/", import.meta.url);
const css = (path: string) =>
  readFileSync(new URL(path.replaceAll("\\", "/"), src), "utf8").replace(/\/\*[^]*?\*\//g, "");
const status = css("styles/staticStatus.css");
const selectors = (list: string) => list.trim().split(/,\s*/);

// Explicit function-level allowlist for intentional self-looping requestAnimationFrame callbacks.
// One-shot rAF calls (focus, scroll, single-frame coalescing) are not self-looping and need no entry.
const SELF_LOOP_RAF_ALLOWLIST = new Set(["components/sidebar/useSidebarDrag.ts#stepAutoScroll"]);

const SVG_SMIL_TAGS = new Set(["animate", "animateTransform", "animateMotion", "set"]);

function extractScopedBlocks(text: string, header: string): string[] {
  const blocks: string[] = [];
  let idx = 0;
  while ((idx = text.indexOf(header, idx)) !== -1) {
    const open = text.indexOf("{", idx + header.length);
    if (open === -1) break;
    let depth = 1;
    let i = open + 1;
    while (i < text.length && depth > 0) {
      if (text[i] === "{") depth += 1;
      else if (text[i] === "}") depth -= 1;
      i += 1;
    }
    blocks.push(text.slice(open + 1, i - 1));
    idx = i;
  }
  return blocks;
}

function visualOverrideSelectors(block: string): Set<string> {
  const out = new Set<string>();
  for (const rule of block.matchAll(/([^{}@]+)\{([^{}]+)\}/g)) {
    const visual = rule[2].replace(/\b(?:animation\s*:\s*none|will-change\s*:\s*auto)\s*;?/g, "").trim();
    if (!visual) continue;
    for (const selector of selectors(rule[1])) {
      if (selector && !selector.startsWith("&")) out.add(selector);
    }
  }
  return out;
}

const cssFiles = (readdirSync(src, { recursive: true }) as string[]).filter(
  (file): file is string => typeof file === "string" && file.endsWith(".css"),
);
const infiniteRuleEntries = cssFiles.flatMap((file) =>
  Array.from(
    css(file).matchAll(/([^{}]+)\{([^{}]*animation(?:-iteration-count)?:[^;{}]*\binfinite\b[^{}]*)\}/g),
    (rule) => ({ file, selectors: selectors(rule[1]), hasWillChange: /\bwill-change\s*:\s*(?!auto\b)/.test(rule[2]) }),
  ),
);

for (const scope of [
  'html[data-desktop-chrome="windows"]',
  "@media (prefers-reduced-motion: reduce)",
]) {
  test(`${scope} stops all infinite status animations, including pseudo-elements`, () => {
    const [block] = extractScopedBlocks(status, scope);
    assert.ok(block, `missing ${scope} block in staticStatus.css`);
    const stopped = new Set<string>();
    const releasedWillChange = new Set<string>();
    for (const rule of block.matchAll(/([^{}]+)\{[^{}]*animation:\s*none\s*;[^{}]*\}/g)) {
      for (const selector of selectors(rule[1])) stopped.add(selector);
    }
    for (const rule of block.matchAll(/([^{}]+)\{[^{}]*will-change:\s*auto\s*;[^{}]*\}/g)) {
      for (const selector of selectors(rule[1])) releasedWillChange.add(selector);
    }
    for (const entry of infiniteRuleEntries) {
      for (const selector of entry.selectors) {
        assert.ok(stopped.has(selector), `${entry.file}: ${selector}`);
        if (entry.hasWillChange) {
          assert.ok(releasedWillChange.has(selector), `${entry.file}: ${selector} must reset will-change: auto`);
        }
      }
    }
  });
}

test("Windows static status keeps visual fallback parity with reduced-motion overrides", () => {
  const [winBlock] = extractScopedBlocks(status, 'html[data-desktop-chrome="windows"]');
  const [reduceBlock] = extractScopedBlocks(status, "@media (prefers-reduced-motion: reduce)");
  const winVisual = visualOverrideSelectors(winBlock);
  const infiniteSelectors = new Set(infiniteRuleEntries.flatMap((e) => e.selectors));

  for (const selector of visualOverrideSelectors(reduceBlock)) {
    assert.ok(winVisual.has(selector), `staticStatus.css: Windows static block missing fallback for ${selector}`);
  }
  for (const file of cssFiles) {
    if (file === "styles/staticStatus.css") continue;
    for (const block of extractScopedBlocks(css(file), "@media (prefers-reduced-motion: reduce)")) {
      for (const selector of visualOverrideSelectors(block)) {
        if (infiniteSelectors.has(selector)) {
          assert.ok(
            winVisual.has(selector),
            `${file}: Windows static block missing fallback for infinite selector ${selector}`,
          );
        }
      }
    }
  }
});

test("desktop busy states use shared motion components", () => {
  const frozen =
    /(?:^|["'\x60\s])(?:spin|is-spinning|cli-spin|comp-spin|dt-update-spin|update-spin|usage-spin|msg-wait-dots|working-routing-dots|is-indeterminate)(?=["'\x60\s]|$)|<Loader(?:2|Circle)\b/;
  for (const file of readdirSync(src, { recursive: true })) {
    if (typeof file !== "string" || !file.endsWith(".tsx")) continue;
    const path = file.replaceAll("\\", "/");
    if (/^(?:ui\/WorkingIndicator|components\/mobile\/(?:MobileComposer|MobileRelayApp))\.tsx$/.test(path)) continue;
    const match = readFileSync(new URL(path, src), "utf8").match(frozen);
    assert.ok(!match, path + ": " + match?.[0]);
  }
});

function getLine(sf: ts.SourceFile, node: ts.Node): number {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

function getPropertyNameText(name: ts.PropertyName): string {
  if (ts.isIdentifier(name) || ts.isStringLiteral(name) || ts.isNumericLiteral(name)) {
    return name.text;
  }
  return "";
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

function exprContainsInfiniteKeyword(raw: ts.Expression): boolean {
  const node = unwrapExpression(raw);
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return /\binfinite\b/i.test(node.text);
  }
  if (ts.isTemplateExpression(node)) {
    if (/\binfinite\b/i.test(node.head.text)) return true;
    return node.templateSpans.some(
      (span) =>
        /\binfinite\b/i.test(span.literal.text) || exprContainsInfiniteKeyword(span.expression),
    );
  }
  if (ts.isIdentifier(node)) return node.text === "Infinity";
  if (ts.isPropertyAccessExpression(node)) {
    return (
      ts.isIdentifier(node.expression) &&
      node.expression.text === "Number" &&
      node.name.text === "POSITIVE_INFINITY"
    );
  }
  if (ts.isConditionalExpression(node)) {
    return exprContainsInfiniteKeyword(node.whenTrue) || exprContainsInfiniteKeyword(node.whenFalse);
  }
  if (ts.isBinaryExpression(node)) {
    return exprContainsInfiniteKeyword(node.left) || exprContainsInfiniteKeyword(node.right);
  }
  return false;
}

function checkWaapiOptionsExpr(
  raw: ts.Expression,
  constObjects: Map<string, ts.ObjectLiteralExpression>,
): boolean {
  const expr = unwrapExpression(raw);
  if (ts.isIdentifier(expr)) {
    const resolved = constObjects.get(expr.text);
    return resolved ? checkWaapiOptionsExpr(resolved, constObjects) : false;
  }
  if (!ts.isObjectLiteralExpression(expr)) return false;
  for (const prop of expr.properties) {
    if (!ts.isPropertyAssignment(prop)) continue;
    if (getPropertyNameText(prop.name) !== "iterations") continue;
    if (exprContainsInfiniteKeyword(prop.initializer)) return true;
  }
  return false;
}

const INFINITE_ANIM_HINT_RE = /\b(?:infinite|Infinity|POSITIVE_INFINITY|indefinite|animate(?:Transform|Motion)?)\b|<set\b/i;

function findInfiniteAnimationViolations(filePath: string, sourceText: string, preParsed?: ts.SourceFile): string[] {
  if (!INFINITE_ANIM_HINT_RE.test(sourceText)) return [];
  const sf = preParsed ?? ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true);
  const violations: string[] = [];
  const constObjects = new Map<string, ts.ObjectLiteralExpression>();

  function collectConstObjects(node: ts.Node) {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      const unwrapped = unwrapExpression(node.initializer);
      if (ts.isObjectLiteralExpression(unwrapped)) {
        constObjects.set(node.name.text, unwrapped);
      }
    }
    ts.forEachChild(node, collectConstObjects);
  }
  collectConstObjects(sf);

  function visit(node: ts.Node) {
    // 1. Inline JSX/object style: { animation: "... infinite" } or { animationIterationCount: "infinite" | Infinity }
    if (ts.isPropertyAssignment(node)) {
      const key = getPropertyNameText(node.name);
      if (
        (key === "animation" || key === "animationIterationCount") &&
        exprContainsInfiniteKeyword(node.initializer)
      ) {
        violations.push(`${filePath}:${getLine(sf, node)}: inline ${key} infinite animation`);
      }
    }

    // 2. Direct DOM style assignment: el.style.animation = "... infinite" / style.setProperty("animation", "... infinite")
    if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isPropertyAccessExpression(node.left) &&
      (node.left.name.text === "animation" || node.left.name.text === "animationIterationCount") &&
      exprContainsInfiniteKeyword(node.right)
    ) {
      violations.push(
        `${filePath}:${getLine(sf, node)}: imperative style.${node.left.name.text} infinite animation`,
      );
    }

    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "setProperty" &&
      node.arguments.length >= 2 &&
      ts.isStringLiteral(unwrapExpression(node.arguments[0])) &&
      /^(?:animation|animation-iteration-count)$/i.test(
        (unwrapExpression(node.arguments[0]) as ts.StringLiteral).text,
      ) &&
      exprContainsInfiniteKeyword(node.arguments[1])
    ) {
      violations.push(
        `${filePath}:${getLine(sf, node)}: style.setProperty infinite animation`,
      );
    }

    // 3. Web Animations API: el.animate(keyframes, { iterations: Infinity })
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === "animate" &&
      node.arguments.length >= 2 &&
      checkWaapiOptionsExpr(node.arguments[1], constObjects)
    ) {
      violations.push(`${filePath}:${getLine(sf, node)}: Web Animations API infinite iterations`);
    }

    // 4. SVG SMIL infinite animations: <animate* repeatCount="indefinite" />
    if (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node)) {
      const tag = ts.isIdentifier(node.tagName) ? node.tagName.text : "";
      if (SVG_SMIL_TAGS.has(tag)) {
        for (const attr of node.attributes.properties) {
          if (!ts.isJsxAttribute(attr) || attr.name.getText(sf) !== "repeatCount" || !attr.initializer) {
            continue;
          }
          const raw = ts.isStringLiteral(attr.initializer)
            ? attr.initializer.text
            : ts.isJsxExpression(attr.initializer) && attr.initializer.expression
              ? attr.initializer.expression.getText(sf)
              : "";
          if (/\bindefinite\b/i.test(raw)) {
            violations.push(`${filePath}:${getLine(sf, node)}: SVG <${tag} repeatCount="indefinite">`);
          }
        }
      }
    }

    // 5. Static HTML/SVG template strings containing <animate* ... repeatCount="indefinite">
    if (
      (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) &&
      /<animate(?:Transform|Motion)?\b[^>]*\brepeatCount\s*=\s*["']?indefinite\b/i.test(node.text)
    ) {
      violations.push(`${filePath}:${getLine(sf, node)}: inline SVG string repeatCount="indefinite"`);
    }

    ts.forEachChild(node, visit);
  }

  visit(sf);
  return violations;
}

function isRequestAnimationFrameCall(raw: ts.Expression): boolean {
  const expr = unwrapExpression(raw);
  if (ts.isIdentifier(expr)) return expr.text === "requestAnimationFrame";
  if (ts.isPropertyAccessExpression(expr) && expr.name.text === "requestAnimationFrame") {
    const obj = unwrapExpression(expr.expression);
    return ts.isIdentifier(obj) && (obj.text === "window" || obj.text === "globalThis");
  }
  return false;
}

interface FunctionBindingInfo {
  displayName: string;
  outerBindingName: string | null;
  selfBindingName: string | null;
}

function resolveFunctionBinding(fn: ts.FunctionLikeDeclaration): FunctionBindingInfo | null {
  // Object/class methods and accessors do NOT create a free variable binding in the enclosing scope.
  if (
    ts.isMethodDeclaration(fn) ||
    ts.isGetAccessorDeclaration(fn) ||
    ts.isSetAccessorDeclaration(fn) ||
    ts.isConstructorDeclaration(fn)
  ) {
    const displayName = fn.name && ts.isIdentifier(fn.name) ? fn.name.text : "<method>";
    return { displayName, outerBindingName: null, selfBindingName: null };
  }

  if (ts.isFunctionDeclaration(fn)) {
    const name = fn.name && ts.isIdentifier(fn.name) ? fn.name.text : null;
    return name ? { displayName: name, outerBindingName: name, selfBindingName: name } : null;
  }

  const selfBindingName =
    ts.isFunctionExpression(fn) && fn.name && ts.isIdentifier(fn.name) ? fn.name.text : null;

  let cur: ts.Node = fn;
  while (
    cur.parent &&
    (ts.isParenthesizedExpression(cur.parent) ||
      ts.isAsExpression(cur.parent) ||
      ts.isTypeAssertionExpression(cur.parent) ||
      ts.isSatisfiesExpression(cur.parent) ||
      ts.isCallExpression(cur.parent))
  ) {
    cur = cur.parent;
  }
  const parent = cur.parent;
  let outerBindingName: string | null = null;
  if (parent) {
    if (ts.isVariableDeclaration(parent) && ts.isIdentifier(parent.name)) {
      outerBindingName = parent.name.text;
    } else if (
      ts.isBinaryExpression(parent) &&
      parent.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isIdentifier(parent.left)
    ) {
      outerBindingName = parent.left.text;
    }
  }
  const displayName = outerBindingName ?? selfBindingName;
  return displayName ? { displayName, outerBindingName, selfBindingName } : null;
}

function collectDirectCallTargets(node: ts.Node, out: Set<string>) {
  if (ts.isCallExpression(node)) {
    const callee = unwrapExpression(node.expression);
    if (ts.isIdentifier(callee)) out.add(callee.text);
  }
  ts.forEachChild(node, (child) => {
    if (!ts.isFunctionLike(child)) collectDirectCallTargets(child, out);
  });
}

interface SelfLoopRafHit {
  key: string;
  detail: string;
}

function findSelfLoopingRafCalls(filePath: string, sourceText: string, preParsed?: ts.SourceFile): SelfLoopRafHit[] {
  if (!sourceText.includes("requestAnimationFrame")) return [];
  const sf = preParsed ?? ts.createSourceFile(filePath, sourceText, ts.ScriptTarget.Latest, true);
  interface LexicalScope {
    parent: LexicalScope | null;
    bindings: Map<string, number>;
  }
  interface FnGraphNode {
    id: number;
    name: string;
    line: number;
    node: ts.FunctionLikeDeclaration;
    bodyScope: LexicalScope;
    syncEdges: Set<number>;
    rafEdges: Array<{ targetId: number; targetName: string; line: number }>;
  }

  const fnNodes: FnGraphNode[] = [];
  const fnNodeByAst = new Map<ts.FunctionLikeDeclaration, FnGraphNode>();
  const scopeByNode = new Map<ts.Node, LexicalScope>();

  const makeScope = (node: ts.Node, parent: LexicalScope | null): LexicalScope => {
    const scope: LexicalScope = { parent, bindings: new Map() };
    scopeByNode.set(node, scope);
    return scope;
  };

  const resolveBinding = (scope: LexicalScope | null, name: string): number | null => {
    let cur = scope;
    while (cur) {
      const hit = cur.bindings.get(name);
      if (hit !== undefined) return hit;
      cur = cur.parent;
    }
    return null;
  };

  // Pass 1: build lexical scopes and register only true lexical bindings (never object methods/properties).
  const rootScope = makeScope(sf, null);
  function collectScopes(node: ts.Node, currentScope: LexicalScope) {
    if (ts.isFunctionLike(node)) {
      const binding = resolveFunctionBinding(node);
      const bodyScope = makeScope(node, currentScope);
      if (binding) {
        const id = fnNodes.length;
        const entry: FnGraphNode = {
          id,
          name: binding.displayName,
          line: getLine(sf, node),
          node,
          bodyScope,
          syncEdges: new Set(),
          rafEdges: [],
        };
        fnNodes.push(entry);
        fnNodeByAst.set(node, entry);
        if (binding.outerBindingName) {
          currentScope.bindings.set(binding.outerBindingName, id);
        }
        if (binding.selfBindingName) {
          bodyScope.bindings.set(binding.selfBindingName, id);
        }
      }
      if (node.body) collectScopes(node.body, bodyScope);
      return;
    }
    const nextScope = ts.isBlock(node) ? makeScope(node, currentScope) : currentScope;
    ts.forEachChild(node, (child) => collectScopes(child, nextScope));
  }
  ts.forEachChild(sf, (child) => collectScopes(child, rootScope));

  // Pass 2: traverse function bodies (including concise arrow expression bodies!) and resolve edges in lexical scope.
  const ownerStack: FnGraphNode[] = [];
  function collectEdges(node: ts.Node, currentScope: LexicalScope) {
    if (ts.isFunctionLike(node)) {
      const entry = fnNodeByAst.get(node);
      const bodyScope = scopeByNode.get(node) ?? currentScope;
      if (entry) ownerStack.push(entry);
      if (node.body) collectEdges(node.body, bodyScope);
      if (entry) ownerStack.pop();
      return;
    }

    const activeScope = scopeByNode.get(node) ?? currentScope;
    if (ts.isCallExpression(node) && ownerStack.length > 0) {
      const owner = ownerStack[ownerStack.length - 1];
      if (isRequestAnimationFrameCall(node.expression) && node.arguments.length >= 1) {
        const arg = unwrapExpression(node.arguments[0]);
        const line = getLine(sf, node);
        if (ts.isIdentifier(arg)) {
          const targetId = resolveBinding(activeScope, arg.text);
          if (targetId !== null) {
            owner.rafEdges.push({ targetId, targetName: arg.text, line });
          }
        } else if (ts.isFunctionLike(arg) && arg.body) {
          const names = new Set<string>();
          collectDirectCallTargets(arg.body, names);
          const argScope = scopeByNode.get(arg) ?? activeScope;
          for (const targetName of names) {
            const targetId = resolveBinding(argScope, targetName);
            if (targetId !== null) {
              owner.rafEdges.push({ targetId, targetName, line });
            }
          }
        }
      } else {
        const callee = unwrapExpression(node.expression);
        if (ts.isIdentifier(callee)) {
          const targetId = resolveBinding(activeScope, callee.text);
          if (targetId !== null) owner.syncEdges.add(targetId);
        }
      }
    }

    ts.forEachChild(node, (child) => collectEdges(child, activeScope));
  }
  ts.forEachChild(sf, (child) => collectEdges(child, rootScope));

  const canReach = (startId: number, goalId: number): boolean => {
    const visited = new Set<number>();
    const queue = [startId];
    while (queue.length > 0) {
      const cur = queue.shift()!;
      if (cur === goalId) return true;
      if (visited.has(cur)) continue;
      visited.add(cur);
      const fn = fnNodes[cur];
      for (const nextId of fn.syncEdges) {
        if (!visited.has(nextId)) queue.push(nextId);
      }
      for (const raf of fn.rafEdges) {
        if (!visited.has(raf.targetId)) queue.push(raf.targetId);
      }
    }
    return false;
  };

  const hits: SelfLoopRafHit[] = [];
  for (const fn of fnNodes) {
    for (const raf of fn.rafEdges) {
      if (canReach(raf.targetId, fn.id)) {
        hits.push({
          key: `${filePath}#${fn.name}`,
          detail: `${filePath}:${raf.line}: self-looping requestAnimationFrame(${raf.targetName}) inside ${fn.name}`,
        });
      }
    }
  }
  return hits;
}

test("infinite animation guard catches inline style, WAAPI (including as const), and SVG SMIL violations while allowing finite animations", () => {
  const badInline = `export const A = () => <div style={{ animation: "pulse 1s infinite" }} />;`;
  const badCount = `export const B = () => <div style={{ animationIterationCount: Infinity }} />;`;
  const badSetProp = `export function c(el: HTMLElement) { el.style.setProperty("animation", "spin 1s infinite"); }`;
  const badWaapi = `export function d(el: HTMLElement) { el.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 1000, iterations: Infinity } as const); }`;
  const badWaapiConst = `const opts = { duration: 1000, iterations: Infinity } as const; export function d2(el: HTMLElement) { el.animate([], opts); }`;
  const badSvg = `export const E = () => <svg><animateTransform attributeName="transform" repeatCount="indefinite" /></svg>;`;
  const okFinite = `export function ok(el: HTMLElement) { el.animate([{ opacity: 0 }, { opacity: 1 }], 1800); return <div style={{ animation: "fadeIn 180ms ease-out" }} />; }`;

  assert.equal(findInfiniteAnimationViolations("A.tsx", badInline).length, 1);
  assert.equal(findInfiniteAnimationViolations("B.tsx", badCount).length, 1);
  assert.equal(findInfiniteAnimationViolations("C.ts", badSetProp).length, 1);
  assert.equal(findInfiniteAnimationViolations("D.ts", badWaapi).length, 1);
  assert.equal(findInfiniteAnimationViolations("D2.ts", badWaapiConst).length, 1);
  assert.equal(findInfiniteAnimationViolations("E.tsx", badSvg).length, 1);
  assert.equal(findInfiniteAnimationViolations("Ok.tsx", okFinite).length, 0);
});

test("self-looping rAF guard catches concise arrows, useCallback loops, and mutual loops without cross-scope false positives", () => {
  const badDirect = `export function start() { const tick = () => { window.requestAnimationFrame(tick); }; window.requestAnimationFrame(tick); }`;
  const badConcise = `export function start() { const tick = () => requestAnimationFrame(tick); requestAnimationFrame(tick); }`;
  const badUseCallback = `export function Comp() { const tick = useCallback(() => { requestAnimationFrame(tick); }, []); return tick; }`;
  const badWrapped = `export function start() { function loop() { requestAnimationFrame(() => loop()); } loop(); }`;
  const badMutual = `export function start() { function a() { requestAnimationFrame(b); } function b() { a(); } a(); }`;
  const badShadowedByMethod = `export function start() { const tick = () => { requestAnimationFrame(tick); }; const worker = { tick() {} }; tick(); }`;
  const badShadowedByProp = `export function start() { const tick = () => { requestAnimationFrame(tick); }; const worker = { tick: () => {} }; tick(); }`;
  const badNamedFnExpr = `export const obj = { run: function loop() { requestAnimationFrame(loop); } };`;
  const okOneShot = `export function focusLater(el: HTMLElement) { window.requestAnimationFrame(() => el.focus()); }`;
  const okCoalesce = `export function make() { let id = 0; const flush = () => { id = 0; }; const schedule = () => { if (!id) id = requestAnimationFrame(flush); }; return schedule; }`;
  const okSameNameDifferentScopes = `
    export function one() {
      const flush = () => {};
      const run = () => { requestAnimationFrame(flush); };
      return run;
    }
    export function two() {
      const run = () => {};
      const flush = () => { run(); };
      return flush;
    }
  `;

  assert.ok(findSelfLoopingRafCalls("Direct.ts", badDirect).length >= 1);
  assert.ok(findSelfLoopingRafCalls("Concise.ts", badConcise).length >= 1);
  assert.ok(findSelfLoopingRafCalls("UseCallback.ts", badUseCallback).length >= 1);
  assert.ok(findSelfLoopingRafCalls("Wrapped.ts", badWrapped).length >= 1);
  assert.ok(findSelfLoopingRafCalls("Mutual.ts", badMutual).length >= 1);
  assert.ok(findSelfLoopingRafCalls("ShadowedMethod.ts", badShadowedByMethod).length >= 1);
  assert.ok(findSelfLoopingRafCalls("ShadowedProp.ts", badShadowedByProp).length >= 1);
  assert.ok(findSelfLoopingRafCalls("NamedFnExpr.ts", badNamedFnExpr).length >= 1);
  assert.equal(findSelfLoopingRafCalls("OneShot.ts", okOneShot).length, 0);
  assert.equal(findSelfLoopingRafCalls("Coalesce.ts", okCoalesce).length, 0);
  assert.equal(findSelfLoopingRafCalls("DisjointScopes.ts", okSameNameDifferentScopes).length, 0);
});

type CachedSrcFile = { rel: string; content: string; sf?: ts.SourceFile };
let cachedSrcFiles: CachedSrcFile[] | null = null;
function getSrcFiles(): CachedSrcFile[] {
  return (cachedSrcFiles ??= (readdirSync(src, { recursive: true }) as string[])
    .filter((f) => typeof f === "string" && (f.endsWith(".ts") || f.endsWith(".tsx")))
    .map((f) => {
      const rel = f.replaceAll("\\", "/");
      return { rel, content: readFileSync(new URL(rel, src), "utf8") };
    }));
}
const getParsedSrcFile = (e: CachedSrcFile): ts.SourceFile =>
  (e.sf ??= ts.createSourceFile(e.rel, e.content, ts.ScriptTarget.Latest, true));

test("web/src contains no unguarded inline, Web Animations, or SVG infinite animations", () => {
  const violations: string[] = [];
  for (const entry of getSrcFiles()) {
    if (!INFINITE_ANIM_HINT_RE.test(entry.content)) continue;
    violations.push(...findInfiniteAnimationViolations(entry.rel, entry.content, getParsedSrcFile(entry)));
  }
  assert.deepEqual(
    violations,
    [],
    `Found unguarded infinite animations in web/src:\n${violations.join("\n")}`,
  );
});

test("web/src restricts self-looping requestAnimationFrame to the explicit function allowlist", () => {
  const unallowed: string[] = [];
  const matchedAllowlist = new Set<string>();

  for (const entry of getSrcFiles()) {
    if (!entry.content.includes("requestAnimationFrame")) continue;
    for (const hit of findSelfLoopingRafCalls(entry.rel, entry.content, getParsedSrcFile(entry))) {
      if (SELF_LOOP_RAF_ALLOWLIST.has(hit.key)) {
        matchedAllowlist.add(hit.key);
      } else {
        unallowed.push(hit.detail);
      }
    }
  }

  assert.deepEqual(
    unallowed,
    [],
    `Found unapproved self-looping requestAnimationFrame calls:\n${unallowed.join("\n")}`,
  );
  assert.deepEqual(
    Array.from(matchedAllowlist).sort(),
    Array.from(SELF_LOOP_RAF_ALLOWLIST).sort(),
    "SELF_LOOP_RAF_ALLOWLIST contains stale entries that no longer self-loop",
  );
});
