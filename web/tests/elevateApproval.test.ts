import assert from "node:assert/strict";
import test from "node:test";
import {
  WINDOWS_ELEVATE_ACTION,
  classifyApprovalRisk,
  parseWindowsElevateExecResult,
} from "../src/lib/approvalCard.ts";
import {
  applyElevateSessionEvent,
  applyElevateSessionSnapshot,
  computeRemainingSec,
  formatElevateRemaining,
  getElevateStoreStateForTest,
  resetElevateStoreForTest,
} from "../src/lib/elevateSession.ts";

test("windows.elevate is always classified as risky and parses structured output", () => {
  assert.equal(classifyApprovalRisk({ actionType: WINDOWS_ELEVATE_ACTION, preview: [] }), true);
  assert.equal(parseWindowsElevateExecResult(""), null);
  assert.equal(parseWindowsElevateExecResult("{invalid"), null);
  assert.equal(parseWindowsElevateExecResult(JSON.stringify({ stdout: "missing exitCode" })), null);

  const parsed = parseWindowsElevateExecResult(
    JSON.stringify({
      exitCode: 0,
      stdout: "ok",
      stderr: "",
      durationMs: 320,
      sessionGranted: true,
      sessionExpiresAt: "2026-12-27T14:00:00Z",
    }),
  );
  assert.ok(parsed);
  assert.equal(parsed.exitCode, 0);
  assert.equal(parsed.stdout, "ok");
  assert.equal(parsed.sessionGranted, true);
});

test("elevate countdown helpers clamp negative intervals and format MM:SS", () => {
  assert.equal(formatElevateRemaining(0), "0:00");
  assert.equal(formatElevateRemaining(-5), "0:00");
  assert.equal(formatElevateRemaining(65), "1:05");
  assert.equal(formatElevateRemaining(300), "5:00");

  const now = Date.parse("2026-12-27T14:00:00Z");
  assert.equal(computeRemainingSec("2026-12-27T14:02:30Z", now), 150);
  assert.equal(computeRemainingSec("2026-12-27T13:59:59Z", now), 0);
  assert.equal(computeRemainingSec("not-a-date", now), 0);
});

test("stale elevate GET snapshot never overwrites fresher SSE grant or revoke", () => {
  resetElevateStoreForTest();
  const future = new Date(Date.now() + 180_000).toISOString();
  const sample = {
    topicId: "t1",
    grantedBy: "human",
    grantedAt: new Date().toISOString(),
    expiresAt: future,
    remainingSec: 180,
    commandCount: 1,
  };

  // Capture version before GET starts, then receive a grant SSE event before GET resolves.
  const vBeforeGrant = getElevateStoreStateForTest("t1").version;
  applyElevateSessionEvent("t1", true, sample);
  assert.equal(getElevateStoreStateForTest("t1").active, true);
  assert.equal(applyElevateSessionSnapshot(vBeforeGrant, true, []), false);
  assert.equal(getElevateStoreStateForTest("t1").active, true);

  // Capture version before next GET starts, then receive a revoke SSE event before GET resolves.
  const vBeforeRevoke = getElevateStoreStateForTest("t1").version;
  applyElevateSessionEvent("t1", false);
  assert.equal(getElevateStoreStateForTest("t1").active, false);
  assert.equal(applyElevateSessionSnapshot(vBeforeRevoke, true, [sample]), false);
  assert.equal(getElevateStoreStateForTest("t1").active, false);

  resetElevateStoreForTest();
});
