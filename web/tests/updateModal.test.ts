import assert from "node:assert/strict";
import test from "node:test";
import { createElement, isValidElement, type ReactElement, type ReactNode } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { createServer } from "vite";
import type { UpdateStatus } from "../src/lib/api.ts";
import type { AppUpdateViewState } from "../src/lib/appUpdate.ts";

function installMockWindow(fetchImpl: typeof fetch) {
  const storage = new Map<string, string>();
  const origWindow = (globalThis as Record<string, unknown>).window;
  const origFetch = globalThis.fetch;

  (globalThis as Record<string, unknown>).window = {
    location: { reload: () => {} },
    sessionStorage: {
      getItem: (k: string) => storage.get(k) ?? null,
      setItem: (k: string, v: string) => storage.set(k, v),
      removeItem: (k: string) => storage.delete(k),
    },
    setTimeout: globalThis.setTimeout.bind(globalThis),
    clearTimeout: globalThis.clearTimeout.bind(globalThis),
    setInterval: globalThis.setInterval.bind(globalThis),
    clearInterval: globalThis.clearInterval.bind(globalThis),
    addEventListener: () => {},
    removeEventListener: () => {},
  };
  globalThis.fetch = fetchImpl;

  return () => {
    (globalThis as Record<string, unknown>).window = origWindow;
    globalThis.fetch = origFetch;
  };
}

function extractText(node: ReactNode): string {
  if (typeof node === "string" || typeof node === "number") return String(node);
  if (Array.isArray(node)) return node.map(extractText).join("");
  if (isValidElement<{ children?: ReactNode }>(node)) return extractText(node.props.children);
  return "";
}

function renderElementOnce(fn: () => ReactNode): ReactNode {
  let captured: ReactNode = null;
  function Capture() {
    captured = fn();
    return null;
  }
  renderToStaticMarkup(createElement(Capture));
  return captured;
}

function findElement(
  node: ReactNode,
  predicate: (el: ReactElement<Record<string, unknown>>) => boolean,
): ReactElement<Record<string, unknown>> | null {
  if (Array.isArray(node)) {
    for (const child of node) {
      const hit = findElement(child, predicate);
      if (hit) return hit;
    }
    return null;
  }
  if (!isValidElement<Record<string, unknown>>(node)) return null;
  if (predicate(node)) return node;
  if (typeof node.type === "function") {
    const rendered = renderElementOnce(() =>
      (node.type as (props: Record<string, unknown>) => ReactNode)(node.props),
    );
    const hit = findElement(rendered, predicate);
    if (hit) return hit;
  }
  return findElement(node.props.children as ReactNode, predicate);
}

function makeViewState(
  statusPatch: Partial<UpdateStatus>,
  viewPatch: Partial<AppUpdateViewState> = {},
): AppUpdateViewState {
  return {
    autoCheck: false,
    channel: "stable",
    status: {
      managed: true,
      runtimeKind: "desktop",
      currentVersion: "v2.0.40",
      state: "idle",
      available: false,
      latestVersion: "",
      canSelfUpdate: false,
      supportsHotHandover: false,
      ...statusPatch,
    },
    dismissed: false,
    modalOpen: true,
    modalMode: "update",
    reloadNeeded: false,
    reloadVersion: "",
    checking: false,
    checkError: "",
    actionError: "",
    ...viewPatch,
  };
}

