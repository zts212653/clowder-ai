import assert from "node:assert/strict";
import test from "node:test";
import {
  ICED_AMERICANO_UNLOCK_KEY,
  KEHAO_PR_NUMBERS,
  buildPrBarcode,
  closeIcedAmericanoEasterEgg,
  tapIcedAmericano,
  getIcedAmericanoState,
  isIcedAmericanoUnlocked,
  openIcedAmericanoEasterEgg,
  resetIcedAmericanoStateForTest,
  subscribeIcedAmericanoState,
  subscribeIcedAmericanoUnlocked,
  unlockIcedAmericano,
} from "../src/lib/icedAmericanoEasterEgg.ts";

test("only consecutive taps on the same coffee or version label open the easter egg", () => {
  const other = {} as HTMLElement;
  for (const [source, target, gap] of [["emote", 3, 1600], ["version", 5, 2200]] as const) {
    const el = {} as HTMLElement;
    tapIcedAmericano(el, source, 0);
    tapIcedAmericano(other, source, gap + 1);
    for (let i = 1; i < target; i++) tapIcedAmericano(el, source, gap + i);
    assert.equal(getIcedAmericanoState().open, false);
    tapIcedAmericano(el, source, gap + target);
    assert.equal(getIcedAmericanoState().open, true);
    closeIcedAmericanoEasterEgg();
    tapIcedAmericano(el, source, gap + target + 1);
    assert.equal(getIcedAmericanoState().open, false);
  }
});

test("unlockIcedAmericano persists to localStorage and notifies subscribers only on first transition", () => {
  const store = new Map<string, string>();
  const origWindow = globalThis.window;
  Object.defineProperty(globalThis, "window", {
    configurable: true,
    value: {
      localStorage: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => {
          store.set(k, v);
        },
      },
    },
  });

  try {
    resetIcedAmericanoStateForTest();
    assert.equal(isIcedAmericanoUnlocked(), false);

    let notifyCount = 0;
    const unsub = subscribeIcedAmericanoUnlocked(() => {
      notifyCount += 1;
    });

    assert.equal(unlockIcedAmericano(), true);
    assert.equal(isIcedAmericanoUnlocked(), true);
    assert.equal(store.get(ICED_AMERICANO_UNLOCK_KEY), "1");
    assert.equal(notifyCount, 1);

    // Second unlock is idempotent and does not re-notify
    assert.equal(unlockIcedAmericano(), false);
    assert.equal(notifyCount, 1);
    unsub();

    // Cold reload reads persisted unlock from localStorage
    resetIcedAmericanoStateForTest();
    assert.equal(isIcedAmericanoUnlocked(), true);
  } finally {
    resetIcedAmericanoStateForTest();
    if (origWindow === undefined) {
      Reflect.deleteProperty(globalThis, "window");
    } else {
      Object.defineProperty(globalThis, "window", { configurable: true, value: origWindow });
    }
  }
});

test("open/close state transitions increment session and broadcast cleanly", () => {
  resetIcedAmericanoStateForTest();
  const seen: Array<{ open: boolean; session: number }> = [];
  const unsub = subscribeIcedAmericanoState(() => {
    seen.push(getIcedAmericanoState());
  });

  openIcedAmericanoEasterEgg();
  assert.deepEqual(getIcedAmericanoState(), { open: true, session: 1 });
  closeIcedAmericanoEasterEgg();
  assert.deepEqual(getIcedAmericanoState(), { open: false, session: 1 });
  // Closing when already closed is a no-op
  closeIcedAmericanoEasterEgg();
  assert.equal(seen.length, 2);

  openIcedAmericanoEasterEgg();
  assert.deepEqual(getIcedAmericanoState(), { open: true, session: 2 });
  closeIcedAmericanoEasterEgg();
  unsub();
  resetIcedAmericanoStateForTest();
});

test("buildPrBarcode encodes all 8 Kehao PR numbers into valid Interleaved 2 of 5 bars", () => {
  assert.equal(KEHAO_PR_NUMBERS.length, 8);
  const res = buildPrBarcode(KEHAO_PR_NUMBERS);
  assert.ok(res.totalWidth > 100);
  // 4 start elements + 8*4/2 * 10 = 160 data elements + 3 stop elements = 167 elements -> 84 bars
  assert.equal(res.bars.length, 84);
  for (const bar of res.bars) {
    assert.ok(bar.width === 1 || bar.width === 3);
    assert.ok(bar.x >= 0 && bar.x + bar.width <= res.totalWidth);
  }
});
