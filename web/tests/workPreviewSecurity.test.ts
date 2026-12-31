import assert from "node:assert/strict";
import test from "node:test";
import type { CatGroupView, FriendView, Work } from "../src/lib/api.ts";
import { workVersionRawUrl } from "../src/lib/api/works.ts";
import {
  getVideoSaveWorkLimitKind,
  REMOTE_TUNNEL_MAX_VIDEO_BYTES,
} from "../src/lib/fileRef.ts";
import { canSaveSource } from "../src/lib/saveWork.ts";
import { SerialTaskQueue } from "../src/lib/workCardCover.ts";
import {
  resolveWorkFileKind,
  resolveWorkVersionKind,
  workCardHoverOrigin,
  workCardSecondaryLabel,
  workDocPreview,
} from "../src/lib/workFileKind.ts";
import {
  buildWorkPreviewSrcDoc,
  mergeDetectedWideWidth,
  parseWorkPreviewMetrics,
  resolveWorkOpenExternalUrl,
} from "../src/lib/workPreviewFit.ts";
import { resolveWorkLiveSyncState } from "../src/lib/workPreviewSync.ts";
import { makeWorkCenterTab } from "../src/lib/workbenchTabs.ts";
import { buildWorkShareTargets } from "../src/lib/workShare.ts";

test("Harmony HTML previews load only the bundled click helper and keep the sandbox CSP", () => {
  const source = "<!doctype html><p>Trip</p>";
  const doc = buildWorkPreviewSrcDoc(source, "map", "https://clowder.localhost", true);
  assert.match(doc, /<script src="https:\/\/clowder\.localhost\/harmony-preview\.js"><\/script>/);
  assert.match(doc, /connect-src 'none'/);
  assert.doesNotMatch(buildWorkPreviewSrcDoc(source, "map", "https://example.com", true), /harmony-preview\.js/);
  assert.doesNotMatch(buildWorkPreviewSrcDoc(source, "map", "https://clowder.localhost"), /harmony-preview\.js/);
});

const OFFICE = "application/vnd.openxmlformats-officedocument.";

test("work preview CSP sandbox, base tag, metrics frameId guard, and external URL safety (ADR 008)", () => {
  const html = "<!doctype html><html><head><title>Demo</title></head><body><div>Hi</div></body></html>";
  const doc = buildWorkPreviewSrcDoc(html, "frame-1", "http://127.0.0.1:4190");
  assert.match(doc, /Content-Security-Policy/);
  assert.match(doc, /connect-src 'none'/);
  assert.match(doc, /<base href="http:\/\/127\.0\.0\.1:4190\/">/);
  assert.match(doc, /"frame-1"/);

  const withBase = '<html><head><base href="https://example.com/"></head><body></body></html>';
  assert.equal((buildWorkPreviewSrcDoc(withBase, "frame-2", "http://127.0.0.1:4190").match(/<base\b/gi) ?? []).length, 1);

  assert.equal(
    resolveWorkOpenExternalUrl("/api/v1/works/wk_1/versions/1/raw?csp=2", "http://127.0.0.1:4190"),
    "http://127.0.0.1:4190/api/v1/works/wk_1/versions/1/raw?csp=2",
  );
  for (const bad of ["blob:http://localhost/abc", "javascript:alert(1)", ""]) {
    assert.equal(resolveWorkOpenExternalUrl(bad, "http://localhost:4190"), null, bad);
  }

  assert.equal(parseWorkPreviewMetrics(null, "f1"), null);
  assert.equal(parseWorkPreviewMetrics({ __clowderWorkMetrics: true, id: "other", viewportWidth: 680, naturalWidth: 1200 }, "f1"), null);
  assert.equal(parseWorkPreviewMetrics({ __clowderWorkMetrics: true, id: "f1", viewportWidth: -1, naturalWidth: 1200 }, "f1"), null);
  assert.equal(
    parseWorkPreviewMetrics({ __clowderWorkMetrics: true, id: "f1", viewportWidth: 680, naturalWidth: 1220, naturalHeight: 780, overflow: true, squished: false, suggestedWidth: 1244 }, "f1")?.suggestedWidth,
    1244,
  );

  // Sticky wide width avoids oscillation after scaling removes overflow.
  const first = mergeDetectedWideWidth(null, { viewportWidth: 680, naturalWidth: 680, naturalHeight: 900, overflow: false, squished: true, suggestedWidth: 1280 }, false);
  assert.equal(first, 1280);
  assert.equal(
    mergeDetectedWideWidth(first, { viewportWidth: 1280, naturalWidth: 1280, naturalHeight: 740, overflow: false, squished: false, suggestedWidth: null }, true),
    1280,
  );
});

