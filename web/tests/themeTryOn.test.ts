import assert from "node:assert/strict";
import test from "node:test";
import {
  inspectThemeSource,
  invalidateThemeSourceCache,
  isThemePackageFileName,
  resolveTryOnPlan,
} from "../src/lib/themeTryOn.ts";

test("isThemePackageFileName only matches .clowder-theme.zip suffix", () => {
  assert.equal(isThemePackageFileName("retro-paper.clowder-theme.zip"), true);
  assert.equal(isThemePackageFileName("MyTheme.CLOWDER-THEME.ZIP "), true);
  assert.equal(isThemePackageFileName("archive.zip"), false);
  assert.equal(isThemePackageFileName("clowder-theme.zip"), false);
  assert.equal(isThemePackageFileName("theme.css"), false);
  assert.equal(isThemePackageFileName(""), false);
  assert.equal(isThemePackageFileName(undefined), false);
});

test("resolveTryOnPlan enforces remote read-only and external same-ID safety", () => {
  assert.deepEqual(resolveTryOnPlan({ conflict: false }, "work", true), { kind: "remote_readonly" });
  assert.deepEqual(resolveTryOnPlan({ conflict: false }, "attachment", true), { kind: "remote_readonly" });
  assert.deepEqual(resolveTryOnPlan({ conflict: false }, "work", false), { kind: "create" });
  assert.deepEqual(resolveTryOnPlan({ conflict: true, conflictKind: "same_id" }, "work", false), { kind: "work_update" });
  assert.deepEqual(resolveTryOnPlan({ conflict: true, conflictKind: "same_id" }, "attachment", false), { kind: "external_same_id" });
  assert.deepEqual(resolveTryOnPlan({ conflict: true, conflictKind: "name" }, "work", false), { kind: "rename_copy" });
  assert.deepEqual(resolveTryOnPlan({ conflict: true, conflictKind: "reserved" }, "attachment", false), { kind: "rename_copy" });
});

test("inspectThemeSource shares one in-flight request without caller abort poisoning", async () => {
  invalidateThemeSourceCache();
  const origFetch = globalThis.fetch;
  let calls = 0;
  globalThis.fetch = (async () => {
    calls += 1;
    await new Promise((r) => setTimeout(r, 15));
    return new Response(
      JSON.stringify({
        manifest: { id: "retro", name: "Retro", version: "1.0.0", theme: {} },
        css: ':root[data-air-theme="retro"]{--paper:#faf6ee}',
        assets: {},
        revision: '"rev1"',
        conflict: false,
      }),
      { status: 200, headers: { "Content-Type": "application/json" } },
    );
  }) as typeof fetch;
  try {
    const url = "/api/v1/works/wrk_1/versions/1/raw";
    const [a, b] = await Promise.all([inspectThemeSource(url), inspectThemeSource(url)]);
    assert.equal(calls, 1);
    assert.equal(a.manifest.id, "retro");
    assert.equal(b.manifest.id, "retro");
  } finally {
    globalThis.fetch = origFetch;
    invalidateThemeSourceCache();
  }
});
