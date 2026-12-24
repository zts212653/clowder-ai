import react from "@vitejs/plugin-react";
import { defineConfig, type Plugin } from "vite";

/**
 * Strip legacy .woff / .ttf fallbacks from KaTeX CSS so Vite only bundles the
 * modern .woff2 fonts (~240 KB vs ~1.02 MB total). All supported browsers and
 * WebView2/WKWebView natively support WOFF2.
 */
function stripLegacyKatexFonts(): Plugin {
  const katexCssRe = /[/\\]katex(?:\.min)?\.css(?:$|\?)/;
  const legacyFontSrcRe =
    /,?\s*url\([^)]*KaTeX_[^)]*\.(?:woff|ttf)\)\s*format\(["'](?:woff|truetype)["']\)/g;
  return {
    name: "clowder-strip-legacy-katex-fonts",
    enforce: "pre",
    transform(code, id) {
      if (!katexCssRe.test(id)) return null;
      const next = code.replace(legacyFontSrcRe, "");
      if (next === code) return null;
      return { code: next, map: null };
    },
  };
}

export default defineConfig({
  plugins: [stripLegacyKatexFonts(), react()],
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
