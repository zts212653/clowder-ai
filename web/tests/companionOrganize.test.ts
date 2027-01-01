import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement, type ReactElement } from "react";
import { createRoot } from "react-dom/client";
import type { CompanionMemory, CompanionOrganizeRun, CompanionSnapshot } from "../src/lib/api/systemTypes.ts";
import { buildCompanionSidebarStatus, buildCompanionSidebarTooltip } from "../src/lib/companionDisplay.ts";
import { describeOrganizeRun, placeOrganizeRuns } from "../src/lib/companionOrganize.ts";
import type { TimelineItem } from "../src/lib/messagePresentation.ts";
import { createMinimalReactDom, makeAgent, withViteSSR } from "./_helpers.ts";

const at = (hhmm: string) => `2027-01-01T${hhmm}:00Z`;
const message = (id: string, hhmm: string) =>
  ({ kind: "message", message: { id, createdAt: at(hhmm) } }) as TimelineItem;
const runs = ["08:00", "09:30", "10:30", "12:00", "13:00"].map((t) => ({ at: at(t) }));
const layout = (items: TimelineItem[], hasOlder: boolean) =>
  [...placeOrganizeRuns(items, runs, hasOlder)].map(([slot, batch]) => [slot, batch.map((r) => r.at.slice(11, 16))]);

test("organize runs fall between the messages they ran between, and trail the last one as one batch", () => {
  const items = [
    message("a", "09:00"),
    { kind: "dm_group", id: "dm", messages: [{ id: "b", createdAt: at("10:00") }] } as unknown as TimelineItem,
    message("c", "11:00"),
  ];
  assert.deepEqual(layout(items, false), [[-1, ["08:00"]], [0, ["09:30"]], [1, ["10:30"]], [2, ["12:00", "13:00"]]]);
  // Older messages are still on the server, so the first batch waits for them.
  assert.deepEqual(layout(items, true).map(([slot]) => slot), [0, 1, 2]);
  assert.deepEqual(layout([], false), [[-1, ["08:00", "09:30", "10:30", "12:00", "13:00"]]]);
});

test("organize run wording names what changed and never links a deleted memory", () => {
  const titles = new Map([["projects", "近期项目与看法"]]);
  const agents = new Map([["codex", "砚砚"]]);
  const run = { at: at("08:00"), memoryIds: ["projects", "gone"], profileIds: ["codex"], loopsAdded: 1, loopsClosed: 2 };
  assert.deepEqual(describeOrganizeRun(run, titles, agents, "zh-CN"), {
    names: [
      { key: "projects", label: "近期项目与看法", memoryId: "projects" },
      { key: "gone", label: "已删除的记忆" },
      { key: "profile:codex", label: "砚砚的画像" },
    ],
    extras: ["新增 1 条挂念", "了结 2 条挂念"],
  });
  assert.deepEqual(describeOrganizeRun(run, titles, agents, "en").extras, ["added 1 follow-up", "closed 2 follow-ups"]);
  assert.deepEqual(describeOrganizeRun({ at: at("08:00") }, titles, agents, "zh-CN"), { names: [], extras: [] });
});

test("the companion card stays quiet unless something is going on", () => {
  assert.equal(buildCompanionSidebarStatus({ isEn: false }), "");
  assert.equal(buildCompanionSidebarTooltip({ displayName: "斑斑", statusText: "", isEn: false }), "伙伴\n常驻主猫：斑斑");
  assert.equal(buildCompanionSidebarStatus({ organizing: true, working: true, isEn: false }), "正在整理记忆");
});

type Node = { childNodes: Node[]; nodeValue?: string } & Record<string, unknown>;
const textOf = (n: Node): string => n.nodeValue ?? ((n.textContent as string) || n.childNodes.map(textOf).join(""));
const propsOf = (n: Node) => (n[Object.keys(n).find((k) => k.startsWith("__reactProps$")) ?? ""] ?? {}) as Record<string, never>;
const findNode = (n: Node, match: (n: Node) => boolean): Node | undefined => {
  if (match(n)) return n;
  for (const child of n.childNodes) {
    const hit = findNode(child, match);
    if (hit) return hit;
  }
  return undefined;
};

