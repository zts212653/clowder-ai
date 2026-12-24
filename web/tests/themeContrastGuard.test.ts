import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";

const SRC_DIR = path.resolve(import.meta.dirname, "../src");

interface ThemeSpec {
  name: string;
  selectors: string[];
}

const THEMES: ThemeSpec[] = [
  { name: "light-default", selectors: [":root"] },
  { name: "dark-default", selectors: [":root", ':root[data-theme="dark"]'] },
  { name: "light-catcafe", selectors: [":root", ':root[data-ui-style="catcafe"]'] },
  {
    name: "dark-catcafe",
    selectors: [
      ":root",
      ':root[data-theme="dark"]',
      ':root[data-ui-style="catcafe"]',
      ':root[data-theme="dark"][data-ui-style="catcafe"]',
    ],
  },
];

function stripCssComments(css: string): string {
  return css.replace(/\/\*[\s\S]*?\*\//g, "");
}

function walkCssFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkCssFiles(full));
    } else if (entry.name.endsWith(".css")) {
      out.push(full);
    }
  }
  return out.sort();
}

function parseRootBlocks(css: string): Map<string, Map<string, string>> {
  const clean = stripCssComments(css);
  const blocks = new Map<string, Map<string, string>>();
  const blockRe = /(:root(?:\[[^\]]+\])*)\s*\{([^{}]*)\}/g;
  let match: RegExpExecArray | null;
  while ((match = blockRe.exec(clean))) {
    const selector = match[1].trim();
    const vars = blocks.get(selector) ?? new Map<string, string>();
    for (const decl of match[2].matchAll(/(--[a-z0-9-]+)\s*:\s*([^;]+);/gi)) {
      vars.set(decl[1].trim(), decl[2].trim());
    }
    blocks.set(selector, vars);
  }
  return blocks;
}

function resolveThemeVars(
  blocks: Map<string, Map<string, string>>,
  selectors: string[],
): Map<string, string> {
  const merged = new Map<string, string>();
  for (const sel of selectors) {
    const block = blocks.get(sel);
    assert.ok(block, `tokens.css must define ${sel}`);
    for (const [k, v] of block) {
      merged.set(k, v);
    }
  }
  return merged;
}

