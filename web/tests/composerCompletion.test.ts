import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import {
  applyCompletionReplacement,
  detectCompletionTrigger,
  filterAndRankMentions,
} from "../src/lib/composerCompletion.ts";
import { installImeKeyGate, isImeComposing } from "../src/lib/ime.ts";
import { createMinimalReactDom, makeAgent, withViteSSR } from "./_helpers.ts";

test("completion ignores URL paths, queries and fragments", () => {
  for (const text of ["HTTPS://a.test/@cla", "hTtP://a.test/?q=@all", "https://a/中文#ide"]) {
    assert.equal(detectCompletionTrigger(text, text.length), null);
    const next = text + " @cla";
    assert.equal(detectCompletionTrigger(next, next.length)?.query, "cla");
  }
});

test("detectCompletionTrigger: basic @ mention at end and middle of text", () => {
  const end = detectCompletionTrigger("@cla", 4);
  assert.deepEqual(end, {
    kind: "mention",
    start: 0,
    end: 4,
    query: "cla",
    tail: "",
    needsLeadingSpace: false,
  });

  const mid = detectCompletionTrigger("@cla 帮我看看这个 bug", 4);
  assert.deepEqual(mid, {
    kind: "mention",
    start: 0,
    end: 4,
    query: "cla",
    tail: "",
    needsLeadingSpace: false,
  });

  // Caret moved away from trailing @ does not keep stale trigger open
  const away = detectCompletionTrigger("先改前面 @cla", 2);
  assert.equal(away, null);
});

test("detectCompletionTrigger: caret inside token captures tail without eating Chinese text", () => {
  const insideAscii = detectCompletionTrigger("@c" + "la 帮我看看", 2);
  assert.equal(insideAscii?.query, "c");
  assert.equal(insideAscii?.tail, "la");

  const beforeChinese = detectCompletionTrigger("@cla帮我看看", 4);
  assert.equal(beforeChinese?.query, "cla");
  assert.equal(beforeChinese?.tail, "");

  const beforeEnglish = detectCompletionTrigger("@fix bug", 1);
  assert.equal(beforeEnglish?.query, "");
  assert.equal(beforeEnglish?.tail, "fix");
});

test("detectCompletionTrigger: respects boundaries, emails, code spans, and CJK prefix", () => {
  // Emails and identifiers must not trigger
  assert.equal(detectCompletionTrigger("user@gmail", 10), null);
  assert.equal(detectCompletionTrigger("v2.0@test", 9), null);
  assert.equal(detectCompletionTrigger("@@cla", 5), null);
  assert.equal(detectCompletionTrigger("https://example.com#sec", 23), null);
  assert.equal(detectCompletionTrigger("## heading", 2), null);

  // Code spans must not trigger, closed code spans may trigger after
  assert.equal(detectCompletionTrigger("`foo @cla", 9), null);
  assert.equal(detectCompletionTrigger("```\n@cla", 8), null);
  assert.equal(detectCompletionTrigger("`foo` @cla", 10)?.query, "cla");
  assert.equal(detectCompletionTrigger("```\ncode\n```\n@cla", 17)?.query, "cla");

  // Non-collapsed selection does not trigger
  assert.equal(detectCompletionTrigger("@cla", 1, 4), null);

  // Punctuation boundary allowed without extra leading space
  const afterPunct = detectCompletionTrigger("请看（@cla", 7);
  assert.equal(afterPunct?.query, "cla");
  assert.equal(afterPunct?.needsLeadingSpace, false);

  // CJK prefix allowed with needsLeadingSpace=true
  const afterCjk = detectCompletionTrigger("请问@cla", 6);
  assert.equal(afterCjk?.query, "cla");
  assert.equal(afterCjk?.needsLeadingSpace, true);
});

