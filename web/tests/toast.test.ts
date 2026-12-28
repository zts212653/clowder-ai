import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { getToasts, resetToastsForTest, subscribeToasts, toast, type ToastItem } from "../src/lib/toast.ts";

const WEB_SRC = path.resolve(import.meta.dirname, "../src");

test("toast store supports tones, default durations, empty guard, and dismiss", () => {
  resetToastsForTest();
  assert.equal(toast.success("   "), "");
  assert.equal(getToasts().length, 0);

  const id = toast.success("已复制猫咖号");
  assert.ok(id);
  assert.equal(getToasts().length, 1);
  assert.equal(getToasts()[0].tone, "success");
  assert.equal(getToasts()[0].durationMs, 2800);
  assert.equal(getToasts()[0].count, 1);

  toast.dismiss(id);
  assert.equal(getToasts().length, 0);

  toast.error("同步失败", { id: "sync-err" });
  assert.equal(getToasts().length, 1);
  assert.equal(getToasts()[0].durationMs, 5500);
  toast.dismiss("sync-err");
  assert.equal(getToasts().length, 0);
});

test("toast store deduplicates by key/id and bumps count + seq", () => {
  resetToastsForTest();
  const id1 = toast.success("已复制猫咖号");
  const seq1 = getToasts()[0].seq;
  const id2 = toast.success("已复制猫咖号");
  assert.equal(id1, id2);
  assert.equal(getToasts().length, 1);
  assert.equal(getToasts()[0].count, 2);
  assert.ok(getToasts()[0].seq > seq1);

  toast.info("正在保存…", { id: "save-work", durationMs: 0 });
  toast.success("已存为作品", {
    id: "save-work",
    action: { label: "查看", onClick: () => {} },
  });
  const saved = getToasts().find((t) => t.key === "save-work");
  assert.ok(saved);
  assert.equal(saved.tone, "success");
  assert.equal(saved.title, "已存为作品");
  assert.equal(saved.durationMs, 6000);
  assert.equal(saved.action?.label, "查看");
});

test("toast top-pill stacking replaces plain ephemeral confirmations and caps at 2", () => {
  resetToastsForTest();
  toast.success("第一条短提示");
  toast.info("第二条短提示");
  assert.deepEqual(getToasts().map((t) => t.title), ["第二条短提示"]);

  toast.error("错误 A");
  assert.deepEqual(getToasts().map((t) => t.title), ["第二条短提示", "错误 A"]);

  toast.info("已归档", { action: { label: "撤销", onClick: () => {} } });
  assert.deepEqual(getToasts().map((t) => t.title), ["错误 A", "已归档"]);
});

test("toast subscriptions fire on show and dismiss and stop after unsubscribe", () => {
  resetToastsForTest();
  const snapshots: ToastItem[][] = [];
  const unsub = subscribeToasts((items) => snapshots.push(items));
  toast.warning("注意");
  toast.dismiss();
  unsub();
  toast.info("退订后不再通知");
  assert.equal(snapshots.length, 2);
  assert.equal(snapshots[0].length, 1);
  assert.equal(snapshots[1].length, 0);
  resetToastsForTest();
});

test("global toast guard: no legacy fractured toast overlays or top in-flow notice banners", () => {
  const retiredFiles = [
    "components/ExternalLinkToast.tsx",
    "components/ExternalLinkToast.css",
  ];
  for (const rel of retiredFiles) {
    assert.equal(fs.existsSync(path.join(WEB_SRC, rel)), false, `${rel} should be removed`);
  }

  const forbiddenPatterns: Array<[string, RegExp]> = [
    ["components/FriendsView.tsx", /friends-notice/],
    ["components/accounts/PlatformAccountsWorkspace.tsx", /acct-banner/],
    ["components/accounts/APIProviderWorkspace.tsx", /acct-banner/],
    ["components/StorageSettingsTab.tsx", /storage-toast/],
    ["components/PluginsSettingsTab.tsx", /PluginsNoticeBar|plg-notice/],
    ["components/SidebarParts.tsx", /SidebarArchiveToast|TopicContextToast|archive-toast/],
    ["components/mobile/MobileRelayApp.tsx", /className="m-toast"/],
    ["ui/FileContextMenu.tsx", /file-ctx-toast/],
    ["ui/TopicContextMenu.tsx", /TopicContextToast|topic-ctx-toast/],
    ["ui/SaveWork.tsx", /file-ctx-toast|save-work-notice/],
  ];

  for (const [rel, re] of forbiddenPatterns) {
    const content = fs.readFileSync(path.join(WEB_SRC, rel), "utf8");
    assert.equal(re.test(content), false, `${rel} still contains legacy toast/banner pattern ${re}`);
  }
});

test("dismiss by key replaces a below-topbar toast without counting earlier actions", () => {
  resetToastsForTest();
  const id = "pin-toggle";
  toast.success("Pinned", { id, placement: "below-topbar" });
  toast.dismiss(id);
  toast.success("Unpinned", { id, placement: "below-topbar" });
  assert.deepEqual(getToasts().map(t => [t.placement, t.count]), [["below-topbar", 1]]);
  resetToastsForTest();
});
