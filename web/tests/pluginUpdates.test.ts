import assert from "node:assert/strict";
import test from "node:test";
import type { DiscoveredPlugin, PluginInfo, PluginUpdateCheckItem } from "../src/lib/api/systemTypes.ts";
import {
  availablePluginIds,
  comparePluginSemver,
  discoverInstallNotice,
  indexDiscoveredPluginsByID,
  isCheckablePlugin,
  mergePluginUpdatesWithDiscover,
  needsPluginReinstall,
  resolveDiscoveredPluginState,
} from "../src/lib/pluginUpdates.ts";

const zh = (z: string) => z;

test("comparePluginSemver handles major/minor/patch and prerelease ordering", () => {
  assert.equal(comparePluginSemver("1.1.3", "1.1.2"), 1);
  assert.equal(comparePluginSemver("v1.6.10", "1.6.8"), 1);
  assert.equal(comparePluginSemver("1.6.7", "1.6.7-beta.1"), 1);
  assert.equal(comparePluginSemver("1.6.7-beta.10", "1.6.7-beta.2"), 1);
  assert.equal(comparePluginSemver("1.2.0", "1.2.0"), 0);
  assert.equal(comparePluginSemver("1.1.0", "1.2.0"), -1);
  assert.equal(comparePluginSemver("dev", "1.0.0"), null);
});

test("resolveDiscoveredPluginState detects updatable, up-to-date, and non-downgradable plugins", () => {
  const installed = new Map([
    ["codeagent", { version: "1.1.2" }],
    ["relay", { version: "1.1.2" }],
    ["local-dev", { version: "dev" }],
    ["ahead", { version: "2.0.0" }],
  ]);
  assert.deepEqual(
    resolveDiscoveredPluginState({ id: "codeagent", version: "1.1.3" }, installed, true),
    { installed: true, updatable: true, currentVersion: "1.1.2" },
  );
  assert.deepEqual(
    resolveDiscoveredPluginState({ id: "relay", version: "1.1.2" }, installed, true),
    { installed: true, updatable: false, currentVersion: "1.1.2" },
  );
  assert.deepEqual(
    resolveDiscoveredPluginState({ id: "local-dev", version: "1.5.0" }, installed, true),
    { installed: true, updatable: false, currentVersion: "dev" },
  );
  assert.deepEqual(
    resolveDiscoveredPluginState({ id: "ahead", version: "1.9.0" }, installed, true),
    { installed: true, updatable: false, currentVersion: "2.0.0" },
  );
  assert.deepEqual(
    resolveDiscoveredPluginState({ id: "fresh", version: "1.0.0", installed: true, installedVersion: "0.9.0" }, installed, false),
    { installed: true, updatable: true, currentVersion: "0.9.0" },
  );
  assert.deepEqual(
    resolveDiscoveredPluginState({ id: "fresh", version: "1.0.0", installed: true, installedVersion: "0.9.0" }, installed, true),
    { installed: false, updatable: false, currentVersion: "" },
  );
});

test("mergePluginUpdatesWithDiscover surfaces catalog updates while preserving explicit checks", () => {
  const makePlugin = (over: Partial<PluginInfo>): PluginInfo => ({
    id: "demo",
    name: "Demo",
    version: "1.0.0",
    kind: "cli",
    enabled: true,
    dir: "/plugins/demo",
    sourceType: "git",
    source: "https://github.com/org/plugins.git",
    ...over,
  });
  const makeDiscover = (over: Partial<DiscoveredPlugin>): DiscoveredPlugin => ({
    id: "demo",
    name: "Demo",
    version: "1.2.0",
    kind: "cli",
    repo: "org/plugins",
    repoUrl: "https://github.com/org/plugins",
    source: "https://github.com/org/plugins.git",
    stars: 0,
    ...over,
  });

  const plugins: PluginInfo[] = [
    makePlugin({ id: "alpha", version: "1.0.0" }),
    makePlugin({ id: "beta", version: "1.0.0", source: "", sourceType: "" }),
    makePlugin({ id: "checked-clean", version: "1.0.0" }),
    makePlugin({ id: "checked-content", version: "1.0.0" }),
    makePlugin({ id: "legacy", version: "1.0.0", supersededByBuiltin: true }),
    makePlugin({ id: "up-to-date", version: "2.0.0" }),
  ];
  const discover: DiscoveredPlugin[] = [
    makeDiscover({ id: "alpha", version: "1.1.0" }),
    makeDiscover({ id: "alpha", version: "1.3.0" }),
    makeDiscover({ id: "beta", version: "1.0.5" }),
    makeDiscover({ id: "checked-clean", version: "1.4.0" }),
    makeDiscover({ id: "legacy", version: "2.0.0" }),
    makeDiscover({ id: "up-to-date", version: "1.9.0" }),
  ];
  const checked: Record<string, PluginUpdateCheckItem> = {
    "checked-clean": {
      id: "checked-clean",
      currentVersion: "1.0.0",
      latestVersion: "1.0.0",
      sourceType: "git",
      checkable: true,
      updateAvailable: false,
      changeType: "none",
    },
    "checked-content": {
      id: "checked-content",
      currentVersion: "1.0.0",
      latestVersion: "1.0.0",
      sourceType: "git",
      checkable: true,
      updateAvailable: true,
      changeType: "content",
    },
  };

  const discoverByID = indexDiscoveredPluginsByID(discover);
  assert.equal(discoverByID.get("alpha")?.version, "1.3.0");
  assert.equal(isCheckablePlugin(plugins[0]), true);
  assert.equal(isCheckablePlugin(plugins[1]), false);

  const merged = mergePluginUpdatesWithDiscover(plugins, discoverByID, checked);
  assert.equal(merged.alpha?.updateAvailable, true);
  assert.equal(merged.alpha?.latestVersion, "1.3.0");
  assert.equal(merged.beta?.updateAvailable, true);
  assert.equal(merged.beta?.checkable, true);
  assert.equal(merged["checked-clean"]?.updateAvailable, false);
  assert.equal(merged["checked-content"]?.changeType, "content");
  assert.equal(merged.legacy, undefined);
  assert.equal(merged["up-to-date"], undefined);

  assert.deepEqual(
    availablePluginIds(merged, plugins).sort(),
    ["alpha", "beta", "checked-content"],
  );
});

test("needsPluginReinstall and discoverInstallNotice distinguish update vs install", () => {
  assert.equal(needsPluginReinstall({ checkable: false }), true);
  assert.equal(needsPluginReinstall({ checkable: true }), false);
  assert.equal(
    discoverInstallNotice({ succeeded: [{ name: "CodeAgent", version: "1.1.3", updated: true }], failed: [], pending: 0 }, zh).text,
    "已更新 CodeAgent (v1.1.3)",
  );
  assert.equal(
    discoverInstallNotice({ succeeded: [{ name: "CodeAgent", version: "1.1.3" }], failed: [], pending: 0 }, zh).text,
    "已安装 CodeAgent (v1.1.3)",
  );
});
