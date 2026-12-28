import type { HLJSApi, LanguageFn } from "highlight.js";

type LanguageModule = { default: LanguageFn };
type LanguageLoader = () => Promise<LanguageModule>;

// On-demand loaders for the 46 languages previously bundled via highlight.js/lib/common
// plus the 10 extra languages registered in CodeBlock. Keeping them lazy removes ~111 KB gz
// (~409 KB raw) from the synchronous entry bundle while preserving full syntax coverage.
const LANGUAGE_LOADERS: Record<string, LanguageLoader> = Object.assign(Object.create(null), {
  bash: () => import("highlight.js/lib/languages/bash"),
  c: () => import("highlight.js/lib/languages/c"),
  cmake: () => import("highlight.js/lib/languages/cmake"),
  cpp: () => import("highlight.js/lib/languages/cpp"),
  csharp: () => import("highlight.js/lib/languages/csharp"),
  css: () => import("highlight.js/lib/languages/css"),
  dart: () => import("highlight.js/lib/languages/dart"),
  diff: () => import("highlight.js/lib/languages/diff"),
  dockerfile: () => import("highlight.js/lib/languages/dockerfile"),
  elixir: () => import("highlight.js/lib/languages/elixir"),
  go: () => import("highlight.js/lib/languages/go"),
  graphql: () => import("highlight.js/lib/languages/graphql"),
  http: () => import("highlight.js/lib/languages/http"),
  ini: () => import("highlight.js/lib/languages/ini"),
  java: () => import("highlight.js/lib/languages/java"),
  javascript: () => import("highlight.js/lib/languages/javascript"),
  json: () => import("highlight.js/lib/languages/json"),
  kotlin: () => import("highlight.js/lib/languages/kotlin"),
  latex: () => import("highlight.js/lib/languages/latex"),
  less: () => import("highlight.js/lib/languages/less"),
  lua: () => import("highlight.js/lib/languages/lua"),
  makefile: () => import("highlight.js/lib/languages/makefile"),
  markdown: () => import("highlight.js/lib/languages/markdown"),
  nginx: () => import("highlight.js/lib/languages/nginx"),
  nix: () => import("highlight.js/lib/languages/nix"),
  objectivec: () => import("highlight.js/lib/languages/objectivec"),
  perl: () => import("highlight.js/lib/languages/perl"),
  php: () => import("highlight.js/lib/languages/php"),
  "php-template": () => import("highlight.js/lib/languages/php-template"),
  plaintext: () => import("highlight.js/lib/languages/plaintext"),
  powershell: () => import("highlight.js/lib/languages/powershell"),
  protobuf: () => import("highlight.js/lib/languages/protobuf"),
  python: () => import("highlight.js/lib/languages/python"),
  "python-repl": () => import("highlight.js/lib/languages/python-repl"),
  r: () => import("highlight.js/lib/languages/r"),
  ruby: () => import("highlight.js/lib/languages/ruby"),
  rust: () => import("highlight.js/lib/languages/rust"),
  scss: () => import("highlight.js/lib/languages/scss"),
  shell: () => import("highlight.js/lib/languages/shell"),
  sql: () => import("highlight.js/lib/languages/sql"),
  swift: () => import("highlight.js/lib/languages/swift"),
  typescript: () => import("highlight.js/lib/languages/typescript"),
  vbnet: () => import("highlight.js/lib/languages/vbnet"),
  wasm: () => import("highlight.js/lib/languages/wasm"),
  xml: () => import("highlight.js/lib/languages/xml"),
  yaml: () => import("highlight.js/lib/languages/yaml"),
});

const LANGUAGE_ALIASES: Record<string, string> = Object.assign(Object.create(null), {
  html: "xml",
  xhtml: "xml",
  rss: "xml",
  atom: "xml",
  xjb: "xml",
  xsd: "xml",
  xsl: "xml",
  plist: "xml",
  wsf: "xml",
  svg: "xml",
  sh: "bash",
  zsh: "bash",
  h: "c",
  cc: "cpp",
  "c++": "cpp",
  "h++": "cpp",
  hpp: "cpp",
  hh: "cpp",
  hxx: "cpp",
  cxx: "cpp",
  cs: "csharp",
  "c#": "csharp",
  md: "markdown",
  mkdown: "markdown",
  mkd: "markdown",
  patch: "diff",
  rb: "ruby",
  gemspec: "ruby",
  podspec: "ruby",
  thor: "ruby",
  irb: "ruby",
  golang: "go",
  gql: "graphql",
  toml: "ini",
  jsp: "java",
  js: "javascript",
  jsx: "javascript",
  mjs: "javascript",
  cjs: "javascript",
  jsonc: "json",
  json5: "json",
  kt: "kotlin",
  kts: "kotlin",
  ktm: "kotlin",
  ktx: "kotlin",
  pluto: "lua",
  mk: "makefile",
  mak: "makefile",
  make: "makefile",
  pl: "perl",
  pm: "perl",
  mm: "objectivec",
  objc: "objectivec",
  "obj-c": "objectivec",
  "obj-c++": "objectivec",
  "objective-c++": "objectivec",
  text: "plaintext",
  txt: "plaintext",
  py: "python",
  gyp: "python",
  ipython: "python",
  pycon: "python-repl",
  rs: "rust",
  console: "shell",
  shellsession: "shell",
  yml: "yaml",
  ts: "typescript",
  tsx: "typescript",
  mts: "typescript",
  cts: "typescript",
  vb: "vbnet",
  "cmake.in": "cmake",
  docker: "dockerfile",
  ex: "elixir",
  exs: "elixir",
  https: "http",
  tex: "latex",
  nginxconf: "nginx",
  nixos: "nix",
  pwsh: "powershell",
  ps: "powershell",
  ps1: "powershell",
  proto: "protobuf",
});

