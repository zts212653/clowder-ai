import assert from "node:assert/strict";
import test from "node:test";
import {
  WINDOWS_ELEVATE_ACTION,
  classifyApprovalRisk,
  parseWindowsElevateExecResult,
} from "../src/lib/approvalCard.ts";
import { computeRemainingSec, formatElevateRemaining } from "../src/lib/elevateSession.ts";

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
