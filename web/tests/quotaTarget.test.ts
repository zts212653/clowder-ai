import assert from "node:assert/strict";
import test from "node:test";
import { resolveQuotaLocateAction } from "../src/lib/quotaDisplay.ts";

type UsageTab = "overview" | "requests" | "topics";

/**
 * Minimal state driver mirroring UsagePage + App navigation lifecycle for quotaTarget:
 * - onOpenTrend calls openUsageView() (clears stale target) then sets the new target.
 * - manual tab switches / drill-downs clear any pending quotaTarget before switching.
 * - leaving usage or re-entering from sidebar clears any residual quotaTarget.
 */
function createQuotaNavDriver(initialCards: string[] = []) {
  let tab: UsageTab = "overview";
  let quotaTarget: string | undefined;
  let usageOpen = false;
  const cards = new Set(initialCards);
  const focused: string[] = [];

  const focusCard = (id: string) => {
    if (!cards.has(id)) return false;
    focused.push(id);
    return true;
  };

  const runEffect = () => {
    if (!usageOpen) return;
    const action = resolveQuotaLocateAction(tab, quotaTarget, focusCard);
    if (action === "switch_overview") {
      tab = "overview";
      runEffect();
    } else if (action === "clear") {
      quotaTarget = undefined;
    }
  };

  const resetSecondaryViews = () => {
    usageOpen = false;
    quotaTarget = undefined;
  };

  return {
    get state() {
      return { tab, quotaTarget, usageOpen, focused: [...focused] };
    },
    openUsageFromSidebar() {
      resetSecondaryViews();
      usageOpen = true;
      runEffect();
    },
    openTrend(id: string) {
      resetSecondaryViews();
      usageOpen = true;
      quotaTarget = id;
      runEffect();
    },
    leaveUsage() {
      resetSecondaryViews();
    },
    manualSwitchTab(next: UsageTab) {
      if (quotaTarget) quotaTarget = undefined;
      tab = next;
      runEffect();
    },
    quotasArrive(ids: string[]) {
      for (const id of ids) cards.add(id);
      runEffect();
    },
  };
}

test("quotaTarget: manual tab switch while quotas are pending cancels hijack on late arrival", () => {
  const nav = createQuotaNavDriver();
  nav.openTrend("acc-slow");
  assert.equal(nav.state.quotaTarget, "acc-slow");
  assert.equal(nav.state.tab, "overview");

  // User switches to topics and requests before quota response arrives.
  nav.manualSwitchTab("topics");
  assert.equal(nav.state.tab, "topics");
  assert.equal(nav.state.quotaTarget, undefined);

  // Late quota arrival must not bounce the user back to overview.
  nav.quotasArrive(["quota-acc-slow"]);
  assert.equal(nav.state.tab, "topics");
  assert.deepEqual(nav.state.focused, []);

  // Same guarantee for drilling into requests tab.
  nav.openTrend("acc-drill");
  nav.manualSwitchTab("requests");
  nav.quotasArrive(["quota-acc-drill"]);
  assert.equal(nav.state.tab, "requests");
  assert.deepEqual(nav.state.focused, []);
});

test("quotaTarget: missing target card is cleared on leave and sidebar re-entry", () => {
  const nav = createQuotaNavDriver();
  nav.openTrend("acc-missing");
  assert.equal(nav.state.quotaTarget, "acc-missing");
  assert.deepEqual(nav.state.focused, []);

  // Leave usage page and re-enter via normal sidebar entry.
  nav.leaveUsage();
  assert.equal(nav.state.quotaTarget, undefined);

  nav.openUsageFromSidebar();
  assert.equal(nav.state.quotaTarget, undefined);

  nav.manualSwitchTab("topics");
  nav.quotasArrive(["quota-acc-missing"]);
  assert.equal(nav.state.tab, "topics");
  assert.deepEqual(nav.state.focused, []);
});

test("quotaTarget: uninterrupted trend navigation switches to overview, highlights card, and clears", () => {
  const nav = createQuotaNavDriver();
  // Start on a non-overview tab inside UsagePage.
  nav.openUsageFromSidebar();
  nav.manualSwitchTab("topics");
  assert.equal(nav.state.tab, "topics");

  // Trend entry sets target, switches back to overview, and waits for card.
  nav.openTrend("acc-ok");
  assert.equal(nav.state.tab, "overview");
  assert.equal(nav.state.quotaTarget, "acc-ok");
  assert.deepEqual(nav.state.focused, []);

  // When card renders, it is focused once and target is cleared.
  nav.quotasArrive(["quota-acc-ok"]);
  assert.deepEqual(nav.state.focused, ["quota-acc-ok"]);
  assert.equal(nav.state.quotaTarget, undefined);

  // Subsequent manual tab switch stays put.
  nav.manualSwitchTab("requests");
  assert.equal(nav.state.tab, "requests");
});