test("applyCompletionReplacement: replaces cleanly without leaving residual query or double spaces", () => {
  // Simple end completion
  const t1 = detectCompletionTrigger("@cla", 4)!;
  assert.deepEqual(applyCompletionReplacement("@cla", t1, "@Claude", ["Claude"]), {
    text: "@Claude ",
    caret: 8,
  });

  // Caret in middle of `@c|la` consumes `la` so `@Claude la` never happens
  const t2 = detectCompletionTrigger("@cla 帮我看看", 2)!;
  assert.deepEqual(applyCompletionReplacement("@cla 帮我看看", t2, "@Claude", ["Claude"]), {
    text: "@Claude 帮我看看",
    caret: 8,
  });

  // Caret right after `@` in `@|cla` consumes `cla` when prefix matches candidate
  const t3 = detectCompletionTrigger("@cla", 1)!;
  assert.deepEqual(applyCompletionReplacement("@cla", t3, "@Claude", ["Claude"]), {
    text: "@Claude ",
    caret: 8,
  });

  // Caret right after `@` in `@|fix bug` preserves unrelated word `fix`
  const t4 = detectCompletionTrigger("@fix bug", 1)!;
  assert.deepEqual(applyCompletionReplacement("@fix bug", t4, "@Claude", ["Claude"]), {
    text: "@Claude fix bug",
    caret: 8,
  });

  // Inserting before Chinese text without space inserts one space
  const t5 = detectCompletionTrigger("@cla帮我看看", 4)!;
  assert.deepEqual(applyCompletionReplacement("@cla帮我看看", t5, "@Claude", ["Claude"]), {
    text: "@Claude 帮我看看",
    caret: 8,
  });

  // Inserting directly after CJK text adds leading space for backend parser compatibility
  const t6 = detectCompletionTrigger("请问@cla", 6)!;
  assert.deepEqual(applyCompletionReplacement("请问@cla", t6, "@Claude", ["Claude"]), {
    text: "请问 @Claude ",
    caret: 11,
  });

  // Existing trailing space is reused instead of doubling
  const t7 = detectCompletionTrigger("@cla 帮我看看", 4)!;
  assert.deepEqual(applyCompletionReplacement("@cla 帮我看看", t7, "@Claude", ["Claude"]), {
    text: "@Claude 帮我看看",
    caret: 8,
  });

  // Hash file path completion in middle of sentence + tail consumption
  const t8 = detectCompletionTrigger("请看 #Comp" + "oser.tsx 这一行", 8)!;
  assert.deepEqual(
    applyCompletionReplacement(
      "请看 #Composer.tsx 这一行",
      t8,
      "`clowder-ai/web/src/components/Composer.tsx`",
      ["Composer.tsx", "web/src/components/Composer.tsx"],
    ),
    {
      text: "请看 `clowder-ai/web/src/components/Composer.tsx` 这一行",
      caret: 48,
    },
  );
});

test("filterAndRankMentions: exact > prefix > substring preserving original order", () => {
  const agents = [
    { id: "1", handle: "my-claude-helper", label: "Helper", aliases: [] },
    { id: "2", handle: "Claude", label: "Claude Opus", aliases: ["cc"] },
    { id: "3", handle: "cla", label: "CLA Bot", aliases: [] },
  ];
  const ranked = filterAndRankMentions(agents, "cla");
  assert.deepEqual(
    ranked.map((x) => x.id),
    ["3", "2", "1"],
  );
});