test("work file/version kind blocks active-content spoofing and binary text fallback", () => {
  const binaryCases: Array<[string, string, string]> = [
    ["周报.docx", `${OFFICE}wordprocessingml.document`, "unsupported"],
    ["明细.xlsx", `${OFFICE}spreadsheetml.sheet`, "unsupported"],
    ["资料.zip", "application/zip", "unsupported"],
    ["report.docx", "text/plain", "unsupported"],
    ["报告.pdf", "", "pdf"],
    ["file.txt", "application/pdf", "pdf"],
    ["docs/README.MD", "", "markdown"],
    ["C:\\work\\report.JSON", "", "text"],
    ["README", "text/plain; charset=utf-8", "text"],
    ["README", "", "unsupported"],
  ];
  for (const [name, mime, want] of binaryCases) {
    assert.equal(resolveWorkFileKind(name, mime, false), want, name);
  }
  assert.equal(resolveWorkFileKind("周报.docx", `${OFFICE}wordprocessingml.document`, true), "content_provider");
  assert.equal(resolveWorkFileKind("报告.pdf", "application/pdf", true), "content_provider");

  // Active-content spoofing cannot inherit mutable work.kind === "html".
  for (const [name, mime] of [
    ["evil.xhtml", "application/xhtml+xml"],
    ["evil.xhtml", "text/html"],
    ["feed.xml", "text/xml"],
    ["style.xsl", "application/xslt+xml"],
    ["page.shtml", "text/html"],
    ["vector.svgz", "image/svg+xml"],
    ["board.html", "application/xhtml+xml"],
    ["notes.md", "text/markdown"],
    ["blob.bin", "application/octet-stream"],
  ] as const) {
    assert.equal(resolveWorkVersionKind(name, mime, "html"), "doc", `${name} (${mime})`);
  }
  assert.equal(resolveWorkVersionKind("evil.svg", "image/svg+xml", "html"), "image");
  assert.equal(resolveWorkVersionKind("demo.mp4", "video/mp4", "html"), "media");
  assert.equal(resolveWorkVersionKind("board.html", "text/html; charset=utf-8", "doc"), "html");
  assert.equal(resolveWorkVersionKind("board.htm", "", "image"), "html");
});

test("workDocPreview strips duplicate H1 leads and workCardSecondaryLabel picks incremental metadata", () => {
  const exact = workDocPreview(
    "meta-rsi-v3-spec.md",
    "text/markdown",
    "Meta-RSI v3 架构与落地规范\n一句话定义：人定义为什么进化。",
    "Meta-RSI v3 架构与落地规范",
  );
  assert.deepEqual(exact, { lead: "", body: "一句话定义：人定义为什么进化。", kind: "markdown", ext: "MD" });

  const prefixed = workDocPreview(
    "spec.md",
    "text/markdown",
    "# Meta-RSI v3 架构与落地规范\n正文第一段",
    "Meta-RSI v3 架构与落地规范（终版）",
  );
  assert.equal(prefixed.lead, "");
  assert.equal(prefixed.body, "正文第一段");

  const distinct = workDocPreview("notes.md", "text/markdown", "引言摘要\n正文内容", "年度复盘");
  assert.equal(distinct.lead, "引言摘要");
  assert.equal(distinct.body, "正文内容");

  assert.equal(
    workCardSecondaryLabel({ agentName: "斑斑", projectName: "clowder-ai", kindLabel: "交互页" }),
    "斑斑",
  );
  assert.equal(
    workCardSecondaryLabel({ projectName: "clowder-ai", kindLabel: "交互页" }),
    "clowder-ai",
  );
  assert.equal(workCardSecondaryLabel({ kindLabel: "文档" }), "文档");
  assert.equal(
    workCardHoverOrigin({ projectName: "clowder-ai", topicLabel: "来自「遥测看板」" }),
    "clowder-ai · 来自「遥测看板」",
  );
  assert.equal(workCardHoverOrigin({ projectName: "clowder-ai" }), "clowder-ai");
  assert.equal(workCardHoverOrigin({}), "");
});

