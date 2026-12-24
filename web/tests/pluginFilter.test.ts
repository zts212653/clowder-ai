import assert from "node:assert/strict";
import test from "node:test";
import type { DiscoveredPlugin, PluginInfo } from "../src/lib/api.ts";
import {
  filterDiscoveredPlugins,
  filterInstalledPlugins,
  formatPluginKindLabel,
  installedPluginOrigin,
} from "../src/lib/pluginFilter.ts";

const makeInstalled = (over: Partial<PluginInfo>): PluginInfo => ({
  id: "demo",
  name: "Demo",
  version: "1.0.0",
  kind: "cli-harness",
  enabled: true,
  status: "active",
  sourceType: "git",
  source: "https://github.com/zts212653/clowder-ai-plugins.git",
  dir: "/tmp/demo",
  hasHook: false,
  ...over,
});

const makeDiscovered = (over: Partial<DiscoveredPlugin>): DiscoveredPlugin => ({
  id: "demo",
  name: "Demo",
  version: "1.0.0",
  kind: "cli-harness",
  repo: "zts212653/clowder-ai-plugins",
  repoUrl: "https://github.com/zts212653/clowder-ai-plugins",
  source: "https://github.com/zts212653/clowder-ai-plugins.git",
  stars: 10,
  official: true,
  ...over,
});

test("installedPluginOrigin distinguishes official, community, and local plugins", () => {
  assert.equal(installedPluginOrigin(makeInstalled({})), "official");
  assert.equal(
    installedPluginOrigin(makeInstalled({ source: "https://github.com/someone/my-plugin.git" })),
    "community",
  );
  assert.equal(installedPluginOrigin(makeInstalled({ sourceType: "local", source: "/Users/me/p" })), "local");
  assert.equal(installedPluginOrigin(makeInstalled({ sourceType: "manual", source: "" })), "local");
});

test("filterInstalledPlugins computes kind chips under origin filter and filters by kind", () => {
  const list: PluginInfo[] = [
    makeInstalled({ id: "icode", name: "iCode", kind: "cli-harness" }),
    makeInstalled({
      id: "feishu",
      name: "Feishu Bridge",
      kind: "event-bridge",
      source: "https://github.com/community/clowder-feishu.git",
    }),
    makeInstalled({ id: "local-tool", name: "Local Tool", kind: "tool", sourceType: "local", source: "/tmp/t" }),
  ];

  const all = filterInstalledPlugins(list, { kind: "", origin: "all" });
  assert.equal(all.items.length, 3);
  assert.deepEqual(
    all.kindChips.map((c) => [c.kind, c.label, c.count]),
    [
      ["", "全部", 3],
      ["cli-harness", "CLI 接入", 1],
      ["event-bridge", "事件渠道", 1],
      ["tool", "工具", 1],
    ],
  );

  const byKind = filterInstalledPlugins(list, { kind: "event-bridge", origin: "all" });
  assert.deepEqual(
    byKind.items.map((p) => p.id),
    ["feishu"],
  );

  const communityOnly = filterInstalledPlugins(list, { kind: "", origin: "community" });
  assert.deepEqual(
    communityOnly.items.map((p) => p.id),
    ["feishu"],
  );
  assert.equal(communityOnly.kindChips[0].count, 1);
});

test("filterDiscoveredPlugins supports kind, origin, uninstalledOnly, and query", () => {
  const discovered: DiscoveredPlugin[] = [
    makeDiscovered({ id: "icode", name: "iCode", official: true, kind: "cli-harness" }),
    makeDiscovered({
      id: "aider",
      name: "Aider ACP",
      official: false,
      repo: "alice/clowder-aider",
      kind: "cli-harness",
      stars: 42,
    }),
    makeDiscovered({
      id: "tg-bridge",
      name: "Telegram Bridge",
      official: false,
      repo: "bob/clowder-tg",
      kind: "event-bridge",
      stars: 18,
    }),
  ];
  const installedIDs = new Set(["icode"]);

  const res = filterDiscoveredPlugins(discovered, installedIDs, {
    kind: "",
    origin: "all",
    uninstalledOnly: true,
    query: "",
  });
  assert.deepEqual(
    res.items.map((p) => p.id),
    ["aider", "tg-bridge"],
  );

  const byKind = filterDiscoveredPlugins(discovered, installedIDs, {
    kind: "event-bridge",
    origin: "community",
    uninstalledOnly: true,
    query: "telegram",
  });
  assert.deepEqual(
    byKind.items.map((p) => p.id),
    ["tg-bridge"],
  );
  assert.equal(formatPluginKindLabel("unknown-kind"), "unknown-kind");
});

test("extension chip follows CLI harnesses and precedes bridges", () => {
  const items = ["event-bridge", "extension", "cli-harness"].map((kind) => makeInstalled({ kind }));
  const { kindChips } = filterInstalledPlugins(items, { kind: "", origin: "all" });
  assert.deepEqual(kindChips.map((chip) => chip.kind), ["", "cli-harness", "extension", "event-bridge"]);
  assert.equal(formatPluginKindLabel("extension"), "扩展");
});

test("filterDiscoveredPlugins supports source:<id> filtering and bundled installed origin", () => {
  assert.equal(installedPluginOrigin(makeInstalled({ sourceType: "bundled", bundled: true, source: "" })), "local");

  const discovered: DiscoveredPlugin[] = [
    makeDiscovered({
      id: "icode",
      name: "iCode 内网版",
      sourceId: "forge-enterprise",
      sourceName: "GitForge 内网",
      sourceBadge: "内网",
      repo: "org/clowder-ai-plugin",
      official: true,
    }),
    makeDiscovered({
      id: "gh-plugin",
      name: "GH Plugin",
      sourceId: "github",
      sourceName: "GitHub",
      repo: "alice/gh-plugin",
      official: false,
    }),
  ];
  const onlyForge = filterDiscoveredPlugins(discovered, new Set(), {
    kind: "",
    origin: "source:forge-enterprise",
    uninstalledOnly: false,
    query: "",
  });
  assert.deepEqual(onlyForge.items.map((p) => p.id), ["icode"]);

  const onlyGH = filterDiscoveredPlugins(discovered, new Set(), {
    kind: "",
    origin: "source:github",
    uninstalledOnly: false,
    query: "",
  });
  assert.deepEqual(onlyGH.items.map((p) => p.id), ["gh-plugin"]);
});
