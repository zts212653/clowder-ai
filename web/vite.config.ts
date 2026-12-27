import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

const KATEX_PKG_DIR = fileURLToPath(new URL("./node_modules/katex", import.meta.url));

/**
 * Strip legacy .woff / .ttf fallbacks from KaTeX CSS so Vite only bundles the
 * modern .woff2 fonts (~240 KB vs ~1.02 MB total), and drop non-Latin subsets
 * from Noto Sans Mono (~278 KB saved of incompressible woff2; CJK uses Noto Sans SC).
 */
function stripUnusedFontAssets(): Plugin {
  const katexCssRe = /[/\\]katex(?:\.min)?\.css(?:$|\?)/;
  const legacyFontSrcRe =
    /,?\s*url\([^)]*KaTeX_[^)]*\.(?:woff|ttf)\)\s*format\(["'](?:woff|truetype)["']\)/g;
  const monoFontCssRe = /[/\\]@fontsource-variable[/\\]noto-sans-mono[/\\][^/\\]+\.css(?:$|\?)/;
  const nonLatinMonoFaceRe =
    /\/\*\s*noto-sans-mono-(?:cyrillic-ext|cyrillic|greek-ext|greek|vietnamese|latin-ext)-[^*]*\*\/\s*@font-face\s*\{[^}]*\}\s*/g;
  return {
    name: "clowder-strip-unused-font-assets",
    enforce: "pre",
    transform(code, id) {
      if (katexCssRe.test(id)) {
        const next = code.replace(legacyFontSrcRe, "");
        return next === code ? null : { code: next, map: null };
      }
      if (monoFontCssRe.test(id)) {
        const next = code.replace(nonLatinMonoFaceRe, "");
        return next === code ? null : { code: next, map: null };
      }
      return null;
    },
  };
}

export default defineConfig({
  plugins: [stripUnusedFontAssets(), react()],
  resolve: {
    // Unify transitive katex versions pulled in by rehype-katex (0.16) and mermaid (0.18)
    // onto the single workspace katex package so it is never bundled twice.
    alias: {
      katex: KATEX_PKG_DIR,
    },
    dedupe: ["katex"],
  },
  server: {
    port: 5173,
    proxy: {
      "/api": {
        target: "http://127.0.0.1:3030",
        changeOrigin: true,
        ws: true,
      },
    },
  },
  build: {
    outDir: "dist",
    emptyOutDir: true,
  },
});