function hexToRgb(hex: string): [number, number, number] {
  const normalized = hex.trim().replace(/^#/, "");
  const full =
    normalized.length === 3
      ? normalized
          .split("")
          .map((c) => c + c)
          .join("")
      : normalized;
  assert.match(full, /^[0-9a-f]{6}$/i, `expected hex color, got ${hex}`);
  return [
    parseInt(full.slice(0, 2), 16),
    parseInt(full.slice(2, 4), 16),
    parseInt(full.slice(4, 6), 16),
  ];
}

function relativeLuminance(hex: string): number {
  const [r, g, b] = hexToRgb(hex).map((channel) => {
    const s = channel / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(a: string, b: string): number {
  const l1 = relativeLuminance(a);
  const l2 = relativeLuminance(b);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}

test("all 4 theme solid primary button tokens satisfy WCAG AA text (>= 4.5:1) and surface (>= 3.0:1) contrast", () => {
  const tokensCss = fs.readFileSync(path.join(SRC_DIR, "styles/tokens.css"), "utf8");
  const blocks = parseRootBlocks(tokensCss);

  for (const theme of THEMES) {
    const vars = resolveThemeVars(blocks, theme.selectors);
    const solid = vars.get("--blue-solid");
    const solidHover = vars.get("--blue-solid-hover");
    const onSolid = vars.get("--blue-on-solid");
    const paper = vars.get("--paper");
    const card = vars.get("--card");
    const elevated = vars.get("--elevated");

    assert.ok(solid, `${theme.name}: missing --blue-solid`);
    assert.ok(solidHover, `${theme.name}: missing --blue-solid-hover`);
    assert.ok(onSolid, `${theme.name}: missing --blue-on-solid`);
    assert.ok(paper && card && elevated, `${theme.name}: missing surface tokens`);

    const solidVsText = contrastRatio(solid, onSolid);
    const hoverVsText = contrastRatio(solidHover, onSolid);
    assert.ok(
      solidVsText >= 4.5,
      `${theme.name}: --blue-solid (${solid}) vs --blue-on-solid (${onSolid}) is ${solidVsText.toFixed(2)}:1 (< 4.5:1)`,
    );
    assert.ok(
      hoverVsText >= 4.5,
      `${theme.name}: --blue-solid-hover (${solidHover}) vs --blue-on-solid (${onSolid}) is ${hoverVsText.toFixed(2)}:1 (< 4.5:1)`,
    );

    for (const [surfaceName, surfaceColor] of [
      ["--paper", paper],
      ["--card", card],
      ["--elevated", elevated],
    ] as const) {
      const solidVsSurface = contrastRatio(solid, surfaceColor);
      const hoverVsSurface = contrastRatio(solidHover, surfaceColor);
      assert.ok(
        solidVsSurface >= 3.0,
        `${theme.name}: --blue-solid (${solid}) vs ${surfaceName} (${surfaceColor}) is ${solidVsSurface.toFixed(2)}:1 (< 3.0:1)`,
      );
      assert.ok(
        hoverVsSurface >= 3.0,
        `${theme.name}: --blue-solid-hover (${solidHover}) vs ${surfaceName} (${surfaceColor}) is ${hoverVsSurface.toFixed(2)}:1 (< 3.0:1)`,
      );
    }
  }
});

test("no CSS rule pairs white foreground with var(--blue) / var(--blue-hover) solid background", () => {
  const violations: string[] = [];

  for (const file of walkCssFiles(SRC_DIR)) {
    const rel = path.relative(SRC_DIR, file).split(path.sep).join("/");
    const css = stripCssComments(fs.readFileSync(file, "utf8"));
    const blockRe = /([^{}@]+)\{([^{}]+)\}/g;
    let match: RegExpExecArray | null;
    while ((match = blockRe.exec(css))) {
      const selector = match[1].trim().replace(/\s+/g, " ");
      const body = match[2];
      const usesBlueBg =
        /background(?:-color)?\s*:[^;]*var\(--blue(?:-hover)?\)/i.test(body) &&
        !/var\(--blue-tint\)/i.test(body);
      if (!usesBlueBg) continue;
      const usesWhiteFg =
        /(?:^|;)\s*color\s*:\s*(#fff(?:fff)?|white|var\(--blue-on-solid\))\b/i.test(body) ||
        /stroke=['"]white['"]|fill=['"]white['"]/i.test(body);
      if (usesWhiteFg) {
        violations.push(`${rel} :: ${selector}`);
      }
    }
  }

  assert.deepEqual(
    violations,
    [],
    `Solid white-foreground controls must use var(--blue-solid) / var(--blue-solid-hover) instead of var(--blue):\n${violations.join("\n")}`,
  );
});

test("primary action controls stay bound to --blue-solid / --blue-on-solid tokens", () => {
  const expectedBindings: Array<[string, RegExp]> = [
    [
      "styles/primitives.css",
      /\.btn\.primary\s*\{[^}]*background:\s*var\(--blue-solid\);[^}]*color:\s*var\(--blue-on-solid\);/s,
    ],
    [
      "styles/primitives.css",
      /\.btn\.primary:hover:not\(:disabled\)\s*\{[^}]*background:\s*var\(--blue-solid-hover\);/s,
    ],
    [
      "components/mobile/MobileComposer.css",
      /\.m-send-btn\s*\{[^}]*background:\s*var\(--blue-solid\);[^}]*color:\s*var\(--blue-on-solid\);/s,
    ],
    [
      "components/mobile/MobileRelayApp.css",
      /\.m-jump-bottom\.has-new\s*\{[^}]*background:\s*var\(--blue-solid\);[^}]*color:\s*var\(--blue-on-solid\);/s,
    ],
    [
      "components/Sidebar.css",
      /\.sb-inbox-badge\s*\{[^}]*background:\s*var\(--blue-solid\);[^}]*color:\s*var\(--blue-on-solid\);/s,
    ],
    [
      "components/CompanionPanel.css",
      /\.comp-tiny-btn\.is-primary\s*\{[^}]*background:\s*var\(--blue-solid\);[^}]*color:\s*var\(--blue-on-solid\);/s,
    ],
    [
      "components/CenterTabViewer.css",
      /\.center-viewer-action-pill\.is-primary\s*\{[^}]*background:\s*var\(--blue-solid\);[^}]*color:\s*var\(--blue-on-solid\);/s,
    ],
    [
      "components/markdown/HtmlVisualFrame.css",
      /\.md-confirm-send\s*\{[^}]*background:\s*var\(--blue-solid\);[^}]*color:\s*var\(--blue-on-solid\);/s,
    ],
    [
      "components/BrowserTabView.css",
      /\.browser-actions button:first-child\s*\{[^}]*background:\s*var\(--blue-solid\);[^}]*color:\s*var\(--blue-on-solid\);/s,
    ],
    [
      "components/sidebar/SmartGroups.css",
      /\.sg \.sg-primary\s*\{[^}]*background:\s*var\(--blue-solid\);[^}]*color:\s*var\(--blue-on-solid\);/s,
    ],
    [
      "components/sidebar/TopicGroups.css",
      /\.tg-bar div:last-child button:first-child\s*\{[^}]*background:\s*var\(--blue-solid\);[^}]*color:\s*var\(--blue-on-solid\);/s,
    ],
  ];

  for (const [rel, pattern] of expectedBindings) {
    const css = stripCssComments(fs.readFileSync(path.join(SRC_DIR, rel), "utf8"));
    assert.match(css, pattern, `${rel} must bind primary solid surface to --blue-solid / --blue-on-solid`);
  }
});