const LANGUAGE_DEPS: Record<string, readonly string[]> = Object.assign(Object.create(null), {
  xml: ["css", "javascript"],
  markdown: ["xml"],
  "php-template": ["php", "xml"],
  shell: ["bash"],
  "python-repl": ["python"],
});

let hljsCore: HLJSApi | null = null;
let coreLoadPromise: Promise<HLJSApi> | null = null;
const loadedLangs = new Set<string>();
const pendingLoads = new Map<string, Promise<boolean>>();

export function escapeHtml(code: string): string {
  return code
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;");
}

export function resolveHighlightLanguage(rawLang: string | undefined): string | null {
  const key = (rawLang ?? "").trim().toLowerCase();
  if (!key || key === "text" || key === "txt" || key === "plaintext") return null;
  if (Object.prototype.hasOwnProperty.call(LANGUAGE_LOADERS, key)) return key;
  if (Object.prototype.hasOwnProperty.call(LANGUAGE_ALIASES, key)) {
    const aliased = LANGUAGE_ALIASES[key];
    if (aliased && aliased !== "plaintext") return aliased;
  }
  return null;
}

export function isHighlightLanguageLoaded(rawLang: string | undefined): boolean {
  const canonical = resolveHighlightLanguage(rawLang);
  return Boolean(canonical && hljsCore && loadedLangs.has(canonical));
}

async function loadCore(): Promise<HLJSApi> {
  if (hljsCore) return hljsCore;
  if (!coreLoadPromise) {
    coreLoadPromise = import("highlight.js/lib/core")
      .then((mod) => {
        hljsCore = mod.default;
        return hljsCore;
      })
      .catch((err) => {
        coreLoadPromise = null;
        throw err;
      });
  }
  return coreLoadPromise;
}

async function loadCanonicalLanguage(canonical: string): Promise<boolean> {
  if (hljsCore && loadedLangs.has(canonical)) return false;
  const inflight = pendingLoads.get(canonical);
  if (inflight) return inflight;

  const loader = LANGUAGE_LOADERS[canonical];
  if (!loader) return false;

  const task = (async () => {
    try {
      const deps = LANGUAGE_DEPS[canonical];
      const [core, mod] = await Promise.all([
        loadCore(),
        loader(),
        ...(deps ? deps.map((dep) => loadCanonicalLanguage(dep)) : []),
      ]);
      if (!core.getLanguage(canonical)) {
        core.registerLanguage(canonical, mod.default);
      }
      loadedLangs.add(canonical);
      return true;
    } catch {
      return false;
    } finally {
      pendingLoads.delete(canonical);
    }
  })();

  pendingLoads.set(canonical, task);
  return task;
}

/**
 * Ensures the requested language grammar is loaded asynchronously.
 * Resolves to true if the language became newly available (callers can re-render),
 * or false if it was already loaded, unsupported, or failed to load.
 */
export function ensureHighlightLanguage(rawLang: string | undefined): Promise<boolean> {
  const canonical = resolveHighlightLanguage(rawLang);
  if (!canonical) return Promise.resolve(false);
  if (hljsCore && loadedLangs.has(canonical)) return Promise.resolve(false);
  return loadCanonicalLanguage(canonical);
}

export function highlightCodeSync(code: string, rawLang: string | undefined): string {
  const canonical = resolveHighlightLanguage(rawLang);
  try {
    if (canonical && hljsCore && loadedLangs.has(canonical)) {
      return hljsCore.highlight(code, { language: canonical, ignoreIllegals: true }).value;
    }
  } catch {
    // fall through to escaped plain text
  }
  return escapeHtml(code);
}

export function highlightLineSync(line: string, rawLang: string | undefined): string {
  if (!line) return " ";
  return highlightCodeSync(line, rawLang);
}
