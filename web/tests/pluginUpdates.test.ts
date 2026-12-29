import assert from "node:assert/strict";
import test from "node:test";
import {
  comparePluginSemver,
  discoverInstallNotice,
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
