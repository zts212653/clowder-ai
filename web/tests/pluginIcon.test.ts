import assert from "node:assert/strict";
import test from "node:test";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";

const plugin = { name: "快捷用语", version: "1.0.1", color: "#0F766E", iconUrl: "/icon.png" };

test("plugin icons fall back on error and retry with fresh records", async () => {
  const vite = await createServer({
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true },
    esbuild: { jsx: "automatic" },
  });
  try {
    const { renderPluginIcon } = await vite.ssrLoadModule("/src/components/PluginsSettingsTab.tsx");
    let failed: typeof plugin | null = null;
    const render = (record: typeof plugin) =>
      renderPluginIcon(record, failed, (p: typeof plugin) => { failed = p; });
    const markup = (record: typeof plugin) => renderToStaticMarkup(render(record));

    assert.match(markup({ ...plugin, iconUrl: "" }), /background:#0F766E">快<\/span>/i);
    assert.match(markup(plugin), /<img [^>]*src="\/icon.png"/);
    render(plugin).props.onError();
    assert.match(markup(plugin), /background:#0F766E">快<\/span>/i);
    assert.match(markup({ ...plugin }), /<img [^>]*src="\/icon.png"/);
    assert.match(markup({ ...plugin, version: "1.0.2" }), /<img [^>]*src="\/icon.png"/);
    assert.match(markup({ ...plugin, iconUrl: "/new.png" }), /<img [^>]*src="\/new.png"/);
  } finally {
    await vite.close();
  }
});
