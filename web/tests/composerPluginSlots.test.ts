import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import type { PluginInfo } from "../src/lib/api.ts";

const quickPhrases: PluginInfo = {
  id: "quick-phrases",
  name: "快捷用语",
  kind: "extension",
  version: "1.0.0",
  sourceType: "local",
  dir: "plugins/quick-phrases",
  hasHook: false,
  enabled: true,
  status: "active",
  uiSlots: [{ slot: "composer_toolbar", entry: "dist/index.html", title: "快捷用语" }],
};

function splitComposerBar(html: string): { left: string; right: string } {
  const leftStart = html.indexOf('<div class="composer-left-tools">');
  const rightStart = html.indexOf('<div class="composer-right-tools">');
  assert.ok(leftStart >= 0 && rightStart > leftStart, "expected composer left & right toolbars");
  return {
    left: html.slice(leftStart, rightStart),
    right: html.slice(rightStart),
  };
}

test("composer_toolbar plugin buttons dock on the right before send/stop in draft and chat composers", async () => {
  const vite = await createServer({
    configFile: false,
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
    esbuild: { jsx: "automatic" },
  });
  try {
    const [{ Composer }, { syncActivePlugins }] = await Promise.all([
      vite.ssrLoadModule("/src/components/Composer.tsx"),
      vite.ssrLoadModule("/src/lib/activePlugins.ts"),
    ]);

    const renderComposer = (
      variant: "chat" | "draft",
      extra: Record<string, unknown> = {},
    ) =>
      renderToStaticMarkup(
        createElement(Composer, {
          variant,
          draftKey: variant === "draft" ? "__new_topic__" : "topic-1",
          topicId: variant === "chat" ? "topic-1" : undefined,
          agents: [],
          onSend: async () => {},
          ...extra,
        }),
      );

    try {
      syncActivePlugins([quickPhrases]);
      for (const variant of ["draft", "chat"] as const) {
        const { left, right } = splitComposerBar(renderComposer(variant));
        assert.doesNotMatch(
          left,
          /plugin-tool-btn/,
          `plugin button should not stay in left tools for variant="${variant}"`,
        );
        const pluginIdx = right.indexOf('aria-label="快捷用语"');
        const sendIdx = right.indexOf('class="btn primary btn-icon"');
        assert.ok(pluginIdx >= 0, `expected plugin button in right tools for variant="${variant}"`);
        assert.ok(sendIdx > pluginIdx, `plugin button should appear to the left of send button in variant="${variant}"`);
        assert.doesNotMatch(
          right,
          /composer-right-sep/,
          `idle state should not render separator in variant="${variant}"`,
        );
      }

      // Running chat state renders subtle separator between plugin buttons and stop controls
      const running = splitComposerBar(
        renderComposer("chat", {
          activeAgents: ["agent-1"],
          onCancel: async () => {},
        }),
      );
      const pluginIdx = running.right.indexOf('aria-label="快捷用语"');
      const sepIdx = running.right.indexOf('class="composer-right-sep"');
      const stopIdx = running.right.indexOf('class="composer-stop-icon-btn"');
      assert.ok(pluginIdx >= 0 && sepIdx > pluginIdx && stopIdx > sepIdx, "expected [plugin] | [stop] order while running");

      syncActivePlugins([{ ...quickPhrases, enabled: false, status: "disabled" }]);
      for (const variant of ["draft", "chat"] as const) {
        const html = renderComposer(variant, variant === "chat" ? { activeAgents: ["agent-1"], onCancel: async () => {} } : {});
        assert.doesNotMatch(html, /plugin-tool-btn/, `disabled plugin should not render in variant="${variant}"`);
        assert.doesNotMatch(html, /composer-right-sep/, `disabled plugin should not leave stray separator in variant="${variant}"`);
      }
    } finally {
      syncActivePlugins([]);
    }
  } finally {
    await vite.close();
  }
});
