import assert from "node:assert/strict";
import test from "node:test";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import type { Agent, Approval, ApprovalOption } from "../src/lib/api.ts";
import {
  approvalWorks, appendReplacementRequest, hasPinnedWork,
  buildDecisionSkipSubmission,
  classifyApprovalState,
  resolveDecisionForm,
} from "../src/lib/approvalCard.ts";

const TEST_OPTIONS: ApprovalOption[] = [
  { id: "opt-1", label: "方案 A（推荐）", recommended: true },
  { id: "opt-2", label: "方案 B" },
];

function makeDecisionApproval(overrides: Partial<Approval> = {}): Approval {
  return {
    id: "apr-dec-1",
    topicId: "t-1",
    topicTitle: "拍板测试",
    agentId: "pi-pm",
    agentName: "Pi PM",
    kind: "decision",
    actionType: "decision.choice",
    actionLabel: "方案拍板",
    title: "首版方案确认",
    summary: "请选择首版推进路线",
    options: TEST_OPTIONS,
    allowNote: true,
    status: "pending",
    execStatus: "none",
    wakePolicy: "always",
    createdAt: "2026-12-19T08:00:00Z",
    updatedAt: "2026-12-19T08:00:00Z",
    ...overrides,
  };
}

function makeActionApproval(overrides: Partial<Approval> = {}): Approval {
  return {
    id: "apr-act-1",
    topicId: "t-1",
    topicTitle: "审批测试",
    agentId: "pi-pm",
    agentName: "Pi PM",
    kind: "action",
    actionType: "schedule.create",
    actionLabel: "定时任务",
    title: "新建每日巡检",
    allowNote: true,
    status: "rejected",
    decisionReason: "暂不需要",
    execStatus: "none",
    wakePolicy: "on_reject",
    createdAt: "2026-12-19T08:00:00Z",
    updatedAt: "2026-12-19T08:01:00Z",
    ...overrides,
  };
}

const TEST_AGENTS: Agent[] = [
  {
    id: "pi-pm",
    name: "Pi PM",
    displayName: "Pi PM",
    adapter: "pi",
    model: "gemini-4-neon",
    available: true,
  },
];

test("decision drafts follow the choice, clear selection, or skip independently", () => {
  const form = (pickedOptId: string, customNote: string, allowNote = true) =>
    resolveDecisionForm({ options: TEST_OPTIONS, pickedOptId, customNote, allowNote });
  assert.equal(form("", "  ").canSubmit, false);
  const choice = { decision: "choose", option: "opt-1" };
  assert.deepEqual(form("opt-1", " ").submission, choice);
  assert.deepEqual(form("opt-1", "draft", false).submission, choice);
  assert.deepEqual(form("opt-1", " draft ").submission, { ...choice, reason: "draft" });
  assert.deepEqual(form("", " draft ").submission, { decision: "reject", reason: "draft" });
  assert.deepEqual(buildDecisionSkipSubmission(), { decision: "reject", reason: "" });
  for (const id of ["", "opt-2"]) {
    const limit = "🐱".repeat(500);
    assert.equal(form(id, " " + limit + " ").submission?.reason, limit);
    assert.equal(form(id, limit + "文").submission, null);
  }
});

test("classifyApprovalState distinguishes all 6 approval and decision states", () => {
  assert.equal(classifyApprovalState(makeDecisionApproval({ status: "pending" })), "pending");
  assert.equal(classifyApprovalState(makeDecisionApproval({ status: "approved" })), "approved");
  assert.equal(classifyApprovalState(makeDecisionApproval({ status: "canceled" })), "canceled");
  assert.equal(
    classifyApprovalState(makeDecisionApproval({ status: "rejected", decisionReason: " 改方案 C " })),
    "custom_reply",
  );
  assert.equal(
    classifyApprovalState(makeDecisionApproval({ status: "rejected", decisionReason: "   " })),
    "skipped",
  );
  assert.equal(classifyApprovalState(makeActionApproval({ status: "rejected" })), "rejected");
});

