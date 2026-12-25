import assert from "node:assert/strict";
import test from "node:test";
import {
  cancelOneCLI,
  checkCLIUpdatesNow,
  dismissCLIUpdateNotice,
  fetchCLIUpdatesOnce,
  getCLIUpdateState,
  isVersionNewer,
  resetCLIUpdateForTest,
  setCLIAutoCheck,
  startCLIUpdateMonitor,
  upgradeOneCLI,
} from "../src/lib/cliUpdate.ts";
import { FakeEventSource, installGlobals } from "./_helpers.ts";

function installCLIEnv(fetchImpl: typeof fetch, withEvents = false) {
  const patch: Record<string, unknown> = {
    fetch: fetchImpl,
    window: {
      setTimeout: globalThis.setTimeout.bind(globalThis),
      clearTimeout: globalThis.clearTimeout.bind(globalThis),
      addEventListener: () => {},
      removeEventListener: () => {},
    },
  };
  if (withEvents) {
    FakeEventSource.reset();
    patch.EventSource = FakeEventSource;
    patch.document = new EventTarget();
  }
  const restore = installGlobals(patch);
  return () => {
    resetCLIUpdateForTest();
    restore();
  };
}

function makeRevSnapshot(revision: number, state: string, progress = 0) {
  const cli = { installed: true, version: "1.0.0", latest: "2.0.0", updateAvailable: true };
  return {
    revision,
    autoCheck: true,
    checking: false,
    updatableCount: 2,
    clis: [
      { ...cli, id: "qa-cli", label: "QA CLI", binary: "qa-cli", state },
      { ...cli, id: "other", label: "Other", binary: "other", state: "updating", progress },
    ],
  };
}

test("isVersionNewer mirrors backend semver ordering and prerelease rules", () => {
  const cases: Array<[string, string, boolean]> = [
    ["2.1.349", "2.1.348", true],
    ["2.1.348", "2.1.348", false],
    ["v2.1.348", "2.1.348", false],
    ["2.1.347", "2.1.348", false],
    ["2.1.348", "2.1.348-beta.1", true],
    ["2.1.348-beta.1", "2.1.348", false],
    ["2.1.348-beta.10", "2.1.348-beta.2", true],
    ["2.1.348-rc.1", "2.1.348-beta.9", true],
    ["", "1.0.0", false],
    ["1.0.0", "", false],
  ];
  for (const [a, b, expected] of cases) {
    assert.equal(isVersionNewer(a, b), expected, `${a} vs ${b}`);
  }
});

test("cliUpdate persists per-CLI dismiss watermarks across restarts, partial upgrades, and 409 conflicts", async (t) => {
  let latestClaude = "2.1.348";
  let codexUpdatable = true;
  let latestCodex = "0.50.0";
  const persistedDismissed: Record<string, string> = {};
  let lastDismissPayload: Record<string, string> | null = null;

  const makeSnapshot = () => {
    const clis = [
      {
        id: "claude",
        label: "Claude Code",
        binary: "claude",
        installed: true,
        version: "2.1.341",
        latest: latestClaude,
        updateAvailable: isVersionNewer(latestClaude, "2.1.341"),
        state: "idle",
      },
      {
        id: "codex",
        label: "Codex",
        binary: "codex",
        installed: true,
        version: codexUpdatable ? "0.49.0" : latestCodex,
        latest: latestCodex,
        updateAvailable: codexUpdatable,
        state: "idle",
      },
    ];
    return {
      autoCheck: true,
      checking: false,
      updatableCount: clis.filter((c) => c.updateAvailable).length,
      dismissedVersions: { ...persistedDismissed },
      clis,
    };
  };

  t.after(
    installCLIEnv(async (input, init) => {
      const url = String(input);
      if (url.includes("/api/v1/cli-updates/dismiss") && init?.method === "POST") {
        const parsed = JSON.parse(String(init.body || "{}")) as { versions?: Record<string, string> };
        lastDismissPayload = parsed.versions ?? {};
        for (const [id, ver] of Object.entries(lastDismissPayload)) {
          if (!persistedDismissed[id] || isVersionNewer(ver, persistedDismissed[id])) {
            persistedDismissed[id] = ver;
          }
        }
        return Response.json(makeSnapshot());
      }
      if (url.includes("/api/v1/cli-updates/auto-check") && init?.method === "PUT") {
        return Response.json({ enabled: false });
      }
      if (url.includes("/api/v1/cli-updates/codex/upgrade") && init?.method === "POST") {
        const parsed = JSON.parse(String(init.body || "{}")) as { force?: boolean };
        if (!parsed.force) {
          return Response.json(
            { code: "working_topics", error: "Codex 正在被使用中", workingTopics: [{ topicId: "t1", title: "测试话题" }] },
            { status: 409 },
          );
        }
        return Response.json({ autoCheck: true, checking: false, updatableCount: 0, clis: [] }, { status: 202 });
      }
      return Response.json(makeSnapshot());
    }),
  );

  resetCLIUpdateForTest();
  await fetchCLIUpdatesOnce();
  assert.deepEqual(getCLIUpdateState().noticeableCLIs.map((c) => c.id), ["claude", "codex"]);

  await dismissCLIUpdateNotice();
  assert.deepEqual(lastDismissPayload, { claude: "2.1.348", codex: "0.50.0" });
  assert.equal(getCLIUpdateState().dismissed, true);

  // Full restart stays suppressed.
  resetCLIUpdateForTest();
  await fetchCLIUpdatesOnce();
  assert.equal(getCLIUpdateState().dismissed, true);

  // Upgrading codex alone must not resurface dismissed claude.
  codexUpdatable = false;
  delete persistedDismissed.codex;
  await fetchCLIUpdatesOnce();
  assert.equal(getCLIUpdateState().noticeableCLIs.length, 0);

  // Newer codex release surfaces only codex.
  codexUpdatable = true;
  latestCodex = "0.51.0";
  await checkCLIUpdatesNow(true);
  assert.deepEqual(getCLIUpdateState().noticeableCLIs.map((c) => `${c.id}:${c.latest}`), ["codex:0.51.0"]);
  await dismissCLIUpdateNotice();
  assert.deepEqual(lastDismissPayload, { codex: "0.51.0" });

  // Newer claude release resurfaces claude and updates watermark.
  latestClaude = "2.1.349";
  await checkCLIUpdatesNow(true);
  assert.deepEqual(getCLIUpdateState().noticeableCLIs.map((c) => `${c.id}:${c.latest}`), ["claude:2.1.349"]);

  const blocked = await upgradeOneCLI("codex", false);
  assert.equal(blocked.ok, false);
  if (!blocked.ok) assert.equal(blocked.workingTopics[0].topicId, "t1");
  assert.equal((await upgradeOneCLI("codex", true)).ok, true);

  await setCLIAutoCheck(false);
  assert.equal(getCLIUpdateState().snapshot.autoCheck, false);
});