test("inline HTML visual sandbox --primary keeps >= 4.5:1 contrast against --primary-foreground", () => {
  const source = fs.readFileSync(
    path.join(SRC_DIR, "components/markdown/htmlVisualParts.tsx"),
    "utf8",
  );
  const matches = [
    ...source.matchAll(
      /--primary:\s*(#[0-9a-f]{3,6});[\s\S]{0,80}?--primary-foreground:\s*(#[0-9a-f]{3,6});/gi,
    ),
  ];
  assert.equal(matches.length, 2, "expected light and dark --primary definitions in htmlVisualParts.tsx");
  for (const [, bg, fg] of matches) {
    const ratio = contrastRatio(bg, fg);
    assert.ok(
      ratio >= 4.5,
      `htmlVisualParts --primary (${bg}) vs --primary-foreground (${fg}) is ${ratio.toFixed(2)}:1 (< 4.5:1)`,
    );
  }
});

test("dark themes --ink-3 satisfies WCAG AA (>= 4.5:1) against paper, card, and elevated surfaces", () => {
  const tokensCss = fs.readFileSync(path.join(SRC_DIR, "styles/tokens.css"), "utf8");
  const blocks = parseRootBlocks(tokensCss);

  for (const theme of THEMES.filter((t) => t.name.startsWith("dark-"))) {
    const vars = resolveThemeVars(blocks, theme.selectors);
    const ink3 = vars.get("--ink-3");
    const paper = vars.get("--paper");
    const card = vars.get("--card");
    const elevated = vars.get("--elevated");

    assert.ok(ink3, `${theme.name}: missing --ink-3`);
    assert.ok(paper && card && elevated, `${theme.name}: missing surface tokens`);

    for (const [surfaceName, surfaceColor] of [
      ["--paper", paper],
      ["--card", card],
      ["--elevated", elevated],
    ] as const) {
      const ratio = contrastRatio(ink3, surfaceColor);
      assert.ok(
        ratio >= 4.5,
        `${theme.name}: --ink-3 (${ink3}) vs ${surfaceName} (${surfaceColor}) is ${ratio.toFixed(2)}:1 (< 4.5:1)`,
      );
    }
  }
});

test("UpdateNotice .update-pill__action binds to an AA-compliant accent token across all 4 themes", () => {
  const tokensCss = fs.readFileSync(path.join(SRC_DIR, "styles/tokens.css"), "utf8");
  const blocks = parseRootBlocks(tokensCss);
  const updateCss = stripCssComments(
    fs.readFileSync(path.join(SRC_DIR, "components/UpdateNotice.css"), "utf8"),
  );

  const actionMatch = updateCss.match(/\.update-pill__action\s*\{([^}]*)\}/);
  assert.ok(actionMatch, "UpdateNotice.css must define .update-pill__action");
  const colorMatch = actionMatch[1].match(/(?:^|;)\s*color\s*:\s*var\((--[a-z0-9-]+)\)\s*;/i);
  assert.ok(colorMatch, ".update-pill__action must bind color to a CSS token");
  const actionToken = colorMatch[1];

  for (const theme of THEMES) {
    const vars = resolveThemeVars(blocks, theme.selectors);
    const fg = vars.get(actionToken);
    const elevated = vars.get("--elevated");
    const paper = vars.get("--paper");
    assert.ok(fg, `${theme.name}: missing ${actionToken}`);
    assert.ok(elevated && paper, `${theme.name}: missing surface tokens`);

    for (const [surfaceName, surfaceColor] of [
      ["--elevated", elevated],
      ["--paper", paper],
    ] as const) {
      const ratio = contrastRatio(fg, surfaceColor);
      assert.ok(
        ratio >= 4.5,
        `${theme.name}: .update-pill__action ${actionToken} (${fg}) vs ${surfaceName} (${surfaceColor}) is ${ratio.toFixed(2)}:1 (< 4.5:1)`,
      );
    }
  }
});
