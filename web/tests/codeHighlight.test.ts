import assert from "node:assert/strict";
import test from "node:test";
import {
  ensureHighlightLanguage,
  escapeHtml,
  highlightCodeSync,
  highlightLineSync,
  isHighlightLanguageLoaded,
  resolveHighlightLanguage,
} from "../src/lib/codeHighlight.ts";

test("resolveHighlightLanguage normalizes aliases and skips plaintext", () => {
  assert.equal(resolveHighlightLanguage("ts"), "typescript");
  assert.equal(resolveHighlightLanguage("TSX"), "typescript");
  assert.equal(resolveHighlightLanguage("sh"), "bash");
  assert.equal(resolveHighlightLanguage("zsh"), "bash");
  assert.equal(resolveHighlightLanguage("yml"), "yaml");
  assert.equal(resolveHighlightLanguage("html"), "xml");
  assert.equal(resolveHighlightLanguage("proto"), "protobuf");
  assert.equal(resolveHighlightLanguage("docker"), "dockerfile");
  assert.equal(resolveHighlightLanguage("ps1"), "powershell");
  assert.equal(resolveHighlightLanguage("golang"), "go");
  assert.equal(resolveHighlightLanguage("text"), null);
  assert.equal(resolveHighlightLanguage("plaintext"), null);
  assert.equal(resolveHighlightLanguage("unknown-lang-xyz"), null);
  assert.equal(resolveHighlightLanguage(""), null);
  // Prototype property names must never resolve to inherited Object.prototype functions.
  for (const protoKey of ["constructor", "__proto__", "toString", "valueOf", "hasOwnProperty"]) {
    assert.equal(resolveHighlightLanguage(protoKey), null);
    assert.equal(highlightCodeSync("<b>x</b>", protoKey), "&lt;b&gt;x&lt;/b&gt;");
  }
});

test("highlightCodeSync escapes HTML before language grammar loads", () => {
  assert.equal(escapeHtml("<script>&\"</script>"), "&lt;script&gt;&amp;\"&lt;/script&gt;");
  assert.equal(highlightLineSync("", "go"), " ");
  // Rust is not loaded yet in this fresh test process.
  assert.equal(isHighlightLanguageLoaded("rs"), false);
  const plain = highlightCodeSync("fn main() { let x = a < b && c > d; }", "rs");
  assert.equal(plain, "fn main() { let x = a &lt; b &amp;&amp; c &gt; d; }");
});

test("ensureHighlightLanguage loads on demand and deduplicates concurrent loads", async () => {
  const [r1, r2] = await Promise.all([
    ensureHighlightLanguage("go"),
    ensureHighlightLanguage("golang"),
  ]);
  assert.equal(r1, true);
  assert.equal(r2, true);
  assert.equal(isHighlightLanguageLoaded("go"), true);
  assert.equal(isHighlightLanguageLoaded("golang"), true);

  // Subsequent load is a no-op returning false.
  assert.equal(await ensureHighlightLanguage("go"), false);

  const html = highlightCodeSync("func main() {}", "golang");
  assert.match(html, /hljs-keyword/);
  assert.equal(highlightLineSync("func main() {}", "go"), html);
});

test("ensureHighlightLanguage loads composite dependency languages safely", async () => {
  const loadedHtml = await ensureHighlightLanguage("html");
  assert.equal(loadedHtml, true);
  assert.equal(isHighlightLanguageLoaded("xml"), true);
  assert.equal(isHighlightLanguageLoaded("css"), true);
  assert.equal(isHighlightLanguageLoaded("javascript"), true);
  const htmlWithEmbedded = highlightCodeSync(
    "<style>.a { color: red; }</style><script>const x = 1;</script>",
    "html",
  );
  assert.match(htmlWithEmbedded, /hljs-selector-class|hljs-attribute/);
  assert.match(htmlWithEmbedded, /hljs-keyword/);

  const loadedMd = await ensureHighlightLanguage("md");
  assert.equal(loadedMd, true);
  assert.equal(isHighlightLanguageLoaded("markdown"), true);
  const mdHtml = highlightCodeSync("# Title\n<div>hi</div>", "md");
  assert.match(mdHtml, /hljs-section/);
});
