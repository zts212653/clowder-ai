import assert from "node:assert/strict";
import test from "node:test";
import type { Agent, UIStyleSnapshot } from "../src/lib/api/topicsTypes.ts";
import { loadMobileHostAppearance } from "../src/lib/mobileHostAppearance.ts";

const style: UIStyleSnapshot = { style: "minimal", presets: [] };
const agents = [{ id: "m1", avatar: "data:image/png;base64,AA==" }] as Agent[];
const current = () => false;

test("mobile startup uses the relay request budget and downloads avatars only once", async () => {
  for (const members of [agents, []]) {
    const snapshot = { ...style, agents: members };
    let timeout: number | undefined;
    const result = await loadMobileHostAppearance({
      getUIStyle: async (opts) => {
        timeout = opts?.timeoutMs;
        return snapshot;
      },
      listAgents: async () => assert.fail("the snapshot already includes agents"),
    }, current);
    assert.equal(timeout, 25_000);
    assert.equal(result.styleSnap, snapshot);
    assert.equal(result.agents, members);
  }
});

test("missing agents or an unavailable style endpoint use the separate agent list", async () => {
  for (const available of [true, false]) {
    let calls = 0;
    const result = await loadMobileHostAppearance({
      getUIStyle: async () => {
        if (!available) throw new Error("style unavailable");
        return style;
      },
      listAgents: async () => { calls++; return agents; },
    }, current);
    assert.equal(calls, 1);
    assert.equal(result.styleSnap, available ? style : null);
    assert.equal(result.agents, agents);
  }
});

test("switching hosts before the style response prevents a fallback on the new host", async () => {
  let stale = false;
  const request = loadMobileHostAppearance({
    getUIStyle: async () => style,
    listAgents: async () => assert.fail("stale load contacted the new host"),
  }, () => stale);
  stale = true;
  assert.equal((await request).agents, null);
});

test("a failed fallback still reports a connection error when required data is missing", async () => {
  await assert.rejects(loadMobileHostAppearance({
    getUIStyle: async () => style,
    listAgents: async () => { throw new Error("agent list unavailable"); },
  }, current), /agent list unavailable/);
});
