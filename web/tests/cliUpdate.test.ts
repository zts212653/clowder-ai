import assert from "node:assert/strict";
import test from "node:test";
import {
  cancelOneCLI,
  checkCLIUpdatesNow,
  dismissCLIUpdateNotice,
  fetchCLIUpdatesOnce,
  getCLIUpdateBadgeCount,
  getCLIUpdateState,
  installOneCLI,
  isVersionNewer,
  resetCLIUpdateForTest,
  setCLIAutoCheck,
  startCLIUpdateMonitor,
  upgradeOneCLI,
} from "../src/lib/cliUpdate.ts";

function installMockGlobals(fetchImpl: typeof fetch) {
  const origWindow = (globalThis as Record<string, unknown>).window;
  const origFetch = globalThis.fetch;

  (globalThis as Record<string, unknown>).window = {
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
  };
  globalThis.fetch = fetchImpl;

  return () => {
    (globalThis as Record<string, unknown>).window = origWindow;
    globalThis.fetch = origFetch;
  };
}

test("isVersionNewer mirrors backend semver ordering and prerelease rules", () => {
  assert.equal(isVersionNewer("2.1.349", "2.1.348"), true);
  assert.equal(isVersionNewer("2.1.348", "2.1.348"), false);
  assert.equal(isVersionNewer("v2.1.348", "2.1.348"), false);
  assert.equal(isVersionNewer("2.1.347", "2.1.348"), false);
  assert.equal(isVersionNewer("2.1.348", "2.1.348-beta.1"), true);
  assert.equal(isVersionNewer("2.1.348-beta.1", "2.1.348"), false);
  assert.equal(isVersionNewer("2.1.348-beta.10", "2.1.348-beta.2"), true);
  assert.equal(isVersionNewer("2.1.348-rc.1", "2.1.348-beta.9"), true);
  assert.equal(isVersionNewer("", "1.0.0"), false);
  assert.equal(isVersionNewer("1.0.0", ""), false);
});