test("canSaveSource excludes remote/re-save URLs and video save limits enforce LAN/local/remote caps", () => {
  const origin = "http://localhost:3030";
  for (const src of ["/api/v1/topics/t/file", "data:image/png;base64,AA==", `blob:${origin}/id`]) {
    assert.equal(canSaveSource(src, origin), true, src);
  }
  for (const src of ["https://example.org/test.jpg", "//remote/img", "/api/v1/works/id/versions/1/raw"]) {
    assert.equal(canSaveSource(src, origin), false, src);
  }

  assert.equal(getVideoSaveWorkLimitKind("video", 2 * 1024 * 1024 * 1024, false, false), null);
  assert.equal(getVideoSaveWorkLimitKind("video", 2 * 1024 * 1024 * 1024, false, true), null);
  assert.equal(getVideoSaveWorkLimitKind("video", REMOTE_TUNNEL_MAX_VIDEO_BYTES, true, false), null);
  assert.equal(getVideoSaveWorkLimitKind("video", REMOTE_TUNNEL_MAX_VIDEO_BYTES + 1, true, false), "remote_oversized");
  assert.equal(getVideoSaveWorkLimitKind("image", 2 * 1024 * 1024 * 1024, true, false), null);
});

test("work live sync preserves dirty title draft, offline share respects hub, and gallery download keeps selector", () => {
  const prevWork: Work = {
    id: "wk-1",
    slug: "wk-1",
    title: "初版标题",
    kind: "html",
    latestVersion: 1,
    versions: [{ version: 1 } as never],
    createdAt: "2026-12-20T00:00:00Z",
    updatedAt: "2026-12-20T00:00:00Z",
  };
  const nextWork: Work = {
    ...prevWork,
    title: "服务端更新标题",
    latestVersion: 2,
    versions: [{ version: 2 } as never, { version: 1 } as never],
  };
  const live = resolveWorkLiveSyncState({
    isScopeChange: false,
    prevWork,
    nextWork,
    curSelectedVersion: 1,
    curTitleDraft: "用户正在编辑的标题",
    initialVersion: makeWorkCenterTab(prevWork).version,
  });
  assert.equal(live.nextTitleDraft, "用户正在编辑的标题");
  assert.equal(live.nextSelectedVersion, 2);
  const pinnedTab = resolveWorkLiveSyncState({
    isScopeChange: false, prevWork, nextWork, curSelectedVersion: 1,
    curTitleDraft: prevWork.title, initialVersion: makeWorkCenterTab(prevWork, 1).version,
  });
  assert.equal(pinnedTab.nextSelectedVersion, 1);

  const hist = resolveWorkLiveSyncState({
    isScopeChange: false,
    prevWork: nextWork,
    nextWork: { ...nextWork, latestVersion: 3, versions: [{ version: 3 } as never, { version: 2 } as never, { version: 1 } as never] },
    curSelectedVersion: 1,
    curTitleDraft: nextWork.title,
  });
  assert.equal(hist.nextSelectedVersion, 1);

  // Offline friend without relay hub or direct group must not be marked offlineTolerant.
  const friends: FriendView[] = [
    { deviceId: "dev_b", friendId: "B", fingerprint: "fp", name: "泽丰", lanAddrs: [], manualLanAddrs: [], cats: [], addedAt: "", status: "lan" },
    { deviceId: "dev_c", friendId: "C", fingerprint: "fp", name: "小王", lanAddrs: [], manualLanAddrs: [], cats: [], addedAt: "", status: "offline" },
  ];
  const groups: CatGroupView[] = [
    {
      id: "grp_direct",
      topicId: "tp_1",
      hubUrl: "",
      name: "好友对话",
      epoch: 1,
      lastSyncedSeq: 0,
      myCatIds: [],
      wakePolicy: "friends",
      isDirect: true,
      members: [
        { groupId: "grp_direct", deviceId: "dev_me", displayName: "Me", cats: [], online: true, joinedAt: "" },
        { groupId: "grp_direct", deviceId: "dev_b", displayName: "泽丰", cats: [], online: true, joinedAt: "" },
      ],
      createdAt: "",
      updatedAt: "",
    },
    {
      id: "grp_named_two",
      topicId: "tp_2",
      hubUrl: "",
      name: "项目合作群",
      epoch: 1,
      lastSyncedSeq: 0,
      myCatIds: [],
      wakePolicy: "confirm",
      isDirect: false,
      members: [
        { groupId: "grp_named_two", deviceId: "dev_me", displayName: "Me", cats: [], online: true, joinedAt: "" },
        { groupId: "grp_named_two", deviceId: "dev_b", displayName: "泽丰", cats: [], online: true, joinedAt: "" },
      ],
      createdAt: "",
      updatedAt: "",
    },
  ];
  const lanOnly = buildWorkShareTargets(friends, groups, "dev_me", false);
  assert.equal(lanOnly.friends[0].offlineTolerant, false);
  assert.equal(lanOnly.friends[1].offlineTolerant, false);
  assert.equal(lanOnly.friends[1].subtitle, "offline");
  assert.equal(lanOnly.groups.length, 2);
  assert.equal(lanOnly.groups[0].id, "grp_direct");
  const withDirectGroups = buildWorkShareTargets(friends, groups, "dev_me", true);
  assert.equal(withDirectGroups.friends[1].offlineTolerant, true);
  assert.deepEqual(withDirectGroups.groups.map((g) => g.id), ["grp_named_two"]);

  // Gallery raw/download URL preserves item/archive selector alongside download=1.
  assert.equal(workVersionRawUrl("wk/1", 2, true, { item: 3 }), "/api/v1/works/wk%2F1/versions/2/raw?download=1&item=3");
  assert.equal(workVersionRawUrl("wk/1", 2, true, { bundle: "zip" }), "/api/v1/works/wk%2F1/versions/2/raw?download=1&bundle=zip");
});

