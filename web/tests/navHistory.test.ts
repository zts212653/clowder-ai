import assert from "node:assert/strict";
import test, { beforeEach } from "node:test";
import { forgetPlaces, forgetSentDraft, notePlace, resetPlaces, stepPlace, visitPlace, type NavPlace } from "../src/lib/navHistory.ts";
import { installNavInput } from "../src/lib/navInput.ts";

const place = (view: string, id: string | null = null, rest: Partial<NavPlace> = {}): NavPlace => ({ view, id, ...rest });
const topic = (id: string) => place("topic", id);
const names = (step: -1 | 1) => {
  const out: string[] = [];
  for (let p = stepPlace(step); p; p = stepPlace(step)) out.push(p.id ?? p.view);
  return out;
};

beforeEach(resetPlaces);

test("back and forward walk the places and stop at both ends", () => {
  for (const p of [topic("a"), place("library"), topic("b")]) visitPlace(p);
  assert.deepEqual(names(-1), ["library", "a"]);
  assert.deepEqual(names(1), ["library", "b"]);
});

test("arriving after a step adds nothing; going elsewhere drops what was ahead", () => {
  for (const id of ["a", "b", "c"]) visitPlace(topic(id));
  visitPlace(stepPlace(-1)!);
  assert.equal(stepPlace(1)?.id, "c");
  stepPlace(-1);
  visitPlace(topic("d"));
  assert.equal(stepPlace(1), null);
  assert.deepEqual(names(-1), ["b", "a"]);
});

test("a tab or version is remembered on the place without becoming a step", () => {
  visitPlace(topic("a"));
  visitPlace(place("friends", null, { tab: "chats" }));
  visitPlace(place("friends", "chat", { tab: "chats" }));
  visitPlace(place("friends", "chat", { tab: "plaza" }));
  visitPlace(topic("b"));
  assert.deepEqual(stepPlace(-1), place("friends", "chat", { tab: "plaza" }));
  assert.equal(stepPlace(-1)?.id, "a");
});

test("deleted topics are skipped and leave no repeated stop", () => {
  for (const id of ["a", "gone", "a", "b"]) visitPlace(topic(id));
  forgetPlaces((p) => p.id === "gone");
  assert.deepEqual(names(-1), ["a"]);
  assert.deepEqual(names(1), ["b"]);

  forgetPlaces((p) => p.id === "b");
  visitPlace(topic("c"));
  assert.deepEqual(names(-1), ["a"]);
});

test("repeats left by a deletion keep the tab last seen there", () => {
  for (const p of [place("library", null, { tab: "mcp" }), topic("gone"), place("library", null, { tab: "skills" }), topic("a")]) {
    visitPlace(p);
  }
  forgetPlaces((p) => p.id === "gone");
  assert.equal(stepPlace(-1)?.tab, "skills");
  assert.equal(stepPlace(-1), null);
});

test("what a page notes stays with its own place and survives leaving", () => {
  visitPlace(place("new"));
  notePlace("new", { projectId: "b" });
  visitPlace(place("works"));
  notePlace("new", { projectId: "late" });
  assert.deepEqual(stepPlace(1), null);
  assert.equal(stepPlace(-1)?.projectId, "b");
  assert.equal(stepPlace(1)?.projectId, undefined);
});

test("a sent draft is forgotten, but not the new one opened meanwhile", () => {
  for (const p of [topic("a"), place("new"), place("works"), place("new")]) visitPlace(p);
  forgetSentDraft(undefined, false);
  assert.deepEqual(names(-1), ["works", "a"]);
  assert.deepEqual(names(1), ["works", "new"]);
  forgetSentDraft(undefined, true);
  visitPlace(topic("sent"));
  assert.deepEqual(names(-1), ["works", "a"]);
});

test("only the latest 50 places are kept", () => {
  for (let i = 0; i < 60; i++) visitPlace(topic(String(i)));
  const back = names(-1);
  assert.equal(back.length, 49);
  assert.equal(back.at(-1), "10");
});

class FakeLayer extends EventTarget {
  contains = () => false;
}

function setup(t: test.TestContext, layer: () => FakeLayer | null) {
  const win = new EventTarget();
  const doc = {
    activeElement: null,
    querySelectorAll: (selector: string) => (layer() && !selector.startsWith("dialog") ? [layer()] : []),
  };
  class KeyEvent extends Event {
    key: string;
    constructor(type: string, init: EventInit & { key: string }) {
      super(type, init);
      this.key = init.key;
    }
  }
  const globals = { window: win, document: doc, KeyboardEvent: KeyEvent, HTMLDialogElement: class {} };
  for (const [name, value] of Object.entries(globals)) {
    const old = Object.getOwnPropertyDescriptor(globalThis, name);
    Object.defineProperty(globalThis, name, { value, configurable: true });
    t.after(() => (old ? Object.defineProperty(globalThis, name, old) : Reflect.deleteProperty(globalThis, name)));
  }
  const steps: number[] = [];
  const uninstall = installNavInput((step) => steps.push(step));
  const send = (type: string, init: object) => {
    const event = Object.assign(new Event(type, { cancelable: true }), init);
    win.dispatchEvent(event);
    return event;
  };
  /** Like a browser: a cancelled pointerdown means no mouse events follow. */
  const click = (button: number) => {
    const press = send("pointerdown", { button });
    return press.defaultPrevented ? [] : ["mousedown", "mouseup", "auxclick"].map((type) => send(type, { button }));
  };
  return { win, steps, send, click, uninstall };
}

test("side buttons step once per click and never reach the browser's own history", (t) => {
  const { steps, click, uninstall } = setup(t, () => null);
  assert.deepEqual([3, 4, 1].map((button) => click(button).map((e) => e.defaultPrevented)), [
    [true, true, true],
    [true, true, true],
    [false, false, false],
  ]);
  assert.deepEqual(steps, [-1, 1]);
  uninstall();
  click(3);
  assert.deepEqual(steps, [-1, 1]);
});

test("Cmd/Ctrl + brackets step, but stay with the terminal and other shortcuts", (t) => {
  const { steps, send } = setup(t, () => null);
  send("keydown", { key: "[", metaKey: true });
  send("keydown", { key: "]", ctrlKey: true });
  send("keydown", { key: "[" });
  send("keydown", { key: "[", metaKey: true, shiftKey: true });
  send("keydown", { key: "[", metaKey: true, repeat: true });
  const input = { closest: (selector: string) => (selector === ".xterm" ? input : null) };
  const inTerminal = Object.assign(new Event("keydown", { cancelable: true }), { key: "[", ctrlKey: true });
  Object.defineProperty(inTerminal, "target", { value: input });
  window.dispatchEvent(inTerminal);
  assert.equal(inTerminal.defaultPrevented, false);
  assert.deepEqual(steps, [-1, 1]);
});

test("with a layer over the page, Back sends it Escape once and Forward does nothing", (t) => {
  let layer: FakeLayer | null = new FakeLayer();
  const keys: string[] = [];
  layer.addEventListener("keydown", (e) => {
    keys.push((e as KeyboardEvent).key);
    layer = null;
  });
  const { win, steps, click } = setup(t, () => layer);
  let outsidePresses = 0;
  win.addEventListener("pointerdown", () => outsidePresses++);

  click(4);
  assert.deepEqual([keys, steps, outsidePresses], [[], [], 0]);
  click(3);
  assert.deepEqual([keys, steps, outsidePresses], [["Escape"], [], 0]);
  click(3);
  assert.deepEqual([keys, steps, outsidePresses], [["Escape"], [-1], 1]);
});
