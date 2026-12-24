import assert from "node:assert/strict";
import test from "node:test";
import { guessPhoneNameFromUA, resolvePhoneName } from "../src/lib/relayClient.ts";

test("guessPhoneNameFromUA filters Android Reduced UA placeholder 'K' and noise tokens", () => {
  const reducedChrome =
    "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";
  assert.equal(guessPhoneNameFromUA(reducedChrome), "Android 手机");

  const reducedWebView =
    "Mozilla/5.0 (Linux; Android 10; K; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/131.0.0.0 Mobile Safari/537.36";
  assert.equal(guessPhoneNameFromUA(reducedWebView), "Android 手机");

  assert.equal(guessPhoneNameFromUA(reducedChrome, "Pixel 9"), "Pixel 9");
  assert.equal(guessPhoneNameFromUA(reducedChrome, "K"), "Android 手机");
});

test("guessPhoneNameFromUA extracts real Android models and skips locale prefixes", () => {
  const pixelUA =
    "Mozilla/5.0 (Linux; Android 14; Pixel 8 Pro Build/AP1A.240405.002) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0.0.0 Mobile Safari/537.36";
  assert.equal(guessPhoneNameFromUA(pixelUA), "Pixel 8 Pro");

  const localeUA =
    "Mozilla/5.0 (Linux; U; Android 14; zh-cn; 23116PN5BC Build/UKQ1.230804.001) AppleWebKit/537.36 (KHTML, like Gecko) Mobile Safari/537.36";
  assert.equal(guessPhoneNameFromUA(localeUA), "23116PN5BC");

  const samsungWebView =
    "Mozilla/5.0 (Linux; Android 13; SM-S918B; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/120.0.0.0 Mobile Safari/537.36";
  assert.equal(guessPhoneNameFromUA(samsungWebView), "SM-S918B");

  const miNoteUA =
    "Mozilla/5.0 (Linux; Android 12; Mi-Note Build/SKQ1.211006.001) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/110.0.0.0 Mobile Safari/537.36";
  assert.equal(guessPhoneNameFromUA(miNoteUA), "Mi-Note");
});

test("guessPhoneNameFromUA handles iOS and desktop browsers", () => {
  assert.equal(
    guessPhoneNameFromUA(
      "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
    ),
    "iPhone Safari",
  );
  assert.equal(
    guessPhoneNameFromUA(
      "Mozilla/5.0 (iPad; CPU OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1",
    ),
    "iPad",
  );
  assert.equal(
    guessPhoneNameFromUA(
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36",
    ),
    "远程浏览器",
  );
});

test("resolvePhoneName prefers high-entropy userAgentData model and tolerates errors", async () => {
  const reducedChrome =
    "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Mobile Safari/537.36";

  const resolved = await resolvePhoneName({
    userAgent: reducedChrome,
    userAgentData: {
      getHighEntropyValues: async (hints) => {
        assert.deepEqual(hints, ["model"]);
        return { model: "2407FRK8EC" };
      },
    },
  });
  assert.equal(resolved, "2407FRK8EC");

  const fallbackOnReject = await resolvePhoneName({
    userAgent: reducedChrome,
    userAgentData: {
      getHighEntropyValues: async () => {
        throw new Error("denied");
      },
    },
  });
  assert.equal(fallbackOnReject, "Android 手机");

  const fallbackEmptyHint = await resolvePhoneName({
    userAgent: reducedChrome,
    userAgentData: {
      getHighEntropyValues: async () => ({ model: "" }),
    },
  });
  assert.equal(fallbackEmptyHint, "Android 手机");
});
