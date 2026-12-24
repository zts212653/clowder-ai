import test from "node:test";
import assert from "node:assert/strict";
import {
  availablePluginIds,
  checkNotice,
  discoverInstallNotice,
  needsPluginReinstall,
  shouldApplyPluginRevision,
  updateNotice,
} from "../src/lib/pluginUpdates.ts";

const L = (zh: string) => zh;
const item = { id: "genoffice", name: "GenOffice", currentVersion: "1.0.0", changeType: "content" as const };
const check = { ...item, checkable: true, updateAvailable: false, sourceType: "git" };

test("failed and unsupported checks identify a row instead of reporting up to date", () => {
  for (const row of [{ ...check, error: "offline" }, { ...check, checkable: false }]) {
    const result = checkNotice([row], L);
    assert.equal(result.kind, "err");
    assert.equal(result.target, row.id);
  }
});

test("bundled plugins are not flagged as reinstallable or errors during check-updates", () => {
  const bundled = { ...check, id: "preinstalled", sourceType: "bundled", checkable: false };
  assert.equal(needsPluginReinstall(bundled), false);
  assert.equal(needsPluginReinstall({ ...check, sourceType: "archive", checkable: false }), true);
  assert.equal(needsPluginReinstall({ ...check, sourceType: "manual", checkable: false }), true);
  assert.equal(needsPluginReinstall(check), false);

  const onlyBundled = checkNotice([bundled], L);
  assert.equal(onlyBundled.kind, "ok");
  assert.equal(onlyBundled.text, "已是最新");
  assert.equal(onlyBundled.target, undefined);

  const mixed = checkNotice([bundled, check], L);
  assert.equal(mixed.kind, "ok");
  assert.equal(mixed.text, "已是最新");
  assert.equal(mixed.target, undefined);
});

test("partial updates name only changed plugins and target the failure", () => {
  const result = updateNotice([
    { ...item, status: "updated" },
    { ...item, id: "relay", name: "Relay", status: "unchanged" },
    { ...item, id: "icode", name: "iCode", status: "failed" },
  ], L);
  assert.equal(result.target, "icode");
  assert.match(result.text, /GenOffice.*1\.0\.0/);
  assert.doesNotMatch(result.text, /Relay|iCode/);
  assert.equal(result.kind, "err");
});

test("batch scope contains only plugins with confirmed updates", () => {
  const genoffice = { ...check, updateAvailable: true };
  assert.deepEqual(availablePluginIds({ genoffice }), ["genoffice"]);
  assert.deepEqual(availablePluginIds({ genoffice, relay: { ...check, id: "relay" } }), ["genoffice"]);
  assert.deepEqual(availablePluginIds({}), []);
});

test("shouldApplyPluginRevision drops stale out-of-order snapshots", () => {
  assert.equal(shouldApplyPluginRevision(0, 1), true);
  assert.equal(shouldApplyPluginRevision(3, 3), true);
  assert.equal(shouldApplyPluginRevision(3, 4), true);
  assert.equal(shouldApplyPluginRevision(3, 2), false);
  assert.equal(shouldApplyPluginRevision(3, undefined), true);
});

test("discoverInstallNotice summarizes single, parallel in-progress, and partial-failure batches", () => {
  const single = discoverInstallNotice({
    succeeded: [{ name: "GenOffice", version: "1.0.0" }],
    failed: [],
    pending: 0,
  }, L);
  assert.equal(single.kind, "ok");
  assert.equal(single.text, "已安装 GenOffice (v1.0.0)");

  const inProgress = discoverInstallNotice({
    succeeded: [{ name: "GenOffice", version: "1.0.0" }],
    failed: [],
    pending: 2,
  }, L);
  assert.equal(inProgress.kind, "ok");
  assert.equal(inProgress.text, "已安装 GenOffice (v1.0.0)（还有 2 个安装中…）");

  const multiDone = discoverInstallNotice({
    succeeded: [
      { name: "GenOffice", version: "1.0.0" },
      { name: "Relay", version: "2.0.0" },
    ],
    failed: [],
    pending: 0,
  }, L);
  assert.equal(multiDone.kind, "ok");
  assert.equal(multiDone.text, "已安装 2 个插件：GenOffice、Relay");

  const partialFail = discoverInstallNotice({
    succeeded: [{ name: "GenOffice", version: "1.0.0" }],
    failed: [{ name: "iCode", error: "network timeout" }],
    pending: 1,
  }, L);
  assert.equal(partialFail.kind, "err");
  assert.match(partialFail.text, /已安装 GenOffice/);
  assert.match(partialFail.text, /iCode（network timeout）/);
  assert.match(partialFail.text, /还有 1 个安装中/);

  const singleFail = discoverInstallNotice({
    succeeded: [],
    failed: [{ name: "iCode", error: "404" }],
    pending: 0,
  }, L);
  assert.equal(singleFail.kind, "err");
  assert.equal(singleFail.text, "安装失败：iCode（404）");
});