test("UpdateModal shows Restart now for waiting_idle even when status.available is false, and clicking restarts", async () => {
  const vite = await createServer({
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true },
    esbuild: { jsx: "automatic" },
  });

  const waitingStatus: UpdateStatus = {
    managed: true,
    runtimeKind: "desktop",
    currentVersion: "v2.0.40",
    state: "waiting_idle",
    available: false,
    latestVersion: "v2.0.40-6-g4e3f980",
    canSelfUpdate: false,
    supportsHotHandover: false,
    workingTopics: ["测试运行中话题"],
  };
  let restartCalls = 0;

  const cleanup = installMockWindow((async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.endsWith("/update/status")) {
      return Response.json(waitingStatus);
    }
    if (url.endsWith("/update/restart") && init?.method === "POST") {
      restartCalls += 1;
      return Response.json({
        ...waitingStatus,
        state: "restarting",
      });
    }
    if (url.endsWith("/update/check") && init?.method === "POST") {
      return Response.json(waitingStatus);
    }
    return Response.json({ enabled: false });
  }) as typeof fetch);

  try {
    const { UpdateModal } = await vite.ssrLoadModule("/src/components/UpdateModal.tsx");
    const { UpdateModalFooter } = await vite.ssrLoadModule("/src/components/UpdateModalParts.tsx");
    const appUpdate = await vite.ssrLoadModule("/src/lib/appUpdate.ts");
    const desktopBridge = await vite.ssrLoadModule("/src/lib/desktopBridge.ts");

    appUpdate.resetAppUpdateForTest();
    desktopBridge.setDesktopBridgeForTest({
      bridgeUrl: "http://127.0.0.1:49999",
      token: "tok",
      platform: "windows",
      canOpenSettings: false,
      supportsUpdate: true,
    });

    // Seed store with waiting_idle + available:false (as produced by ArmDeferredRestart / --from-source).
    await appUpdate.checkForAppUpdate();
    appUpdate.openUpdateModal();
    const storeState = appUpdate.getAppUpdateState() as AppUpdateViewState;
    assert.equal(storeState.status.state, "waiting_idle");
    assert.equal(storeState.status.available, false);

    // 1. Render full UpdateModal in waiting_idle + available=false.
    const html = renderToStaticMarkup(createElement(UpdateModal, { update: storeState }));
    assert.match(html, /新版本 v2\.0\.40-6-g4e3f980 已就绪/);
    assert.match(html, /测试运行中话题/);
    assert.match(html, /立即重启/);
    assert.match(html, /稍后/);
    assert.doesNotMatch(html, /检查更新/);
    assert.doesNotMatch(html, /点击下方「检查更新」/);

    // 2. Render UpdateModalFooter tree, find the "立即重启" primary button, and invoke onClick.
    const footerEl = renderElementOnce(() =>
      UpdateModalFooter({
        isHistory: false,
        status: storeState.status,
        latestTag: "v2.0.40-6-g4e3f980",
        checking: false,
        isBusy: false,
        reloadNeeded: false,
        busyLabel: "正在切换版本…",
        confirmLabel: "立即重启",
      }),
    );
    const restartBtn = findElement(
      footerEl,
      (el) => el.type === "button" && extractText(el.props.children as ReactNode).includes("立即重启"),
    );
    assert.ok(restartBtn, "expected Restart now button in footer");
    assert.equal(typeof restartBtn.props.onClick, "function");

    (restartBtn.props.onClick as () => void)();
    await new Promise((resolve) => setTimeout(resolve, 20));

    assert.equal(restartCalls, 1);
    const afterClick = appUpdate.getAppUpdateState() as AppUpdateViewState;
    assert.equal(afterClick.status.state, "restarting");
    assert.equal(afterClick.status.available, false);

    // 3. After clicking Restart now, restarting state with available=false & canSelfUpdate=false
    // must keep showing the disabled busy primary button (not "前往发布页" or "检查更新").
    const restartingHtml = renderToStaticMarkup(createElement(UpdateModal, { update: afterClick }));
    assert.match(restartingHtml, /正在切换版本…/);
    assert.doesNotMatch(restartingHtml, /前往发布页/);
    assert.doesNotMatch(restartingHtml, /检查更新/);

    // 4. waiting_idle + available=true also renders Restart now cleanly.
    const availableWaitingHtml = renderToStaticMarkup(
      createElement(UpdateModal, {
        update: makeViewState({
          state: "waiting_idle",
          available: true,
          canSelfUpdate: true,
          latestVersion: "v2.0.41",
          workingTopics: ["话题B"],
        }),
      }),
    );
    assert.match(availableWaitingHtml, /立即重启/);
    assert.doesNotMatch(availableWaitingHtml, /重新检查/);

    // 5. History mode while waiting_idle + available=false shows Restart entry instead of Check for updates.
    const historyHtml = renderToStaticMarkup(
      createElement(UpdateModal, {
        update: makeViewState(waitingStatus, { modalMode: "history" }),
      }),
    );
    assert.match(historyHtml, /重启至 v2\.0\.40-6-g4e3f980/);
    assert.doesNotMatch(historyHtml, /检查更新/);

    desktopBridge.setDesktopBridgeForTest(null);
    appUpdate.resetAppUpdateForTest();
  } finally {
    cleanup();
    await vite.close();
  }
});

test("UpdateNotice pill and SystemSection version row expose Restart now for waiting_idle when available is false", async () => {
  const vite = await createServer({
    configFile: false,
    server: { middlewareMode: true, hmr: false, ws: false, watch: null },
    optimizeDeps: { noDiscovery: true },
    esbuild: { jsx: "automatic" },
  });

  const waitingStatus: UpdateStatus = {
    managed: true,
    runtimeKind: "server",
    currentVersion: "v2.0.40",
    state: "waiting_idle",
    available: false,
    latestVersion: "v2.0.40-6-g4e3f980",
    canSelfUpdate: false,
    supportsHotHandover: false,
    workingTopics: ["话题A"],
  };

  const cleanup = installMockWindow((async (input: RequestInfo | URL) => {
    const url = String(input);
    if (url.endsWith("/update/check")) {
      return Response.json(waitingStatus);
    }
    return Response.json({ enabled: false });
  }) as typeof fetch);

  try {
    const { UpdateNotice } = await vite.ssrLoadModule("/src/components/UpdateNotice.tsx");
    const { SystemSection } = await vite.ssrLoadModule("/src/components/general/SystemSection.tsx");
    const appUpdate = await vite.ssrLoadModule("/src/lib/appUpdate.ts");
    const desktopBridge = await vite.ssrLoadModule("/src/lib/desktopBridge.ts");

    appUpdate.resetAppUpdateForTest();
    desktopBridge.setDesktopBridgeForTest(null);
    await appUpdate.checkForAppUpdate();

    const noticeHtml = renderToStaticMarkup(createElement(UpdateNotice, { hideAppCornerPill: false }));
    assert.match(noticeHtml, /新版本 v2\.0\.40-6-g4e3f980 已就绪/);
    assert.match(noticeHtml, /立即重启/);

    const systemHtml = renderToStaticMarkup(
      createElement(SystemSection, {
        migrationAgents: [],
        localePref: "zh-CN",
        resolvedLocale: "zh-CN",
        switchingStyle: false,
        onSelectLocale: () => {},
        onMigrationStarted: () => {},
        onConfigureMembers: () => {},
      }),
    );
    assert.match(systemHtml, /新版本 v2\.0\.40-6-g4e3f980 已就绪，待重启/);
    assert.match(systemHtml, /立即重启/);

    appUpdate.resetAppUpdateForTest();
  } finally {
    cleanup();
    await vite.close();
  }
});
