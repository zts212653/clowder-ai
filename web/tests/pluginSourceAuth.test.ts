import assert from "node:assert/strict";
import test from "node:test";
import { ApiError } from "../src/lib/api/client.ts";
import { createPluginSourceAuthCoordinator } from "../src/lib/pluginSourceAuth.ts";

function makeAuthRequiredError(pluginId = "corp-ext", sourceId = "corp-src") {
  return new ApiError(401, "Sign in required", undefined, undefined, undefined, {
    authRequired: true,
    canBrowserAuth: true,
    pluginId,
    sourceId,
  });
}

test("pluginSourceAuth deduplicates concurrent login prompts for the same source (single-flight)", async () => {
  let resolveAuth!: (v: { ok: boolean }) => void;
  let captureCalls = 0;
  const capture = () => {
    captureCalls++;
    return new Promise<{ ok: boolean }>((resolve) => {
      resolveAuth = resolve;
    });
  };
  let now = 1000;
  const coord = createPluginSourceAuthCoordinator(capture, () => true, () => now);
  const recovered: string[] = [];

  let attemptsA = 0;
  let attemptsB = 0;
  const reqA = coord.runWithRetry(
    async () => {
      attemptsA++;
      if (attemptsA === 1) throw makeAuthRequiredError();
      return "A-ok";
    },
    { onAuthRecovered: (sid) => recovered.push(sid) },
  );
  const reqB = coord.runWithRetry(
    async () => {
      attemptsB++;
      if (attemptsB === 1) throw makeAuthRequiredError();
      return "B-ok";
    },
    { onAuthRecovered: (sid) => recovered.push(sid) },
  );

  await Promise.resolve();
  assert.equal(captureCalls, 1);

  now = 2000;
  resolveAuth({ ok: true });

  assert.deepEqual(await Promise.all([reqA, reqB]), ["A-ok", "B-ok"]);
  assert.equal(captureCalls, 1);
  assert.equal(attemptsA, 2);
  assert.equal(attemptsB, 2);
  assert.deepEqual(recovered, ["corp-src", "corp-src"]);
});

test("pluginSourceAuth reuses freshly captured credentials for slow pre-login requests without re-prompting", async () => {
  let now = 1000;
  let captureCalls = 0;
  const capture = async () => {
    captureCalls++;
    now += 500;
    return { ok: true };
  };
  const coord = createPluginSourceAuthCoordinator(capture, () => true, () => now);

  let rejectSlowFirst!: (err: unknown) => void;
  let slowAttempts = 0;
  // Dispatched at t=1000 BEFORE sign-in finishes.
  const slowReq = coord.runWithRetry(async () => {
    slowAttempts++;
    if (slowAttempts === 1) {
      return await new Promise<string>((_, reject) => {
        rejectSlowFirst = reject;
      });
    }
    return "slow-ok";
  });

  // Manual sign-in completes at t=1500 while slowReq is still waiting on the server.
  assert.deepEqual(await coord.authenticate("corp-ext", "corp-src"), { ok: true });
  assert.equal(captureCalls, 1);

  // At t=5000, the pre-login request finally returns 401; it must reuse credentials without re-prompting.
  now = 5000;
  rejectSlowFirst(makeAuthRequiredError());

  assert.equal(await slowReq, "slow-ok");
  assert.equal(captureCalls, 1);
  assert.equal(slowAttempts, 2);
});

test("pluginSourceAuth propagates auth error without retrying when user cancels sign-in", async () => {
  let captureCalls = 0;
  const capture = async () => {
    captureCalls++;
    return { ok: false, cancelled: true };
  };
  const coord = createPluginSourceAuthCoordinator(capture, () => true);
  let attempts = 0;
  await assert.rejects(
    () =>
      coord.runWithRetry(async () => {
        attempts++;
        throw makeAuthRequiredError();
      }),
    /Sign in required/,
  );
  assert.equal(captureCalls, 1);
  assert.equal(attempts, 1);
});

test("pluginSourceAuth.authenticateHints deduplicates same-source items and skips non-browser auth", async () => {
  const calls: string[] = [];
  const recovered: string[] = [];
  const coord = createPluginSourceAuthCoordinator(
    async (pluginId, sourceId) => {
      calls.push(`${pluginId}:${sourceId}`);
      return { ok: true };
    },
    () => true,
  );
  const res = await coord.authenticateHints(
    [
      { authRequired: true, authPluginId: "corp-ext", authSourceId: "corp-src", canBrowserAuth: true },
      { authRequired: true, authPluginId: "corp-ext", authSourceId: "corp-src", canBrowserAuth: true },
      { authRequired: true, authPluginId: "cli-only", authSourceId: "ssh-src", canBrowserAuth: false },
      { authRequired: false },
    ],
    { onAuthRecovered: (sid) => recovered.push(sid) },
  );
  assert.deepEqual(calls, ["corp-ext:corp-src"]);
  assert.deepEqual(recovered, ["corp-src"]);
  assert.deepEqual([...res], ["corp-src"]);
});