test("companion chat: a missed record is read again, and a jump never drops an unsaved memory draft", async () => {
  const dom = createMinimalReactDom();
  const createElementNode = dom.doc.createElement as (tag: string) => Node;
  dom.doc.createElement = (tag: string) =>
    Object.assign(createElementNode(tag), { setAttribute() {}, removeAttribute() {}, scrollIntoView() {} });
  dom.doc.createElementNS = (_ns: string, tag: string) => (dom.doc.createElement as (tag: string) => Node)(tag);
  const restore = dom.install();
  const mount = () => {
    const container = (dom.doc.createElement as (tag: string) => Node)("div");
    const root = createRoot(container as unknown as Element);
    return { container, root, render: (el: ReactElement) => act(async () => root.render(el)) };
  };
  const memory = (id: string, title: string) =>
    ({ id, title, content: `${title}正文`, prompt: "", maxChars: 200, version: 1, autoUpdate: true, sources: [], visibleAgents: ["*"], syncCli: false }) as unknown as CompanionMemory;
  const snapshot = (organizing: boolean): CompanionSnapshot =>
    ({ organizing, loops: [], captures: [], config: { mainAgentId: "cat", lastOrganizedAt: organizing ? "" : at("08:00") },
      memories: [memory("a", "甲"), memory("b", "乙")] }) as unknown as CompanionSnapshot;

  try {
    await withViteSSR(async (vite) => {
      const { api } = await vite.ssrLoadModule("/src/lib/api.ts");
      const { useCompanionOrganizeRuns } = await vite.ssrLoadModule("/src/components/chat/useCompanionOrganizeRuns.ts");
      let online = false;
      let reads = 0;
      api.listCompanionOrganizeRuns = async () => {
        reads += 1;
        if (!online) throw new Error("offline");
        return { runs: [{ at: at("08:00") }] };
      };
      let state = { runs: [] as CompanionOrganizeRun[], live: false };
      const Probe = (p: { snapshot: CompanionSnapshot }) => {
        state = useCompanionOrganizeRuns(p.snapshot);
        return null;
      };
      const chat = mount();
      await chat.render(createElement(Probe, { snapshot: snapshot(true) }));
      assert.equal(state.live, true);
      await chat.render(createElement(Probe, { snapshot: snapshot(false) }));
      assert.deepEqual([state.live, state.runs.length, reads], [false, 0, 1]);
      online = true; // the reconnect brings an equal snapshot
      await chat.render(createElement(Probe, { snapshot: snapshot(false) }));
      assert.deepEqual([state.live, state.runs.length, reads], [false, 1, 2]);
      await chat.render(createElement(Probe, { snapshot: snapshot(false) }));
      assert.equal(reads, 2);
      await act(async () => chat.root.unmount());

      const { CompanionPanel } = await vite.ssrLoadModule("/src/components/CompanionPanel.tsx");
      const pane = mount();
      const snap = snapshot(false);
      let focus: string | null = null;
      const jump = async (id: string | null) => {
        focus = id;
        await pane.render(createElement(CompanionPanel, {
          snapshot: snap, agents: [makeAgent({ id: "cat" })], focusMemoryId: focus, onOrganizeNow: async () => {},
          onSnapshotChange: () => {}, onFocusMemoryHandled: () => { focus = null; },
        }));
        if (focus === null && id !== null) await jump(null);
      };
      const draft = () => String(propsOf(findNode(pane.container, (n) => n.nodeName === "TEXTAREA")!).value);
      const button = (label: string) => findNode(pane.container, (n) => n.nodeName === "BUTTON" && textOf(n) === label);
      const press = (label: string) => act(async () => (propsOf(button(label)!).onClick as () => void)());
      await jump("a");
      const area = findNode(pane.container, (n) => n.nodeName === "TEXTAREA")!;
      await act(async () => (propsOf(area).onChange as (e: unknown) => void)({ target: { value: "没保存的草稿" } }));
      await jump("b");
      assert.equal(draft(), "没保存的草稿");
      await press("留在本页");
      assert.equal(focus, null);
      await jump(null);
      assert.deepEqual([draft(), button("留在本页")], ["没保存的草稿", undefined]);
      await jump("b");
      await press("放弃草稿并离开");
      assert.equal(draft(), "乙正文");
      await act(async () => pane.root.unmount());
    });
  } finally {
    restore();
  }
});