test("group mentions keep the default target across reorders and reset it for a new query", async (t) => {
  const dom = createMinimalReactDom();
  const restore = dom.install();
  const root = createRoot(dom.container as unknown as Element);
  t.after(async () => {
    await act(async () => root.unmount());
    restore();
  });
  await withViteSSR(async (vite) => {
    const { useComposerCompletion } = (await vite.ssrLoadModule(
      "/src/components/composer/useComposerCompletion.ts",
    )) as typeof import("../src/components/composer/useComposerCompletion.ts");
    let menu!: ReturnType<typeof useComposerCompletion>;
    const a = makeAgent({ id: "group-human:a", name: "Amy" });
    const b = makeAgent({ id: "group-human:b", name: "Ada" });
    const catA = makeAgent({ id: "group-cat:a:1", name: "Amy/Kit", aliases: ["Kit"] });
    const catB = makeAgent({ id: "group-cat:b:2", name: "Ada/Kim", aliases: ["Kim"] });
    function Harness({ text, agents }: { text: string; agents: typeof a[] }) {
      menu = useComposerCompletion({
        variant: "chat", isCatGroup: true, isFocused: true, hasProjects: false,
        draftText: text, draftRef: { current: { text, attachments: [] } },
        selection: { start: text.length, end: text.length }, setSelection() {}, setIsFocused() {},
        availAgents: agents, harnesses: [], works: [], editorRef: { current: null },
        composingRef: { current: false }, onDraftChange() {}, onClearSendError() {},
      });
      return null;
    }
    const selected = async (text: string, agents: typeof a[]) => {
      await act(async () => root.render(React.createElement(Harness, { text, agents })));
      return menu.mentionCandidates[menu.safeActiveIdx]?.id;
    };
    const ab = [a, b, catA, catB];
    const ba = [b, a, catB, catA];
    assert.equal(await selected("@", ab), a.id);
    assert.equal(await selected("@", ba), a.id);
    assert.equal(await selected("@A", ba), b.id);
    assert.equal(await selected("@A", ab), b.id);
    assert.equal(await selected("@Ki", []), undefined);
    assert.equal(await selected("@Ki", ab), catA.id);
    assert.equal(await selected("@Ki", ba), catA.id);
    await act(async () => menu.setActiveIdx(0));
    assert.equal(await selected("@Ki", ab), catB.id);
  });
});

test("isImeComposing: handles native isComposing, keyCode 229, tracked state, and Safari Enter quirk", () => {
  const makeEvt = (key: string, isComposing: boolean, keyCode: number) =>
    ({ key, isComposing, keyCode }) as unknown as KeyboardEvent;

  assert.equal(isImeComposing(makeEvt("Enter", true, 13)), true);
  assert.equal(isImeComposing(makeEvt("Enter", false, 229)), true);
  assert.equal(isImeComposing(makeEvt("Enter", false, 13), true, false), true);
  assert.equal(isImeComposing(makeEvt("Enter", false, 13), false, true), true);
  assert.equal(isImeComposing(makeEvt("ArrowDown", false, 40), false, true), false);
  assert.equal(isImeComposing(makeEvt("Enter", false, 13), false, false), false);
});

test("installImeKeyGate: IME confirm/cancel keys never reach page handlers, real keys and the terminal do", () => {
  const installed: unknown[][] = [];
  installImeKeyGate({ addEventListener: (...args: unknown[]) => { installed.push(args); } } as Pick<Window, "addEventListener">);
  assert.equal(installed.length, 1);
  const [type, gate, capture] = installed[0] as [string, (e: unknown) => void, unknown];
  assert.deepEqual([type, capture], ["keydown", true], "must run at capture, ahead of React");

  // The fake event has no preventDefault: the gate must leave default actions alone.
  const reaches = (key: string, isComposing: boolean, keyCode: number, host = "") => {
    let reached = true;
    const target = { closest: (selector: string) => (selector === host ? {} : null) };
    gate({ key, isComposing, keyCode, target, stopImmediatePropagation: () => { reached = false; } });
    return reached;
  };

  assert.equal(reaches("Enter", false, 229), false, "WebKit: keydown arrives after compositionend");
  assert.equal(reaches("Enter", true, 13), false, "standard: isComposing alone is enough");
  assert.equal(reaches("Escape", false, 229), false, "WebKit: Escape cancels the candidate");
  assert.equal(reaches("Enter", false, 13), true);
  assert.equal(reaches("Escape", false, 27), true);
  assert.equal(reaches("ArrowDown", true, 229), true, "only Enter / Escape are gated");
  assert.equal(reaches("Enter", false, 229, ".xterm"), true, "xterm.js tracks compositions itself");
});
