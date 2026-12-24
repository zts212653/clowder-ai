import assert from "node:assert/strict";
import test from "node:test";
import {
  getDesktopPlatform,
  hasCustomDesktopTitlebar,
  parseDesktopBridgeHash,
  setDesktopBridgeForTest,
} from "../src/lib/desktopBridge.ts";

test("parseDesktopBridgeHash preserves customTitlebar flag across platforms", () => {
  const payload = Buffer.from(
    JSON.stringify({
      bridgeUrl: "http://127.0.0.1:49210",
      token: "tok_abc",
      platform: "windows",
      canOpenSettings: false,
      supportsUpdate: true,
      customTitlebar: true,
    }),
    "utf8",
  )
    .toString("base64")
    .replace(/\+/g, "-")
    .replace(/\//g, "_")
    .replace(/=+$/, "");

  const parsed = parseDesktopBridgeHash(`#__clowder_desktop=${payload}`);
  assert.ok(parsed);
  assert.equal(parsed.platform, "windows");
  assert.equal(parsed.customTitlebar, true);

  setDesktopBridgeForTest(parsed);
  assert.equal(hasCustomDesktopTitlebar(), true);
  assert.equal(getDesktopPlatform(), "windows");

  // Browser mode (null bridge) must never enable custom desktop chrome.
  setDesktopBridgeForTest(null);
  assert.equal(hasCustomDesktopTitlebar(), false);
  assert.equal(getDesktopPlatform(), "");
});
