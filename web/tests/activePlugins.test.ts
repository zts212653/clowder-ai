import assert from "node:assert/strict";
import test from "node:test";
import type { PluginInfo } from "../src/lib/api.ts";
import {
  findContentProvider,
  getActivePlugins,
  resolveContentProviderSaveCopy,
  subscribeActivePlugins,
  syncActivePlugins,
} from "../src/lib/activePlugins.ts";

const office: PluginInfo = {
  id: "genoffice", name: "GenOffice", kind: "extension", version: "1.0.0",
  sourceType: "local", dir: "plugins/genoffice", hasHook: false, enabled: true, status: "active",
  contentProviders: [{ extensions: [".docx", ".pptx", ".xlsx"], entry: "dist/index.html", title: "GenOffice" }],
};

test("a mounted provider sees disable, re-enable and removal synchronously without SSE", (t) => {
  const provider = () => findContentProvider(getActivePlugins(), "报告.DOCX");
  syncActivePlugins([office]);
  let current = provider();
  const unsubscribe = subscribeActivePlugins(() => { current = provider(); });
  t.after(() => { unsubscribe(); syncActivePlugins([]); });

  assert.equal(current?.pluginId, "genoffice");
  syncActivePlugins([{ ...office, enabled: false, status: "disabled" }]);
  assert.equal(current, null);
  syncActivePlugins([office]);
  assert.equal(current?.pluginId, "genoffice");
  syncActivePlugins([]);
  assert.equal(current, null);
});

test("resolveContentProviderSaveCopy is fail-closed when saveCopy is absent and enforces declarative capability", () => {
  // Missing saveCopy is denied by default on the frontend (backend normalizes legacy manifests).
  assert.equal(resolveContentProviderSaveCopy([office], "genoffice", "dist/index.html", "报告.DOCX").allowed, false);
  assert.equal(resolveContentProviderSaveCopy([office], "genoffice", "dist/index.html", "sheet.xlsx").allowed, false);
  assert.equal(resolveContentProviderSaveCopy([office], "genoffice", "dist/index.html", "slides.pptx").allowed, false);

  const txtReader: PluginInfo = {
    ...office,
    id: "txt-reader",
    contentProviders: [{ extensions: [".txt"], entry: "dist/index.html", title: "TxtReader" }],
  };
  assert.equal(resolveContentProviderSaveCopy([txtReader], "txt-reader", "dist/index.html", "notes.txt").allowed, false);

  // Normalized / declarative saveCopy restricts extensions and applies declared MIME.
  const declarative: PluginInfo = {
    ...office,
    id: "genoffice",
    contentProviders: [{
      extensions: [".docx", ".pptx", ".xlsx"],
      entry: "dist/index.html",
      title: "GenOffice",
      saveCopy: {
        enabled: true,
        extensions: [".docx"],
        mimeTypes: { ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document" },
      },
    }],
  };
  assert.deepEqual(
    resolveContentProviderSaveCopy([declarative], "genoffice", "dist/index.html", "报告.DOCX"),
    { allowed: true, ext: ".docx", mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" },
  );
  assert.equal(resolveContentProviderSaveCopy([declarative], "genoffice", "dist/index.html", "sheet.xlsx").allowed, false);
  assert.equal(resolveContentProviderSaveCopy([declarative], "genoffice", "dist/index.html", "slides.pptx").allowed, false);
  assert.equal(resolveContentProviderSaveCopy([declarative], "genoffice", "dist/index.html", "report.pdf").allowed, false);

  // Explicitly disabled saveCopy rejects all files.
  const disabled: PluginInfo = {
    ...declarative,
    id: "readonly-doc",
    contentProviders: [{
      extensions: [".docx"],
      entry: "dist/viewer.html",
      title: "ReadonlyDoc",
      saveCopy: { enabled: false },
    }],
  };
  assert.equal(resolveContentProviderSaveCopy([disabled], "readonly-doc", "dist/viewer.html", "spec.docx").allowed, false);

  // Invalid MIME in manifest falls back safely to application/octet-stream.
  const badMime: PluginInfo = {
    ...declarative,
    id: "bad-mime-doc",
    contentProviders: [{
      extensions: [".md"],
      entry: "dist/viewer.html",
      title: "BadMime",
      saveCopy: { enabled: true, mimeTypes: { ".md": "text/plain; evil=1" } },
    }],
  };
  assert.deepEqual(
    resolveContentProviderSaveCopy([badMime], "bad-mime-doc", "dist/viewer.html", "note.md"),
    { allowed: true, ext: ".md", mimeType: "application/octet-stream" },
  );
});
