import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

const SRC_DIR = path.resolve(import.meta.dirname, "../src");

// Per-file line budget across all stylesheets (aligned with catscoop 800-LOC cap, zero legacy exemptions).
const MAX_LINES_PER_FILE = 800;
const RETIRED_STYLESHEETS = new Set([
  "styles/app.css",
  "styles/library.css",
  "styles/usage.css",
]);

const walkCache = new Map<string, string[]>();
const textCache = new Map<string, string>();

function walkFiles(dir: string, exts: string[]): string[] {
  const key = `${dir}::${exts.join(",")}`;
  const cached = walkCache.get(key);
  if (cached) return cached;
  const results: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      results.push(...walkFiles(full, exts));
    } else if (exts.some((ext) => entry.name.endsWith(ext))) {
      results.push(full);
    }
  }
  results.sort();
  walkCache.set(key, results);
  return results;
}

function readCached(filePath: string): string {
  let txt = textCache.get(filePath);
  if (txt === undefined) {
    txt = fs.readFileSync(filePath, "utf8");
    textCache.set(filePath, txt);
  }
  return txt;
}

function relSrc(filePath: string): string {
  return path.relative(SRC_DIR, filePath).split(path.sep).join("/");
}

function stripCssComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, "");
}

function extractCssClasses(css: string): Set<string> {
  const clean = stripCssComments(css);
  const classes = new Set<string>();
  // Match selectors before `{` (skipping property values inside declarations).
  const withoutDecls = clean.replace(/\{[^{}]*\}/g, "{}");
  for (const m of withoutDecls.matchAll(/\.([a-zA-Z_][a-zA-Z0-9_-]*)/g)) {
    classes.add(m[1]);
  }
  return classes;
}

test("CSS files stay within per-file line budgets and monolithic sheets stay retired", () => {
  const cssFiles = walkFiles(SRC_DIR, [".css"]);
  assert.ok(cssFiles.length > 0, "expected CSS files under web/src");

  const rels = cssFiles.map(relSrc);
  for (const retired of RETIRED_STYLESHEETS) {
    assert.ok(
      !rels.includes(retired),
      `${retired} is retired; place styles in colocated components/*.css or styles/primitives.css`,
    );
  }

  const violations: string[] = [];
  for (const file of cssFiles) {
    const rel = relSrc(file);
    const lines = readCached(file).split("\n").length;
    if (lines > MAX_LINES_PER_FILE) {
      violations.push(`${rel}: ${lines} lines > cap ${MAX_LINES_PER_FILE}`);
    }
  }
  assert.deepEqual(violations, [], `CSS line budget exceeded:\n${violations.join("\n")}`);
});

test("every CSS file under web/src is imported by at least one TS/TSX module", () => {
  const cssFiles = walkFiles(SRC_DIR, [".css"]);
  const codeFiles = walkFiles(SRC_DIR, [".ts", ".tsx"]);

  const imported = new Set<string>();
  for (const codeFile of codeFiles) {
    const content = readCached(codeFile);
    const dir = path.dirname(codeFile);
    for (const m of content.matchAll(/import\s+(?:\w+\s+from\s+)?["']([^"']+\.css)(?:\?inline)?["']/g)) {
      const spec = m[1];
      if (spec.startsWith(".")) {
        const resolved = relSrc(path.resolve(dir, spec));
        imported.add(resolved);
      }
    }
  }

  const orphans = cssFiles.map(relSrc).filter((rel) => !imported.has(rel));
  assert.deepEqual(orphans, [], `Orphan CSS files not imported anywhere:\n${orphans.join("\n")}`);
});

// "module < sheet" pairs the import graph cannot judge, grouped by why they are fine.
const LAZY_CSS_EXEMPT = new Set([
  // The chunk imports a helper from the module; the styled part renders where the sheet is loaded.
  "components/EvolutionApprovalParts.tsx < components/InlineApprovalCard.css",
  "components/general/FactoryResetModal.tsx < components/GeneralSettingsTab.css",
  "ui/WorkingIndicator.tsx < components/CLIToolsSettingsTab.css",
  "ui/WorktreePopoverViews.tsx < ui/WorktreePopover.css",
  // The markup is handed to a lazy shell (menu, lightbox) that loads the sheet.
  "components/markdown/CodeBlock.tsx < components/markdown/MediaLightbox.css",
  "components/markdown/TableBlock.tsx < components/markdown/MediaLightbox.css",
  "components/scene/SceneWorkbenchHeader.tsx < ui/FileContextMenu.css",
  "components/scene/SceneWorkbenchHeader.tsx < ui/GlobalContextMenu.css",
  "ui/SaveWork.tsx < ui/GlobalContextMenu.css",
  // The class is a per-caller variant, or ImageLightbox.css restyles it completely.
  "components/RichSystemNotice.tsx < components/mobile/MobileMessageItem.css",
  "components/VideoPreviewPlayer.tsx < components/works/WorkDetail.css",
  "components/markdown/FilePreviewModal.tsx < components/markdown/MediaLightbox.css",
  "ui/ViewerFindBar.tsx < components/CenterTabViewer.css",
  "ui/WorktreePRHint.tsx < components/StorageSettingsTab.css",
  "ui/WorktreePRHint.tsx < ui/WorktreePopover.css",
  // Known gaps, still to fix: unstyled until the sheet's own view has been opened once.
  "components/EvolutionDetailModal.tsx < components/InboxDrawer.css",
  "components/VideoPreviewPlayer.tsx < components/CenterTabViewer.css",
  "components/markdown/ImageLightboxParts.tsx < components/mobile/MobileMessageItem.css",
  "components/scene/SceneWorkbenchHeader.tsx < components/BrowserTabView.css",
  "components/works/workFormat.tsx < components/ApprovalWorks.css",
  "ui/RelayImage.tsx < components/mobile/MobileMessageItem.css",
]);

