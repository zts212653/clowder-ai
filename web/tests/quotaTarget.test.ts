import assert from "node:assert/strict";
import test from "node:test";
import {
  clearHiddenQuotaTarget, drillUsageDay, openQuotaTrendFlow, openUsageViewFlow,
  resolveQuotaLocateAction, selectUsageTab,
} from "../src/lib/quotaDisplay.ts";

for (const tab of ["topics", "requests"]) {
  test(`manual switch to ${tab} cancels a pending trend before late cards arrive`, () => {
    let target: string | undefined = "account";
    assert.equal(resolveQuotaLocateAction("overview", target, () => false), "none");
    selectUsageTab(tab, target, () => { target = undefined; }, (next) => {
      assert.equal(target, undefined);
      assert.equal(next, tab);
    });
    assert.equal(resolveQuotaLocateAction(tab, target, () => true), "none");
  });
}

test("day drill filters requests and cancels pending location before switching", () => {
  const events: string[] = [];
  drillUsageDay("2026-12-26", day => events.push(day), tab =>
    selectUsageTab(tab, "account", () => events.push("clear"), next => events.push(next)));
  assert.deepEqual(events, ["2026-12-26", "clear", "requests"]);
});

test("missing card cannot carry a target across leaving or sidebar entry", () => {
  const events: string[] = [];
  const clear = () => events.push("clear");
  assert.equal(resolveQuotaLocateAction("overview", "missing", () => false), "none");
  clearHiddenQuotaTarget(true, clear);
  assert.deepEqual(events, []);
  clearHiddenQuotaTarget(false, clear);
  assert.deepEqual(events, ["clear"]);
  openUsageViewFlow(clear, () => events.push("open"));
  assert.deepEqual(events, ["clear", "clear", "open"]);
});

test("opening a trend from requests retains the new target after resetting the old one", () => {
  const events: string[] = [];
  openQuotaTrendFlow("new", () => openUsageViewFlow(
    () => events.push("clear"), () => events.push("open"),
  ), id => events.push(id));
  assert.deepEqual(events, ["clear", "open", "new"]);
  assert.equal(resolveQuotaLocateAction("requests", events.at(-1)), "switch_overview");
});

test("normal trend only clears after focusing the matching quota card", () => {
  const focused: string[] = [];
  const action = resolveQuotaLocateAction("overview", "account", id => {
    focused.push(id);
    return true;
  });
  assert.deepEqual(focused, ["quota-account"]);
  assert.equal(action, "clear");
});