test("SerialTaskQueue runs max 1 task and cancels queued or running tasks immediately", async () => {
  const queue = new SerialTaskQueue();
  let active = 0;
  let maxActive = 0;
  const order: string[] = [];

  const t1 = queue.enqueue(
    (ctx) =>
      new Promise<void>((resolve) => {
        active += 1;
        maxActive = Math.max(maxActive, active);
        order.push("t1-start");
        const timer = setTimeout(() => {
          order.push("t1-timeout");
          active -= 1;
          resolve();
        }, 5000);
        ctx.onCancel(() => {
          clearTimeout(timer);
          order.push("t1-cancelled");
          active -= 1;
          resolve();
        });
      }),
  );
  const t2 = queue.enqueue(async () => { order.push("t2-should-not-run"); });
  const t3 = queue.enqueue(async () => {
    active += 1;
    maxActive = Math.max(maxActive, active);
    order.push("t3-start");
    await new Promise((r) => setTimeout(r, 10));
    order.push("t3-end");
    active -= 1;
  });

  t2.cancel();
  const started = Date.now();
  await new Promise((r) => setTimeout(r, 5));
  t1.cancel();
  await Promise.all([t1.promise, t2.promise, t3.promise]);
  assert.ok(Date.now() - started < 1000, "cancel should settle running task immediately");
  assert.equal(maxActive, 1);
  assert.deepEqual(order, ["t1-start", "t1-cancelled", "t3-start", "t3-end"]);
});