test("cliUpdate keeps optimistic dismissal when a stale poll arrives before dismiss completes", async (t) => {
  const dismissDeferred = Promise.withResolvers<Response>();
  const snap = (dismissedVersions: Record<string, string>) => ({
    autoCheck: true,
    checking: false,
    updatableCount: 1,
    dismissedVersions,
    clis: [{ id: "claude", label: "Claude Code", binary: "claude", installed: true, version: "2.1.341", latest: "2.1.348", updateAvailable: true, state: "idle" }],
  });

  t.after(
    installCLIEnv(async (input, init) => {
      if (String(input).includes("/dismiss") && init?.method === "POST") return dismissDeferred.promise;
      return Response.json(snap({}));
    }),
  );

  resetCLIUpdateForTest();
  await fetchCLIUpdatesOnce();
  const dismissPromise = dismissCLIUpdateNotice();
  assert.equal(getCLIUpdateState().dismissed, true);

  await fetchCLIUpdatesOnce();
  assert.equal(getCLIUpdateState().dismissed, true);
  assert.equal(getCLIUpdateState().noticeableCLIs.length, 0);

  dismissDeferred.resolve(Response.json(snap({ claude: "2.1.348" })));
  await dismissPromise;
  assert.equal(getCLIUpdateState().dismissed, true);
});

test("late 202 and parallel SSE progress preserve monotonic revision ordering", async (t) => {
  const upgrade = Promise.withResolvers<Response>();
  const check = Promise.withResolvers<Response>();
  const cancel = Promise.withResolvers<Response>();
  let reads = 0;

  t.after(
    installCLIEnv(async (input, init) => {
      const url = String(input);
      if (url.endsWith("/upgrade") && init?.method === "POST") return upgrade.promise;
      if (url.includes("/check")) return check.promise;
      if (url.endsWith("/cancel")) return cancel.promise;
      reads += 1;
      return Response.json(makeRevSnapshot(2, "updating"));
    }, true),
  );

  resetCLIUpdateForTest();
  // Late 202 cannot overwrite a newer updating snapshot.
  const pendingUpgrade = upgradeOneCLI("qa-cli", true);
  await fetchCLIUpdatesOnce();
  upgrade.resolve(Response.json(makeRevSnapshot(1, "idle"), { status: 202 }));
  assert.equal((await pendingUpgrade).ok, true);
  assert.equal(getCLIUpdateState().snapshot.clis[0]?.state, "updating");

  resetCLIUpdateForTest();
  reads = 0;
  const stop = startCLIUpdateMonitor();
  try {
    const es = FakeEventSource.instances[0];

    const checking = checkCLIUpdatesNow();
    es.emit("cli_update_state", { ...makeRevSnapshot(2, "updating", 20), checking: true });
    assert.equal(getCLIUpdateState().snapshot.checking, true);
    check.resolve(Response.json(makeRevSnapshot(3, "updating", 30)));
    await checking;
    assert.equal(getCLIUpdateState().snapshot.checking, false);
    assert.equal(getCLIUpdateState().snapshot.revision, 3);

    const canceling = cancelOneCLI("qa-cli");
    es.emit("cli_update_state", makeRevSnapshot(4, "updating", 40));
    es.emit("cli_update_state", makeRevSnapshot(5, "updating", 50));
    assert.equal(getCLIUpdateState().snapshot.clis[1]?.progress, 50);
    cancel.resolve(Response.json(makeRevSnapshot(6, "idle", 60)));
    assert.equal((await canceling).ok, true);
    assert.equal(getCLIUpdateState().snapshot.clis[0]?.state, "idle");
    assert.equal(getCLIUpdateState().snapshot.clis[1]?.progress, 60);
    assert.equal(reads, 1);

    es.emit("cli_update_state", { ...makeRevSnapshot(6, "idle", 60), autoCheck: false });
    es.emit("cli_update_state", makeRevSnapshot(5, "updating", 50));
    assert.equal(getCLIUpdateState().snapshot.autoCheck, false);
    assert.equal(getCLIUpdateState().snapshot.clis[0]?.state, "idle");
  } finally {
    stop();
  }
});