test("cliUpdate persists per-CLI O(1) dismiss watermarks across restarts and partial upgrades", async () => {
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

  const cleanup = installMockGlobals((async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/api/v1/cli-updates") && (!init?.method || init.method === "GET")) {
      return new Response(JSON.stringify(makeSnapshot()), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url.includes("/api/v1/cli-updates/dismiss") && init?.method === "POST") {
      const parsed = JSON.parse(String(init.body || "{}")) as { versions?: Record<string, string> };
      lastDismissPayload = parsed.versions ?? {};
      for (const [id, ver] of Object.entries(lastDismissPayload)) {
        const prev = persistedDismissed[id];
        if (!prev || isVersionNewer(ver, prev)) {
          persistedDismissed[id] = ver;
        }
      }
      return new Response(JSON.stringify(makeSnapshot()), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url.includes("/api/v1/cli-updates/auto-check") && init?.method === "PUT") {
      return new Response(JSON.stringify({ enabled: false }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url.includes("/api/v1/cli-updates/check") && init?.method === "POST") {
      return new Response(JSON.stringify(makeSnapshot()), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url.includes("/api/v1/cli-updates/codex/upgrade") && init?.method === "POST") {
      const parsed = JSON.parse(String(init.body || "{}")) as { force?: boolean };
      if (!parsed.force) {
        return new Response(
          JSON.stringify({
            code: "working_topics",
            error: "Codex 正在被使用中",
            workingTopics: [{ topicId: "t1", title: "测试话题" }],
          }),
          { status: 409, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(
        JSON.stringify({
          autoCheck: true,
          checking: false,
          updatableCount: 0,
          clis: [],
        }),
        { status: 202, headers: { "Content-Type": "application/json" } },
      );
    }
    if (url.includes("/api/v1/cli-updates/gemini/install") && init?.method === "POST") {
      return new Response(
        JSON.stringify({
          autoCheck: true,
          checking: false,
          updatableCount: 0,
          clis: [
            {
              id: "gemini",
              label: "Gemini CLI",
              binary: "gemini",
              installed: false,
              updateAvailable: false,
              state: "installing",
              step: "正在运行 npm…",
              progress: 20,
              install: {
                canInstall: true,
                method: "npm",
                methodLabel: "npm",
                source: "npmjs.org",
                command: "npm install -g @google/gemini-cli",
                terminalLabel: "终端",
              },
            },
          ],
        }),
        { status: 202, headers: { "Content-Type": "application/json" } },
      );
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch);

  try {
    resetCLIUpdateForTest();
    await fetchCLIUpdatesOnce();
    assert.equal(getCLIUpdateState().loaded, true);
    assert.equal(getCLIUpdateState().dismissed, false);
    assert.deepEqual(
      getCLIUpdateState().noticeableCLIs.map((c) => c.id),
      ["claude", "codex"],
    );

    // Dismissing persists one watermark per CLI and hides the notice immediately.
    await dismissCLIUpdateNotice();
    assert.deepEqual(lastDismissPayload, { claude: "2.1.348", codex: "0.50.0" });
    assert.equal(getCLIUpdateState().dismissed, true);
    assert.equal(getCLIUpdateState().noticeableCLIs.length, 0);

    // Simulating a full client restart (no sessionStorage/localStorage): stays suppressed.
    resetCLIUpdateForTest();
    await fetchCLIUpdatesOnce();
    assert.equal(getCLIUpdateState().dismissed, true);
    assert.equal(getCLIUpdateState().noticeableCLIs.length, 0);

    // Upgrading codex alone must NOT re-surface the already-dismissed claude 2.1.348.
    codexUpdatable = false;
    delete persistedDismissed.codex;
    await fetchCLIUpdatesOnce();
    assert.equal(getCLIUpdateState().dismissed, true);
    assert.equal(getCLIUpdateState().noticeableCLIs.length, 0);

    // A newer release for codex surfaces ONLY codex, keeping claude 2.1.348 muted.
    codexUpdatable = true;
    latestCodex = "0.51.0";
    await checkCLIUpdatesNow(true);
    assert.equal(getCLIUpdateState().dismissed, false);
    assert.deepEqual(
      getCLIUpdateState().noticeableCLIs.map((c) => `${c.id}:${c.latest}`),
      ["codex:0.51.0"],
    );

    // Dismissing now only sends the newly surfaced codex version (claude stays at 2.1.348).
    await dismissCLIUpdateNotice();
    assert.deepEqual(lastDismissPayload, { codex: "0.51.0" });
    assert.equal(persistedDismissed.claude, "2.1.348");
    assert.equal(persistedDismissed.codex, "0.51.0");

    // A newer release for claude re-surfaces claude and overwrites its single watermark slot.
    latestClaude = "2.1.349";
    await checkCLIUpdatesNow(true);
    assert.deepEqual(
      getCLIUpdateState().noticeableCLIs.map((c) => `${c.id}:${c.latest}`),
      ["claude:2.1.349"],
    );
    await dismissCLIUpdateNotice();
    assert.equal(persistedDismissed.claude, "2.1.349");

    // Working-topic 409 conflict returns structured topics without throwing.
    const blocked = await upgradeOneCLI("codex", false);
    assert.equal(blocked.ok, false);
    if (!blocked.ok) {
      assert.equal(blocked.workingTopics.length, 1);
      assert.equal(blocked.workingTopics[0].topicId, "t1");
    }

    const forced = await upgradeOneCLI("codex", true);
    assert.equal(forced.ok, true);

    await setCLIAutoCheck(false);
    assert.equal(getCLIUpdateState().snapshot.autoCheck, false);

    const instRes = await installOneCLI("gemini");
    assert.equal(instRes.ok, true);
    assert.equal(getCLIUpdateState().snapshot.clis[0]?.state, "installing");
    assert.equal(getCLIUpdateState().snapshot.clis[0]?.progress, 20);
  } finally {
    resetCLIUpdateForTest();
    cleanup();
  }
});

test("cliUpdate keeps optimistic dismissal when a stale poll arrives before dismiss completes", async () => {
  let resolveDismiss: ((res: Response) => void) | null = null;
  const snapshot = (dismissedVersions: Record<string, string>) => ({
    autoCheck: true,
    checking: false,
    updatableCount: 1,
    dismissedVersions,
    clis: [
      {
        id: "claude",
        label: "Claude Code",
        binary: "claude",
        installed: true,
        version: "2.1.341",
        latest: "2.1.348",
        updateAvailable: true,
        state: "idle",
      },
    ],
  });

  const cleanup = installMockGlobals((async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/api/v1/cli-updates/dismiss") && init?.method === "POST") {
      return await new Promise<Response>((resolve) => {
        resolveDismiss = resolve;
      });
    }
    return new Response(JSON.stringify(snapshot({})), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  }) as typeof fetch);

  try {
    resetCLIUpdateForTest();
    await fetchCLIUpdatesOnce();
    assert.equal(getCLIUpdateState().noticeableCLIs.length, 1);

    const dismissPromise = dismissCLIUpdateNotice();
    assert.equal(getCLIUpdateState().dismissed, true);
    assert.equal(getCLIUpdateState().noticeableCLIs.length, 0);

    // Stale poll returns before POST /dismiss finishes; pill must remain hidden.
    await fetchCLIUpdatesOnce();
    assert.equal(getCLIUpdateState().dismissed, true);
    assert.equal(getCLIUpdateState().noticeableCLIs.length, 0);

    resolveDismiss!(
      new Response(JSON.stringify(snapshot({ claude: "2.1.348" })), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      }),
    );
    await dismissPromise;
    assert.equal(getCLIUpdateState().dismissed, true);
    assert.equal(getCLIUpdateState().noticeableCLIs.length, 0);
  } finally {
    resetCLIUpdateForTest();
    cleanup();
  }
});

function snapshot(revision: number, state: string, progress = 0) {
  const cli = {
    installed: true, version: "1.0.0", latest: "2.0.0", updateAvailable: true,
  };
  return {
    revision, autoCheck: true, checking: false, updatableCount: 2,
    clis: [
      { ...cli, id: "qa-cli", label: "QA CLI", binary: "qa-cli", state },
      { ...cli, id: "other", label: "Other", binary: "other", state: "updating", progress },
    ],
  };
}

test("a late 202 cannot replace a newer updating snapshot", async () => {
  const upgrade = Promise.withResolvers<Response>();
  const cleanup = installMockGlobals(async (_, init) =>
    init?.method === "POST" ? upgrade.promise : Response.json(snapshot(2, "updating")),
  );
  try {
    resetCLIUpdateForTest();
    const pending = upgradeOneCLI("qa-cli", true);
    await fetchCLIUpdatesOnce();
    upgrade.resolve(Response.json(snapshot(1, "idle"), { status: 202 }));
    assert.equal((await pending).ok, true);
    assert.equal(getCLIUpdateState().snapshot.clis[0]?.state, "updating");
  } finally {
    resetCLIUpdateForTest();
    cleanup();
  }
});

test("newer check and cancel results survive parallel CLI progress events without a refetch", async () => {
  const check = Promise.withResolvers<Response>();
  const cancel = Promise.withResolvers<Response>();
  let reads = 0;
  const cleanup = installMockGlobals(async (input) => {
    const url = String(input);
    if (url.includes("/check")) return check.promise;
    if (url.endsWith("/cancel")) return cancel.promise;
    reads++;
    return Response.json(snapshot(1, "updating"));
  });
  const globals = globalThis as Record<string, unknown>;
  const { document, EventSource } = globals;
  globals.document = new EventTarget();
  globals.window = Object.assign(new EventTarget(), window);
  let events: EventTarget;
  globals.EventSource = class extends EventTarget {
    constructor() { super(); events = this; }
    close() {}
  };
  const push = (snap: ReturnType<typeof snapshot>) =>
    events.dispatchEvent(new MessageEvent("cli_update_state", { data: JSON.stringify(snap) }));
  resetCLIUpdateForTest();
  const stop = startCLIUpdateMonitor();
  try {
    const checking = checkCLIUpdatesNow();
    push({ ...snapshot(2, "updating", 20), checking: true });
    assert.equal(getCLIUpdateState().snapshot.checking, true);
    check.resolve(Response.json(snapshot(3, "updating", 30)));
    await checking;
    assert.equal(getCLIUpdateState().snapshot.checking, false);
    assert.equal(getCLIUpdateState().snapshot.revision, 3);

    const canceling = cancelOneCLI("qa-cli");
    push(snapshot(4, "updating", 40));
    push(snapshot(5, "updating", 50));
    assert.equal(getCLIUpdateState().snapshot.clis[1]?.progress, 50);
    cancel.resolve(Response.json(snapshot(6, "idle", 60)));
    assert.equal((await canceling).ok, true);
    assert.equal(getCLIUpdateState().snapshot.clis[0]?.state, "idle");
    assert.equal(getCLIUpdateState().snapshot.clis[1]?.progress, 60);
    assert.equal(reads, 1, "only the monitor's initial GET is needed");

    push({ ...snapshot(6, "idle", 60), autoCheck: false });
    push(snapshot(5, "updating", 50));
    assert.equal(getCLIUpdateState().snapshot.autoCheck, false);
    assert.equal(getCLIUpdateState().snapshot.clis[0]?.state, "idle");
  } finally {
    stop();
    globals.document = document;
    globals.EventSource = EventSource;
    resetCLIUpdateForTest();
    cleanup();
  }
});

test("getCLIUpdateBadgeCount respects autoCheck and dismissed watermarks", async () => {
  let autoCheck = true;
  const dismissedVersions: Record<string, string> = {};
  const makeSnap = () => ({
    autoCheck,
    checking: false,
    updatableCount: 1,
    dismissedVersions: { ...dismissedVersions },
    clis: [
      {
        id: "claude",
        label: "Claude Code",
        binary: "claude",
        installed: true,
        version: "2.1.341",
        latest: "2.1.348",
        updateAvailable: true,
        state: "idle",
      },
    ],
  });

  const cleanup = installMockGlobals((async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes("/api/v1/cli-updates/auto-check") && init?.method === "PUT") {
      const parsed = JSON.parse(String(init.body || "{}")) as { enabled: boolean };
      autoCheck = parsed.enabled;
      return Response.json({ enabled: autoCheck });
    }
    if (url.includes("/api/v1/cli-updates/dismiss") && init?.method === "POST") {
      const parsed = JSON.parse(String(init.body || "{}")) as { versions?: Record<string, string> };
      Object.assign(dismissedVersions, parsed.versions ?? {});
      return Response.json(makeSnap());
    }
    if (url.includes("/api/v1/cli-updates/check") && init?.method === "POST") {
      return Response.json(makeSnap());
    }
    return Response.json(makeSnap());
  }) as typeof fetch);

  try {
    resetCLIUpdateForTest();
    await fetchCLIUpdatesOnce();
    assert.equal(getCLIUpdateBadgeCount(getCLIUpdateState()), 1);

    // Turning autoCheck off hides ambient badges even when snapshot still has updatableCount > 0.
    await setCLIAutoCheck(false);
    assert.equal(getCLIUpdateState().snapshot.updatableCount, 1);
    assert.equal(getCLIUpdateBadgeCount(getCLIUpdateState()), 0);

    // Manual recheck while autoCheck=false keeps ambient badges hidden while tab still sees clis.
    await checkCLIUpdatesNow(true);
    assert.equal(getCLIUpdateState().snapshot.clis[0]?.updateAvailable, true);
    assert.equal(getCLIUpdateBadgeCount(getCLIUpdateState()), 0);

    // Turning autoCheck back on restores ambient badges immediately.
    await setCLIAutoCheck(true);
    assert.equal(getCLIUpdateBadgeCount(getCLIUpdateState()), 1);

    // Dismissing current version also clears ambient badges.
    await dismissCLIUpdateNotice();
    assert.equal(getCLIUpdateBadgeCount(getCLIUpdateState()), 0);
  } finally {
    resetCLIUpdateForTest();
    cleanup();
  }
});