test("a lazy chunk brings the CSS for every class its modules use", () => {
  // Styles borrowed from another lazy chunk only show up after the user happens to open that chunk.
  const code = new Map<string, { imports: string[]; lazy: string[]; tokens: Set<string> }>();
  const files = new Set(walkFiles(SRC_DIR, [".css", ".ts", ".tsx"]));
  for (const file of files) {
    if (file.endsWith(".css")) continue;
    const text = readCached(file);
    const targets = (re: RegExp) =>
      [...text.matchAll(re)].flatMap(([, spec]) => {
        const base = path.resolve(path.dirname(file), spec);
        return [base, `${base}.ts`, `${base}.tsx`, path.join(base, "index.ts")].find((f) => files.has(f)) ?? [];
      });
    code.set(file, {
      imports: targets(/^(?:import|export)\s+(?!type\b|\{(?:\s*type\s[^,}]+,?)+\s*\}\s*from)(?:[^"';]*?\bfrom\s*)?["'](\.[^"']+)["']/gm),
      lazy: targets(/\bimport\(\s*["'](\.[^"']+)["']\s*\)/g),
      tokens: new Set([...text.matchAll(/["'`}\s]([a-z][\w]*(?:-[\w]+)+)(?=["'`$\s])/g)].map((m) => m[1])),
    });
  }
  const closure = (entry: string) => {
    const seen = new Set([entry]);
    for (const file of seen) code.get(file)?.imports.forEach((f) => seen.add(f));
    return seen;
  };

  // What is certainly loaded with a chunk: its own imports plus whatever every parent chunk already has.
  const main = path.join(SRC_DIR, "main.tsx");
  const chunks = new Map([[main, { own: closure(main), parents: new Set<string>(), loaded: files }]]);
  for (const [entry, { own }] of chunks) {
    for (const target of [...own].flatMap((f) => code.get(f)?.lazy ?? [])) {
      if (!chunks.has(target)) chunks.set(target, { own: closure(target), parents: new Set(), loaded: files });
      chunks.get(target)!.parents.add(entry);
    }
  }
  for (let changed = true; changed; ) {
    changed = false;
    for (const chunk of chunks.values()) {
      const parents = [...chunk.parents].map((p) => chunks.get(p)!.loaded);
      const loaded = new Set([...files].filter((f) => chunk.own.has(f) || (parents.length > 0 && parents.every((p) => p.has(f)))));
      if (loaded.size !== chunk.loaded.size) {
        chunk.loaded = loaded;
        changed = true;
      }
    }
  }

  // A class is defined where it stands alone as a selector; contextual tweaks elsewhere do not count.
  const definedIn = new Map<string, string[]>();
  for (const file of walkFiles(SRC_DIR, [".css"])) {
    const selectors = stripCssComments(readCached(file))
      .replace(/\{[^{}]*\}/g, "{}")
      .replace(/@[^{};]*\{(?:[^{}]*\{\})*[^{}]*\}/g, "");
    for (const m of selectors.matchAll(/(?<=^|[,};])\s*\.([\w-]+)\s*(?=[,{])/g)) {
      definedIn.set(m[1], [...(definedIn.get(m[1]) ?? []), file]);
    }
  }

  const missing = new Set<string>();
  const exempted = new Set<string>();
  for (const { own, loaded } of chunks.values()) {
    for (const file of own) {
      for (const cls of code.get(file)?.tokens ?? []) {
        const sheets = definedIn.get(cls);
        if (!sheets || sheets.some((f) => loaded.has(f))) continue;
        const exempt = sheets.map((f) => `${relSrc(file)} < ${relSrc(f)}`).filter((pair) => LAZY_CSS_EXEMPT.has(pair));
        exempt.forEach((pair) => exempted.add(pair));
        if (exempt.length === 0) missing.add(`${relSrc(file)}: .${cls} is only defined in ${sheets.map(relSrc).join(", ")}`);
      }
    }
  }
  assert.deepEqual([...missing].sort(), [], `Move shared rules into a small CSS file both modules import:\n${[...missing].sort().join("\n")}`);
  const stale = [...LAZY_CSS_EXEMPT].filter((pair) => !exempted.has(pair));
  assert.deepEqual(stale, [], `Remove exemptions that no longer apply:\n${stale.join("\n")}`);
});

test("main.tsx loads base CSS layers (tokens -> primitives -> layout) before App", () => {
  const mainContent = fs.readFileSync(path.join(SRC_DIR, "main.tsx"), "utf8");
  const idxTokens = mainContent.indexOf('"./styles/tokens.css"');
  const idxPrimitives = mainContent.indexOf('"./styles/primitives.css"');
  const idxLayout = mainContent.indexOf('"./styles/layout.css"');
  const idxApp = mainContent.indexOf('"./App"');

  assert.ok(idxTokens >= 0, "main.tsx must import ./styles/tokens.css");
  assert.ok(idxPrimitives >= 0, "main.tsx must import ./styles/primitives.css");
  assert.ok(idxLayout >= 0, "main.tsx must import ./styles/layout.css");
  assert.ok(idxApp >= 0, "main.tsx must import ./App");

  assert.ok(
    idxTokens < idxPrimitives && idxPrimitives < idxLayout && idxLayout < idxApp,
    "main.tsx must import tokens.css -> primitives.css -> layout.css before App so component CSS overrides base styles cleanly",
  );
});

test("colocated component CSS and base layers do not accumulate dead classes", () => {
  const codeFiles = walkFiles(SRC_DIR, [".ts", ".tsx"]);
  const allCode = codeFiles.map((f) => fs.readFileSync(f, "utf8")).join("\n");

  const checkedCss = walkFiles(SRC_DIR, [".css"]).filter((file) => {
    const rel = relSrc(file);
    return (
      rel.startsWith("components/") ||
      rel.startsWith("ui/") ||
      rel === "styles/primitives.css" ||
      rel === "styles/layout.css" ||
      rel === "styles/markdown.css" ||
      rel === "styles/works.css" ||
      rel === "styles/process-steps.css"
    );
  });

  // Dynamic state modifiers composed via template literals (e.g. `is-${status}`, `is-${mm.cls}`, `is-${provider}`)
  // and third-party markdown/katex classes generated by remark-gfm / rehype-katex.
  const DYNAMIC_MODIFIERS = new Set([
    "is-a",
    "is-d",
    "is-m",
    "is-r",
    "is-u",
    "is-wake",
    "is-record",
    "is-notify",
    "is-agy",
    "is-claude",
    "is-codex",
    "is-deepseek",
    "is-devin",
    "is-gemini",
    "is-google-ai-ultra",
    "is-grok",
    "is-kimi",
    "is-zai",
    // Runtime hover class added by Wails v3 native file-drop handler on [data-file-drop-target].
    "file-drop-target-active",
    // Dynamic `work-kind-${kind}` classes in works.css.
    "work-kind-html",
    "work-kind-image",
    "work-kind-doc",
    "work-kind-media",
    // Dynamic GitHub callout kinds (`is-${kind}`) & remark-gfm/rehype-katex classes in markdown.css.
    "is-note",
    "is-tip",
    "is-important",
    "is-caution",
    "contains-task-list",
    "task-list-item",
    "footnotes",
    "sr-only",
    "katex-display",
  ]);

  // Single-pass token extraction is equivalent to `(?<![a-zA-Z0-9_-])${cls}(?![a-zA-Z0-9_-])`
  // in O(N + M) instead of scanning multi-MB source once per CSS class.
  const codeTokens = new Set<string>(allCode.match(/[a-zA-Z0-9_-]+/g) ?? []);
  const dead: string[] = [];
  for (const file of checkedCss) {
    const rel = relSrc(file);
    const classes = extractCssClasses(readCached(file));
    for (const cls of classes) {
      if (DYNAMIC_MODIFIERS.has(cls)) continue;
      if (!codeTokens.has(cls)) {
        dead.push(`${rel}: .${cls}`);
      }
    }
  }
  assert.deepEqual(dead, [], `Unused CSS classes found:\n${dead.join("\n")}`);
});

test("every var(--token) without a fallback resolves to a defined custom property", () => {
  // An unknown token silently drops the whole declaration (missing border, shadow or code font).
  // References with a fallback stay allowed: theme packages inject some tokens at runtime.
  const files = walkFiles(SRC_DIR, [".css", ".ts", ".tsx"]);
  const read = (file: string) => (file.endsWith(".css") ? stripCssComments(readCached(file)) : readCached(file));
  // The HTML preview iframe defines its own tokens, which the workbench cannot see (and vice versa).
  const isSandbox = (file: string) => path.basename(file) === "htmlVisualSandbox.ts";
  const scopes = [files.filter(isSandbox), files.filter((file) => !isSandbox(file))];
  assert.equal(scopes[0].length, 1, "htmlVisualSandbox.ts moved; update the token scope above");
  const unknown: string[] = [];
  for (const scope of scopes) {
    const defined = new Set<string>();
    for (const file of scope) {
      for (const m of read(file).matchAll(/(?<![\w-])(--[\w-]+)["'`]?\]?\s*:|setProperty\(\s*["'`](--[\w-]+)/g)) {
        defined.add(m[1] ?? m[2]);
      }
    }
    for (const file of scope) {
      for (const m of read(file).matchAll(/var\(\s*(--[\w-]+)\s*\)/g)) {
        if (!defined.has(m[1])) unknown.push(`${relSrc(file)}: ${m[1]}`);
      }
    }
  }
  assert.deepEqual(unknown, [], `Undefined CSS tokens (see styles/tokens.css):\n${unknown.join("\n")}`);
});

// Scale from docs/UI.md. Alignment offsets go through calc(), relative sizes (em, %) stay out of scope.
const SCALE: Array<[props: RegExp, value: RegExp]> = [
  [/^font-weight$/, /^(400|500|600|inherit)$/],
  [/^line-height$/, /^(0|1\.25|1\.5|1\.68|inherit)$/],
  // em sizes live inside message text, which follows the reader's own font-size setting.
  [/^font-size$/, /^(inherit|0|var\(--(text|font-size)-.+|max\(1[126]px, var\(--font-size-\w+\)( - [12]px)?\)|min\(var\(--text-.+|(0\.8|0\.867|1|1\.167|1\.333)em)$/],
  [/^border(-\w+){0,2}-radius$/, /^(0|4px|50%|999px|inherit|var\(--r-(sm|md|lg)\)|calc\(.+)$/],
  [/^(row-gap|column-gap|gap|(padding|margin)(-[\w-]+)?)$/, /^(-?(2|4|6|8|12|16|24|32)px|0|(?!.*(px|rem)$).+|\w*\(.+)$/],
];

const offScale = (prop: string, raw: string): boolean => {
  const value = raw.replace("!important", "").trim();
  if (prop === "font") {
    const m = value.match(/^(?:(\d+)\s+)?([^\s/]+)(?:\s*\/\s*([\d.]+))?\s/);
    return m ? offScale("font-size", m[2]) || offScale("font-weight", m[1] ?? "400") || offScale("line-height", m[3] ?? "1.5") : value !== "inherit";
  }
  const rule = SCALE.find(([props]) => props.test(prop));
  // Shorthands are checked side by side; a function call counts as one side.
  const sides = prop === "font-size" ? [value] : value.match(/(?:[^\s()]|\((?:[^()]|\((?:[^()]|\([^()]*\))*\))*\))+/g);
  return !!rule && !!sides?.some((side) => !rule[1].test(side));
};

/** Text of every `style={…}` attribute, braces balanced. */
const inlineStyles = (tsx: string): string[] =>
  [...tsx.matchAll(/\bstyle=\{/g)].map(({ index }) => {
    let depth = 0;
    let end = index + "style=".length;
    do depth += tsx[end] === "{" ? 1 : tsx[end] === "}" ? -1 : 0;
    while (++end < tsx.length && depth > 0);
    return tsx.slice(index, end);
  });

test("type, radius and spacing values stay on the docs/UI.md scale", () => {
  const violations: string[] = [];
  for (const file of walkFiles(SRC_DIR, [".css"])) {
    const css = stripCssComments(readCached(file));
    for (const d of css.matchAll(/(?<![\w-])([a-z][a-z-]*)\s*:\s*([^;{}]+)(?=[;}])/g)) {
      if (!offScale(d[1], d[2])) continue;
      const sel = css.slice(0, css.lastIndexOf("{", d.index)).split(/[{};]/).pop()!.replace(/\s+/g, " ").trim();
      // iOS zooms the page when a focused field is under 16px.
      if (d[1] === "font-size" && d[2].trim() === "1.14286rem" && /input|textarea/.test(sel)) continue;
      violations.push(`${relSrc(file)}: ${sel} { ${d[0].trim()} }`);
    }
  }
  for (const file of walkFiles(SRC_DIR, [".tsx"])) {
    for (const m of inlineStyles(readCached(file)).join("\n").matchAll(/\b(fontSize|fontWeight|lineHeight|borderRadius|gap|rowGap|columnGap|(?:padding|margin)[A-Z]?[a-z]*)\s*:\s*((?:"[^"]*"|'[^']*'|[^,}])+)/g)) {
      const prop = m[1].replace(/[A-Z]/g, (c) => `-${c.toLowerCase()}`);
      // Either branch of a ternary counts; computed sizes do not.
      for (const branch of m[2].split(/[?:]/)) {
        const [, text, num] = branch.trim().match(/^(?:["'](.+)["']|(-?[\d.]+))$/) ?? [];
        if (!text && !num) continue;
        const unitless = prop === "font-weight" || prop === "line-height" || num === "0";
        if (offScale(prop, text ?? `${num}${unitless ? "" : "px"}`)) violations.push(`${relSrc(file)}: ${m[0].trim()}`);
      }
    }
  }
  assert.deepEqual(violations, [], `Off-scale values (see docs/UI.md):\n${violations.join("\n")}`);
});

test("every overflow-y scroll container explicitly declares overflow-x", () => {
  const cssFiles = walkFiles(SRC_DIR, [".css"]);
  const violations: string[] = [];
  for (const file of cssFiles) {
    const rel = relSrc(file);
    const clean = stripCssComments(readCached(file));
    for (const m of clean.matchAll(/([^{}]+)\{([^{}]+)\}/g)) {
      const sel = m[1].replace(/\s+/g, " ").trim();
      const body = m[2];
      if (/\boverflow-y\s*:\s*(auto|scroll)\b/.test(body) && !/\boverflow-x\s*:/.test(body)) {
        violations.push(`${rel}: ${sel}`);
      }
    }
  }
  assert.deepEqual(
    violations,
    [],
    `Rules with overflow-y: auto/scroll must explicitly declare overflow-x:\n${violations.join("\n")}`,
  );
});

test("CSS guard: disallow scrollbar-gutter: stable on overflow-y: auto panes and primitives.css", () => {
  // WebKit/WKWebView reserves the legacy 17px gutter when non-overflowing and snaps
  // to custom ::-webkit-scrollbar width on overflow when overflow-y: auto uses scrollbar-gutter: stable.
  const primitivesCss = stripCssComments(
    fs.readFileSync(path.join(SRC_DIR, "styles/primitives.css"), "utf8"),
  );
  assert.doesNotMatch(
    primitivesCss,
    /\bscrollbar-gutter\s*:\s*stable\b/,
    "primitives.css must not use scrollbar-gutter: stable with custom ::-webkit-scrollbar",
  );
  const violations: string[] = [];
  for (const file of walkFiles(SRC_DIR, [".css"])) {
    const rel = relSrc(file);
    const clean = stripCssComments(readCached(file));
    for (const m of clean.matchAll(/([^{}@]+)\{([^{}]+)\}/g)) {
      const body = m[2];
      if (/\boverflow-y\s*:\s*auto\b/.test(body) && /\bscrollbar-gutter\s*:\s*stable\b/.test(body)) {
        violations.push(`${rel}: ${m[1].replace(/\s+/g, " ").trim()}`);
      }
    }
  }
  assert.deepEqual(
    violations,
    [],
    `Avoid overflow-y: auto + scrollbar-gutter: stable (triggers 17px->6px jump in macOS WKWebView):\n${violations.join("\n")}`,
  );
});

const LEFT_ACCENT_STRIPE_CSS_RE =
  /(?:border-left|border-inline-start)(?:-width)?\s*:[^;{}]*(?<![\d.])(?:[2-9]\d*|\d{2,})(?:\.\d+)?px\b|box-shadow\s*:[^;{}]*inset\s+(?<![\d.])(?:[2-9]\d*|\d{2,})(?:\.\d+)?px\s+0\b/i;

const LEFT_ACCENT_STRIPE_INLINE_RE =
  /\b(?:borderLeft|borderInlineStart)(?:Width)?\s*:\s*["']?[^"',}]*(?<![\d.])(?:[2-9]\d*|\d{2,})(?:\.\d+)?px\b/i;

// Only semantic Markdown blockquote is allowed to carry a left vertical bar.
const ALLOWED_LEFT_STRIPE_RULES = new Set([
  "styles/markdown.css::.md-root blockquote",
]);

test("style guard: disallow left vertical accent stripes across web/src (blockquote only)", () => {
  // Self-check regex against synthetic positive and negative edge cases.
  for (const bad of [
    "border-left: 3px solid var(--blue);",
    "border-left: solid 2.5px var(--hairline-strong);",
    "border-inline-start: 2px solid var(--amber);",
    "border-left-width: 4px;",
    "box-shadow: inset 2px 0 0 var(--blue);",
    "box-shadow: 0 1px 2px rgba(0,0,0,0.05), inset 3px 0 0 #d94343;",
  ]) {
    assert.match(bad, LEFT_ACCENT_STRIPE_CSS_RE, `guard regex must catch: ${bad}`);
  }
  for (const ok of [
    "border-left: 1px solid var(--hairline);",
    "border-left: 1.5px solid var(--hairline);",
    "box-shadow: inset 0 2px 0 var(--blue);",
    "box-shadow: inset 0 0 0 1px var(--hairline);",
  ]) {
    assert.doesNotMatch(ok, LEFT_ACCENT_STRIPE_CSS_RE, `guard regex must allow: ${ok}`);
  }

  const violations: string[] = [];

  for (const file of walkFiles(SRC_DIR, [".css"])) {
    const rel = relSrc(file);
    const clean = stripCssComments(readCached(file));
    for (const m of clean.matchAll(/([^{}@]+)\{([^{}]+)\}/g)) {
      const sel = m[1].replace(/\s+/g, " ").trim();
      const body = m[2];
      if (!LEFT_ACCENT_STRIPE_CSS_RE.test(body)) continue;
      if (ALLOWED_LEFT_STRIPE_RULES.has(`${rel}::${sel}`)) continue;
      const matched = body
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => LEFT_ACCENT_STRIPE_CSS_RE.test(line));
      violations.push(`${rel} (${sel}): ${matched.join(" | ")}`);
    }
  }

  for (const file of walkFiles(SRC_DIR, [".ts", ".tsx"])) {
    const rel = relSrc(file);
    const lines = readCached(file).split("\n");
    for (let i = 0; i < lines.length; i += 1) {
      if (LEFT_ACCENT_STRIPE_INLINE_RE.test(lines[i])) {
        violations.push(`${rel}:${i + 1}: ${lines[i].trim()}`);
      }
    }
  }

  assert.deepEqual(
    violations,
    [],
    "Disallowed left accent stripe detected (only standard Markdown blockquote is exempt; use soft neutral surface washes instead):\n" +
      violations.join("\n"),
  );
});

test("CSS guard: disallow flex containers with text-overflow: ellipsis (CSS spec ignores ellipsis on flex)", () => {
  const violations: string[] = [];
  for (const file of walkFiles(SRC_DIR, [".css"])) {
    const rel = relSrc(file);
    const clean = stripCssComments(readCached(file));
    for (const m of clean.matchAll(/([^{}@]+)\{([^{}]+)\}/g)) {
      const sel = m[1].replace(/\s+/g, " ").trim();
      const body = m[2];
      if (/\btext-overflow\s*:\s*ellipsis\b/.test(body) && /\bdisplay\s*:\s*(inline-)?flex\b/.test(body)) {
        violations.push(`${rel}: ${sel}`);
      }
    }
  }
  assert.deepEqual(
    violations,
    [],
    "text-overflow: ellipsis does not work on display: flex/inline-flex containers; move ellipsis to an inner block/inline-block span or switch to inline-block:\n" +
      violations.join("\n"),
  );
});

const USER_SELECT_AUTO_CSS_RE = /\b(?:-webkit-)?user-select\s*:\s*auto\b/i;
const USER_SELECT_ENABLE_CSS_RE = /(?:^|[;\s])user-select\s*:\s*(text|all)\b/i;
const CURSOR_TEXT_CSS_RE = /\bcursor\s*:\s*text\b/i;
const INLINE_USER_SELECT_AUTO_RE = /\b(?:WebkitUserSelect|userSelect)\s*:\s*["']auto["']/;
const INLINE_CURSOR_TEXT_RE = /\bcursor\s*:\s*["']text["']/;

// UI chrome selector tokens that must never opt into `user-select: text/all`
// (prevents accidental I-beam cursor / blue drag-selection on topbars, badges, rows, buttons, etc.).
const UI_CHROME_SELECTOR_RE =
  /(?:\.|[-_])(?:topbar|titlebar|header|sidebar|nav|rail|status|badge|crumb|toolbar|popover|menu|tab|tabs|subtab|btn|button|dot|count|row)(?=$|[-_.\s:>+~[,])/i;

// Explicit narrow allowlist for atomic or click-to-edit controls.
const ALLOWED_USER_SELECT_CHROME_RULES = new Set<string>([
  "components/Composer.css::.composer-pill",
]);

const ALLOWED_CURSOR_TEXT_RULES = new Set<string>([
  "styles/layout.css::.title-btn",
  "components/Composer.css::.rich-composer-editor",
  "ui/LeadRoster.css::.endless-goal-read",
]);

test("CSS guard: desktop default-deny text selection contract on root", () => {
  const tokensCss = stripCssComments(
    fs.readFileSync(path.join(SRC_DIR, "styles/tokens.css"), "utf8"),
  );

  const rootMatch = tokensCss.match(/html,\s*body,\s*#root\s*\{([\s\S]*?)\}/);
  assert.ok(rootMatch, "tokens.css must define html, body, #root");
  assert.match(rootMatch[1], /\boverflow\s*:\s*hidden\b/);
  assert.match(rootMatch[1], /\buser-select\s*:\s*none\b/);
  assert.match(rootMatch[1], /-webkit-user-select\s*:\s*none\b/);
  assert.match(rootMatch[1], /\bcursor\s*:\s*default\b/);

  const buttonMatch = tokensCss.match(/(?:^|\n)button\s*\{([\s\S]*?)\}/);
  assert.ok(buttonMatch, "tokens.css must define button base rule");
  assert.match(buttonMatch[1], /\bcursor\s*:\s*pointer\b/);
  assert.match(buttonMatch[1], /\buser-select\s*:\s*none\b/);
  assert.match(buttonMatch[1], /-webkit-user-select\s*:\s*none\b/);

  const editableMatch = tokensCss.match(
    /input,\s*textarea,\s*\[contenteditable\]:not\(\[contenteditable="false"\]\),\s*pre\s*\{([\s\S]*?)\}/,
  );
  assert.ok(
    editableMatch,
    "tokens.css must globally enable text selection on input, textarea, editable, and pre elements",
  );
  assert.match(editableMatch[1], /\buser-select\s*:\s*text\b/);
  assert.match(editableMatch[1], /-webkit-user-select\s*:\s*text\b/);
  assert.match(editableMatch[1], /\bcursor\s*:\s*auto\b/);
});

test("CSS guard: prevent unintended text-select and I-beam cursor leakage on UI chrome", () => {
  // Self-check regexes against synthetic violation & valid cases.
  assert.match("user-select: auto;", USER_SELECT_AUTO_CSS_RE);
  assert.match("-webkit-user-select: auto;", USER_SELECT_AUTO_CSS_RE);
  assert.doesNotMatch("user-select: none;", USER_SELECT_AUTO_CSS_RE);
  assert.match("cursor: text;", CURSOR_TEXT_CSS_RE);
  assert.doesNotMatch("cursor: auto;", CURSOR_TEXT_CSS_RE);
  assert.match(".comp-topbar-status", UI_CHROME_SELECTOR_RE);
  assert.match(".plg-row.is-static", UI_CHROME_SELECTOR_RE);
  assert.match(".tab-bar", UI_CHROME_SELECTOR_RE);
  assert.match(".foo-btn", UI_CHROME_SELECTOR_RE);
  assert.doesNotMatch(".md-root", UI_CHROME_SELECTOR_RE);
  assert.doesNotMatch(".data-field-val", UI_CHROME_SELECTOR_RE);
  assert.doesNotMatch(".data-metrics-table td", UI_CHROME_SELECTOR_RE);
  assert.match('style={{ userSelect: "auto" }}', INLINE_USER_SELECT_AUTO_RE);
  assert.match('style={{ cursor: "text" }}', INLINE_CURSOR_TEXT_RE);

  const violations: string[] = [];

  for (const file of walkFiles(SRC_DIR, [".css"])) {
    const rel = relSrc(file);
    const clean = stripCssComments(readCached(file));
    for (const m of clean.matchAll(/([^{}@]+)\{([^{}]+)\}/g)) {
      const sel = m[1].replace(/\s+/g, " ").trim();
      const body = m[2];
      const key = `${rel}::${sel}`;

      if (USER_SELECT_AUTO_CSS_RE.test(body)) {
        violations.push(`${key}: disallowed user-select: auto (root is default-deny; opt in with user-select: text)`);
      }

      const enableMatch = USER_SELECT_ENABLE_CSS_RE.exec(body);
      if (enableMatch) {
        const mode = enableMatch[1].toLowerCase();
        const webkitRe = new RegExp(`-webkit-user-select\\s*:\\s*${mode}\\b`, "i");
        if (!webkitRe.test(body)) {
          violations.push(`${key}: user-select: ${mode} must pair with -webkit-user-select: ${mode} for WKWebView`);
        }
        const allowedCursor =
          mode === "all"
            ? /\bcursor\s*:\s*(auto|text|default)\b/i
            : /\bcursor\s*:\s*(auto|text)\b/i;
        if (!allowedCursor.test(body)) {
          violations.push(`${key}: user-select: ${mode} must declare cursor: auto (root sets cursor: default)`);
        }
        if (UI_CHROME_SELECTOR_RE.test(sel) && !ALLOWED_USER_SELECT_CHROME_RULES.has(key)) {
          violations.push(
            `${key}: UI chrome selector must not enable user-select: ${mode}; move selection to the inner content element`,
          );
        }
      }

      if (CURSOR_TEXT_CSS_RE.test(body) && !ALLOWED_CURSOR_TEXT_RULES.has(key)) {
        violations.push(
          `${key}: disallowed cursor: text (use user-select: text + cursor: auto on readable content, or add click-to-edit controls to allowlist)`,
        );
      }
    }
  }

  for (const file of walkFiles(SRC_DIR, [".ts", ".tsx"])) {
    const rel = relSrc(file);
    const lines = readCached(file).split("\n");
    for (let i = 0; i < lines.length; i += 1) {
      if (INLINE_USER_SELECT_AUTO_RE.test(lines[i])) {
        violations.push(`${rel}:${i + 1}: disallowed inline userSelect: "auto"`);
      }
      if (INLINE_CURSOR_TEXT_RE.test(lines[i])) {
        violations.push(`${rel}:${i + 1}: disallowed inline cursor: "text"`);
      }
    }
  }

  assert.deepEqual(
    violations,
    [],
    "UI text-selection / cursor guard violations detected:\n" + violations.join("\n"),
  );
});

test("CSS guard: disallow duplicate button or segmented control selector families outside primitives.css", () => {
  const FORBIDDEN_BTN_RE =
    /\.(?:btn\.xs|btn\.danger-ghost|lib-btn|friends-btn|sched-btn|cli-btn-soft|agent-profile-empty-btn|[a-z0-9-]+-btn-(?:primary|ghost))(?=$|[^a-zA-Z0-9_-])/;
  const FORBIDDEN_SEG_RE =
    /\.(?:theme-seg(?:-btn)?|plg-seg(?:-btn)?|devices-seg(?:-btn)?|data-mode-seg|inbox-seg(?:-btn)?|works-seg|sched-seg|ws-seg(?:-btn)?|m-seg(?:-btn)?|center-viewer-seg(?:-btn)?|acct-seg(?:-btn)?|comp-seg(?:-btn)?|lib-tabs?|works-pill|[a-z0-9-]+-seg-btn)(?=$|[^a-zA-Z0-9_-])/;
  const styleViolations: string[] = [];
  for (const file of walkFiles(SRC_DIR, [".css"])) {
    const rel = relSrc(file);
    if (rel === "styles/primitives.css") continue;
    const withoutDecls = stripCssComments(readCached(file)).replace(/\{[^{}]*\}/g, "{}");
    const btnHit = withoutDecls.match(FORBIDDEN_BTN_RE);
    if (btnHit) styleViolations.push(`${rel}: duplicate button selector ${btnHit[0]} (use .btn / .btn-sm from primitives.css)`);
    const segHit = withoutDecls.match(FORBIDDEN_SEG_RE);
    if (segHit) styleViolations.push(`${rel}: duplicate segmented selector ${segHit[0]} (use .seg / .seg-btn from primitives.css)`);
  }
  assert.deepEqual(styleViolations, [], styleViolations.join("\n"));
});

test("text sizes follow interface or content preferences", () => {
  for (const file of walkFiles(SRC_DIR, [".css"])) {
    assert.doesNotMatch(stripCssComments(readCached(file)), /\bfont-size\s*:\s*[\d.]+px\b/i, relSrc(file));
  }
});

test("CSS guard: custom-pop primitives and menu rows prevent long-text wrap overflow", () => {
  // Menu/popover rows across all stylesheets must not combine rigid small height with unrestricted wrapping.
  const MENU_ROW_RE = /\.[a-z0-9-]*(?:pop|menu|ctx|opt|sort)-(?:item|opt|row|action)\b/i;
  const menuViolations: string[] = [];
  for (const file of walkFiles(SRC_DIR, [".css"])) {
    const rel = relSrc(file);
    const css = stripCssComments(readCached(file));
    const blockRe = /([^{}@]+)\{([^{}]+)\}/g;
    let m: RegExpExecArray | null;
    while ((m = blockRe.exec(css))) {
      const sel = m[1].trim().replace(/\s+/g, " ");
      const body = m[2];
      if (!MENU_ROW_RE.test(sel)) continue;
      const hm = body.match(/(?<![a-z-])height\s*:\s*(\d+(?:\.\d+)?)px/);
      if (!hm) continue;
      const h = parseFloat(hm[1]);
      if (h >= 22 && h <= 42 && !/white-space\s*:\s*nowrap/.test(body)) {
        menuViolations.push(`${rel}: ${sel} sets rigid height:${h}px without white-space: nowrap (use min-height or nowrap)`);
      }
    }
  }
  assert.deepEqual(menuViolations, [], menuViolations.join("\n"));
});

test("TSX/CSS guard: disallow bare flex:1 text spans and narrow fixed-width custom-pop menus", () => {
  const bareFlexViolations: string[] = [];
  const fixedPopViolations: string[] = [];

  for (const file of walkFiles(SRC_DIR, [".tsx"])) {
    const rel = relSrc(file);
    const content = readCached(file);
    const lines = content.split("\n");
    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i];
      // Disallow non-self-closing <span style={{ flex: 1 ... }}> text slots without minWidth: 0.
      if (
        /<span\b[^>]*style=\{\{[^}]*\bflex:\s*1\b[^}]*\}\}[^>]*>(?!\s*$|\s*<\/span>)/.test(line) ||
        (/<span\b[^>]*style=\{\{[^}]*\bflex:\s*1\b[^}]*\}\}[^>]*>$/.test(line) && !/\/>\s*$/.test(line))
      ) {
        if (!/minWidth\s*:\s*0/.test(line)) {
          bareFlexViolations.push(`${rel}:${i + 1}: ${line.trim()}`);
        }
      }
    }

    // Disallow narrow hardcoded inline width on className="custom-pop ..." containers.
    const popInlineRe = /className="[^"]*\bcustom-pop\b[^"]*"[\s\S]{0,120}?style=\{\{[^}]*\bwidth:\s*(\d+)\b/g;
    let pm: RegExpExecArray | null;
    while ((pm = popInlineRe.exec(content))) {
      fixedPopViolations.push(`${rel}: custom-pop hardcodes inline width: ${pm[1]} (use min-width + max-width CSS class)`);
    }
  }

  assert.deepEqual(
    bareFlexViolations,
    [],
    `Use .custom-pop-label or a class with min-width:0 + truncation instead of bare <span style={{ flex: 1 }}>:\n${bareFlexViolations.join("\n")}`,
  );
  assert.deepEqual(fixedPopViolations, [], fixedPopViolations.join("\n"));
});

test("CSS guard: safe-area insets flow through --safe-top/--safe-bottom tokens in tokens.css", () => {
  const violations: string[] = [];
  for (const file of walkFiles(SRC_DIR, [".css"])) {
    const rel = relSrc(file);
    if (rel === "styles/tokens.css") continue;
    const css = stripCssComments(readCached(file));
    if (/\benv\(\s*safe-area-inset-(?:top|bottom)\b/.test(css)) {
      violations.push(
        `${rel}: use var(--safe-top) / var(--safe-bottom) from tokens.css instead of bare env(safe-area-inset-*) so Android --clowder-inset-* is honored`,
      );
    }
  }
  assert.deepEqual(violations, [], violations.join("\n"));
});
