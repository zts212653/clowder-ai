import assert from "node:assert/strict";
import test from "node:test";
import {
  defaultBrowserUninstallState,
  formatBrowserUninstallNotice,
} from "../src/components/library/helpers.ts";

const zh = <T>(z: T, _e: T) => z;
const en = <T>(_z: T, e: T) => e;

test("defaultBrowserUninstallState keeps local folder by default", () => {
  assert.deepEqual(defaultBrowserUninstallState(false), {
    removeFolder: false,
    openChrome: false,
  });
  assert.deepEqual(defaultBrowserUninstallState(true), {
    removeFolder: false,
    openChrome: true,
  });
});

test("formatBrowserUninstallNotice returns ok notice when folder is deleted", () => {
  const nZh = formatBrowserUninstallNotice(
    { closedTabs: 2, folderRemoved: true, extensionDir: "/Users/alice/Clowder Browser Extension" },
    { removeFolder: true },
    zh,
  );
  assert.equal(nZh.kind, "ok");
  assert.match(nZh.text, /已卸载 Clowder Browser 并从各 Agent 撤回/);
  assert.match(nZh.text, /关闭了 2 个托管标签/);
  assert.match(nZh.text, /删除了本地扩展目录/);

  const nEn = formatBrowserUninstallNotice(
    { closedTabs: 0, folderRemoved: true },
    { removeFolder: true },
    en,
  );
  assert.equal(nEn.kind, "ok");
  assert.match(nEn.text, /Uninstalled Clowder Browser/);
  assert.match(nEn.text, /deleted local extension folder/);
});

test("formatBrowserUninstallNotice returns ok notice when user chose to keep folder", () => {
  const nZh = formatBrowserUninstallNotice(
    { closedTabs: 0, folderRemoved: false },
    { removeFolder: false },
    zh,
  );
  assert.equal(nZh.kind, "ok");
  assert.match(nZh.text, /已卸载 Clowder Browser/);
  assert.match(nZh.text, /已保留本地扩展目录/);

  const nEn = formatBrowserUninstallNotice(
    { closedTabs: 1, folderRemoved: false },
    { removeFolder: false },
    en,
  );
  assert.equal(nEn.kind, "ok");
  assert.match(nEn.text, /kept local extension folder/);
});

test("formatBrowserUninstallNotice returns error notice when requested folder deletion fails", () => {
  const withReasonZh = formatBrowserUninstallNotice(
    {
      closedTabs: 1,
      folderRemoved: false,
      folderRemoveError: "access is denied",
      extensionDir: "/Users/alice/Clowder Browser Extension",
    },
    { removeFolder: true },
    zh,
  );
  assert.equal(withReasonZh.kind, "err");
  assert.doesNotMatch(withReasonZh.text, /已卸载/);
  assert.match(withReasonZh.text, /已从各 Agent 撤回/);
  assert.match(withReasonZh.text, /~\/Clowder Browser Extension/);
  assert.match(withReasonZh.text, /access is denied/);
  assert.match(withReasonZh.text, /手动清理/);

  const withReasonEn = formatBrowserUninstallNotice(
    {
      closedTabs: 0,
      folderRemoved: false,
      folderRemoveError: "directory in use",
      extensionDir: "/Users/alice/Clowder Browser Extension",
    },
    { removeFolder: true },
    en,
  );
  assert.equal(withReasonEn.kind, "err");
  assert.doesNotMatch(withReasonEn.text, /Uninstalled/);
  assert.match(withReasonEn.text, /directory in use/);
  assert.match(withReasonEn.text, /remove it manually/);

  const withoutReason = formatBrowserUninstallNotice(
    { closedTabs: 0, folderRemoved: false },
    { removeFolder: true },
    zh,
  );
  assert.equal(withoutReason.kind, "err");
  assert.match(withoutReason.text, /未能删除/);
  assert.match(withoutReason.text, /手动清理/);

  const withErrorFlagged = formatBrowserUninstallNotice(
    { closedTabs: 0, folderRemoved: true, folderRemoveError: "partial failure" },
    { removeFolder: true },
    zh,
  );
  assert.equal(withErrorFlagged.kind, "err");
  assert.match(withErrorFlagged.text, /partial failure/);
});
