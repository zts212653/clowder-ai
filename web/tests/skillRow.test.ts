import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";

test("a scope-only skill failure marks its agent and exposes retry in the row", async (t) => {
  const vite = await createServer({
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true },
    esbuild: { jsx: "automatic" },
  });
  t.after(() => vite.close());
  const { SkillsTab } = await vite.ssrLoadModule("/src/components/library/SkillsTab.tsx");
  const data = {
    targets: [{ id: "claude", name: "Claude", installed: true, canSkills: true }],
    skills: [{ name: "demo", agents: [] }],
    problems: [{ kind: "skill", item: "demo", scope: "claude", error: "Access denied" }],
    skillMode: "link",
  };
  const html = renderToStaticMarkup(createElement(SkillsTab, { data, busy: false }));
  assert.match(html, /<button[^>]*data-agent="claude"[^>]*is-err/);
  assert.match(html, /<button[^>]*>重试<\/button>/);
});
