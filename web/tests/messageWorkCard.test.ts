import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import type { WorkCardRef } from "../src/lib/api.ts";

test("message cards expose one action, the exact snapshot and its format without mounting a viewer", async () => {
  const vite = await createServer({
    configFile: false,
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
    esbuild: { jsx: "automatic" },
  });
  try {
    const { MessageWorkCard, MessageWorkCardButton } = await vite.ssrLoadModule("/src/ui/MessageWorkCard.tsx");
    for (const [fileName, kind, label] of [
      ["draft.DOCX", "doc", "Word"], ["deck.pptx", "doc", "PPT"],
      ["data.xlsx", "doc", "Excel"], ["book.pdf", "doc", "PDF"],
      ["demo.html", "html", "HTML"], ["photo.jpg", "image", "图片"],
      ["clip.mp4", "media", "视频"], ["clip.m4a", "media", "音频"],
    ] as const) {
      const workRef: WorkCardRef = {
        workId: "wk_test", slug: "draft", title: "讨论稿", version: 2, fileName, kind, note: "新封面",
      };
      const opened: unknown[] = [];
      const card = MessageWorkCardButton({ workRef, onOpenWork: (...args: unknown[]) => opened.push(...args) });
      const markup = renderToStaticMarkup(createElement(MessageWorkCard, { workRef, onOpenWork: () => {} }));
      assert.equal(markup.match(/<button/g)?.length, 1);
      assert.doesNotMatch(markup, /<iframe|<video|<audio/);
      assert.ok(markup.includes(label + " · v2"));
      assert.match(markup, /新封面/);
      card.props.onClick();
      assert.deepEqual(opened.slice(0, 2), ["wk_test", 2]);
    }
  } finally {
    await vite.close();
  }
});