test("InlineApprovalCard renders inline custom row, skip/submit footer, and settled states", async () => {
  const vite = await createServer({
    configFile: false,
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
    esbuild: { jsx: "automatic" },
  });
  try {
    const { InlineApprovalCard } = await vite.ssrLoadModule("/src/components/InlineApprovalCard.tsx");

    // Pending decision card with allowNote=true.
    const pendingHtml = renderToStaticMarkup(
      createElement(InlineApprovalCard, {
        approval: makeDecisionApproval(),
        agents: TEST_AGENTS,
        onResolve: async () => {},
      }),
    );
    assert.match(pendingHtml, /<textarea/);
    assert.doesNotMatch(pendingHtml, /aria-pressed="true"/);

    // Pending decision card with allowNote=false omits custom row.
    const noNoteHtml = renderToStaticMarkup(
      createElement(InlineApprovalCard, {
        approval: makeDecisionApproval({ allowNote: false }),
        agents: TEST_AGENTS,
        onResolve: async () => {},
      }),
    );
    assert.doesNotMatch(noNoteHtml, /<textarea/);
    assert.match(noNoteHtml, /aria-pressed="true"/);

    const { WorkRecovery } = await vite.ssrLoadModule("/src/components/WorkPreviewSurface.tsx");
    const recovery = (onFeedback?: () => void) => renderToStaticMarkup(createElement(WorkRecovery, {
      fallbackRef: { workId: "wk_2", kind: "html", title: "Design", version: 2 },
      onRetry() {}, onReturn() {}, onFeedback,
    }));
    assert.match(recovery(), /Design.*v2.*(锁定|pinned)/s);
    assert.doesNotMatch(recovery(), /is-primary/);
    assert.match(recovery(() => {}), /is-primary/);

    const { ApprovalHistoryWorks } = await vite.ssrLoadModule("/src/components/ApprovalWorks.tsx");
    const history = renderToStaticMarkup(createElement(ApprovalHistoryWorks, {
      approval: makeDecisionApproval({
        status: "approved",
        payloadJson: JSON.stringify({ workRefs: [
          { workId: "wk_2", fileName: "ux.html", kind: "html", version: 2, title: "Design", agentName: "UX" },
          { workId: "wk_3", fileName: "doc.pdf", kind: "doc", version: 1, title: "Notes" },
        ] }),
      }),
      agents: TEST_AGENTS,
    }));
    assert.match(history, /Design.*UX.*v2.*Notes.*v1/s);
    assert.doesNotMatch(history, /undefined/);

    const attached = renderToStaticMarkup(createElement(InlineApprovalCard, {
      approval: makeDecisionApproval({ payloadJson: JSON.stringify({
        workRefs: [{ workId: "wk_1", kind: "html", version: 3, title: "Preview" }],
      }) }),
      agents: TEST_AGENTS,
      onResolve: async () => {},
    }));
    assert.match(attached, /inline-apr-summary.*Preview.*v3.*inline-apr-opt/s);

    const settled = renderToStaticMarkup(createElement(InlineApprovalCard, {
      approval: makeDecisionApproval({
        status: "approved", chosenOption: TEST_OPTIONS[1].label, decisionReason: "保留草稿",
      }),
      agents: TEST_AGENTS,
      onResolve: async () => {},
    }));
    assert.match(settled, /aria-pressed="true"/);
    assert.match(settled, /保留草稿/);

    // Settled custom reply vs skipped vs rejected action.
    const customReplyHtml = renderToStaticMarkup(
      createElement(InlineApprovalCard, {
        approval: makeDecisionApproval({
          status: "rejected",
          chosenOption: "",
          decisionReason: "改成第三种方案",
        }),
        agents: TEST_AGENTS,
        onResolve: async () => {},
      }),
    );
    assert.match(customReplyHtml, /已回复/);
    assert.match(customReplyHtml, /自定义回复/);
    assert.match(customReplyHtml, /改成第三种方案/);
    assert.doesNotMatch(customReplyHtml, /inline-apr-opt is-picked/);

    const skippedHtml = renderToStaticMarkup(
      createElement(InlineApprovalCard, {
        approval: makeDecisionApproval({ status: "rejected", chosenOption: "", decisionReason: "" }),
        agents: TEST_AGENTS,
        onResolve: async () => {},
      }),
    );
    assert.match(skippedHtml, /已跳过/);
    assert.doesNotMatch(skippedHtml, /inline-apr-opt is-picked|自定义回复|已拒绝/);

    const rejectedActionHtml = renderToStaticMarkup(
      createElement(InlineApprovalCard, {
        approval: makeActionApproval({
          preview: [
            { label: "触发周期", value: "0 9 * * * (Asia/Shanghai)", mono: true },
            { label: "工作目录", value: "/workspace/repo-a\n/workspace/repo-b", mono: true },
          ],
        }),
        agents: TEST_AGENTS,
        onResolve: async () => {},
      }),
    );
    assert.match(rejectedActionHtml, /已拒绝/);
    assert.match(rejectedActionHtml, /理由：暂不需要/);
    assert.match(rejectedActionHtml, /工作目录/);
    assert.match(rejectedActionHtml, /\/workspace\/repo-a\n\/workspace\/repo-b/);
    assert.doesNotMatch(rejectedActionHtml, /已回复|已跳过/);

    const failedActionHtml = renderToStaticMarkup(
      createElement(InlineApprovalCard, {
        approval: makeActionApproval({
          status: "approved",
          decisionReason: "",
          execStatus: "failed",
          execError: '未注册的 actionType "nope.nope"，服务端未执行',
        }),
        agents: TEST_AGENTS,
        onResolve: async () => {},
      }),
    );
    assert.match(failedActionHtml, /inline-apr-chip is-failed/);
    assert.match(failedActionHtml, /已批准 · 执行失败/);
    assert.match(failedActionHtml, /执行失败：未注册的 actionType/);

    const failedActionNoErrHtml = renderToStaticMarkup(
      createElement(InlineApprovalCard, {
        approval: makeActionApproval({
          status: "approved",
          decisionReason: "",
          execStatus: "failed",
          execError: "",
        }),
        agents: TEST_AGENTS,
        onResolve: async () => {},
      }),
    );
    assert.match(failedActionNoErrHtml, /inline-apr-settled-err">执行失败</);
  } finally {
    await vite.close();
  }
});

test("decision materials preserve pinned order and tolerate old cards", () => {
  const workRefs = ["b", "a"].map(workId => ({ workId, title: workId, kind: "html", version: 2 }));
  const payloadJson = JSON.stringify({ workRefs });
  assert.deepEqual(approvalWorks(makeDecisionApproval({ payloadJson })), workRefs);
  assert.deepEqual(approvalWorks(makeActionApproval({ payloadJson })), []);
  for (const payloadJson of ["", "{}", "{", '{"workRefs":[null,{}]}']) {
    assert.deepEqual(approvalWorks(makeDecisionApproval({ payloadJson })), []);
  }
});

test("missing pins never select a newer or republished work", () => {
  const ref = { workId: "wk_1", version: 1 };
  const versions = [{ version: 2 }, { version: 1 }];
  assert.ok(hasPinnedWork({ id: "wk_1", versions }, ref));
  assert.ok(!hasPinnedWork({ id: "wk_1", versions: versions.slice(0, 1) }, ref));
  assert.ok(!hasPinnedWork({ id: "wk_2", versions }, ref));
  const draft = appendReplacementRequest("draft", "UX v1");
  assert.equal(draft, "draft\nUX v1");
  assert.equal(appendReplacementRequest(draft, "UX v1"), draft);
});
