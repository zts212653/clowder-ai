// Trusted local stylesheets, never plugin script. Only packaged assets are
// resolved, before the currently installed sheet is replaced.
const asset = /url\("((?:assets\/)[a-zA-Z0-9_-][a-zA-Z0-9._-]*\.(?:woff2|png|webp|svg))"\)/g;

export function themeSource(text: string, id: string) {
  const css = text.replace(/\/\*[\s\S]*?\*\//g, "");
  const rest = css.replace(asset, "");
  if (
    !/^[a-z0-9][a-z0-9_-]{0,31}$/.test(id) ||
    !css.includes(':root[data-air-theme="' + id + '"]') ||
    rest.includes("\0") ||
    /\\|@(?!(?:media|container|supports|font-face)\b)|(?:url|src|image|image-set|cross-fade|paint|element|\blocal)\s*\(/i.test(
      rest,
    )
  ) {
    throw new Error("Unsupported theme stylesheet");
  }
  const files = [...new Set(Array.from(css.matchAll(asset), (m) => m[1]))];
  if (files.length > 24) throw new Error("Too many theme assets");
  return { css, files };
}

export async function loadThemeSheet(id: string, signal: AbortSignal) {
  const path = "/api/v1/plugins/" + encodeURIComponent(id) + "/view/";
  let budget = 8 * 1024 * 1024;
  async function file(name: string, limit: number) {
    const res = await fetch(path + name, { signal, cache: "no-store", redirect: "error", mode: "same-origin" });
    if (!res.ok || Number(res.headers.get("content-length")) > Math.min(limit, budget)) {
      throw new Error("Theme resource unavailable");
    }
    const blob = await res.blob();
    budget -= blob.size;
    if (!blob.size || blob.size > limit || budget < 0) throw new Error("Invalid theme resource size");
    return blob;
  }
  const text = await (await file("theme.css", 256 * 1024)).text();
  const { sheet, dispose } = await prepareThemeSheet(text, id, name => file(name, 4 * 1024 * 1024));
  return {
    sheet,
    dispose() {
      document.adoptedStyleSheets = document.adoptedStyleSheets.filter(s => s !== sheet);
      dispose();
    },
  };
}

// Preview and activation enforce the same rules and share one URL per distinct file.
export async function prepareThemeSheet(text: string, id: string, read: (name: string) => Blob | Promise<Blob>) {
  const { css, files } = themeSource(text, id);
  const urls = new Map<string, string>();
  const sheet = new CSSStyleSheet();
  function dispose() {
    for (const url of urls.values()) URL.revokeObjectURL(url);
    urls.clear();
  }
  try {
    for (const name of files) urls.set(name, URL.createObjectURL(await read(name)));
    const resolved = css.replace(asset, (_, name: string) => 'url("' + urls.get(name) + '")');
    sheet.replaceSync(resolved);
    validateThemeRules(sheet, id);
    return { sheet, css: resolved, dispose };
  } catch (e) {
    dispose();
    throw e;
  }
}

// CSSOM has already parsed strings, pseudo-classes and conditional groups.
// Only split selector lists at top-level commas.
function validateThemeRules(sheet: CSSStyleSheet, id: string) {
  const scope = ':root[data-air-theme="' + id + '"]';
  let root = false;
  function visit(rules: CSSRuleList, depth: number) {
    if (depth > 32) throw new Error("Theme nesting limit");
    for (const r of rules) {
      if (r instanceof CSSFontFaceRule) continue;
      if (
        r instanceof CSSMediaRule ||
        r instanceof CSSSupportsRule ||
        (typeof CSSContainerRule !== "undefined" && r instanceof CSSContainerRule)
      ) {
        visit(r.cssRules, depth + 1);
        continue;
      }
      if (!(r instanceof CSSStyleRule) || r.cssRules?.length) throw new Error("Unsupported theme rule");
      const text = r.selectorText;
      if (!depth && text === scope && r.style.length) root = true;
      let start = 0,
        n = 0,
        quote = "";
      for (let i = 0; i <= text.length; i++) {
        const c = text[i];
        if (quote) {
          if (c === quote) quote = "";
          continue;
        }
        if (c === '"' || c === "'") quote = c;
        else if (c === "(" || c === "[") n++;
        else if (c === ")" || c === "]") n--;
        else if ((c === "," && !n) || i === text.length) {
          if (!text.slice(start, i).trimStart().startsWith(scope)) throw new Error("Theme selector outside root");
          start = i + 1;
        }
      }
    }
  }
  visit(sheet.cssRules, 0);
  if (!root) throw new Error("Missing theme root");
}
