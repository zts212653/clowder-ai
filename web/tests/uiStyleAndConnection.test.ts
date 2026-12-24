import assert from "node:assert/strict";
import test from "node:test";
import {
  api,
  ApiError,
  formatUIStyleSaveError,
  resetGlobalEventsForTest,
  subscribeGlobalEvents,
} from "../src/lib/api.ts";
import {
  getBackendConnectionState,
  resetBackendConnectionForTest,
  retryBackendConnection,
  startBackendConnectionMonitor,
} from "../src/lib/backendConnection.ts";
import { setDesktopBridgeForTest } from "../src/lib/desktopBridge.ts";

class FakeEventSource {
  static instances: FakeEventSource[] = [];
  readonly url: string;
  closed = false;
  private listeners = new Map<string, Set<(e: Event) => void>>();

  constructor(url: string) {
    this.url = url;
    FakeEventSource.instances.push(this);
  }

  addEventListener(type: string, fn: (e: Event) => void): void {
    let set = this.listeners.get(type);
    if (!set) {
      set = new Set();
      this.listeners.set(type, set);
    }
    set.add(fn);
  }

  removeEventListener(type: string, fn: (e: Event) => void): void {
    this.listeners.get(type)?.delete(fn);
  }

  emit(type: string, data?: string): void {
    const ev = { data } as unknown as Event;
    for (const fn of Array.from(this.listeners.get(type) ?? [])) {
      fn(ev);
    }
  }

  close(): void {
    this.closed = true;
  }
}

function installGlobals(fetchImpl: typeof fetch) {
  const origFetch = globalThis.fetch;
  const origES = (globalThis as Record<string, unknown>).EventSource;
  FakeEventSource.instances = [];
  globalThis.fetch = fetchImpl;
  (globalThis as Record<string, unknown>).EventSource = FakeEventSource;
  return () => {
    globalThis.fetch = origFetch;
    (globalThis as Record<string, unknown>).EventSource = origES;
    FakeEventSource.instances = [];
  };
}

test("api.setUIStyle classifies connection refusal, server errors, timeouts, and success cleanly", async () => {
  // 1. Connection refused
  let restore = installGlobals(async () => {
    throw new TypeError("Failed to fetch");
  });
  try {
    await assert.rejects(
      () => api.setUIStyle("minimal"),
      (err: unknown) => {
        assert.ok(err instanceof ApiError);
        assert.equal(err.code, "network_error");
        assert.equal(
          formatUIStyleSaveError(err),
          "无法连接到本地服务，切换未保存，已保留当前风格",
        );
        return true;
      },
    );
  } finally {
    restore();
  }

  // 2. Hung request aborts on timeout so UI never stays permanently locked
  restore = installGlobals((_input, init) => {
    return new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => {
        reject(new DOMException("Aborted", "AbortError"));
      });
    });
  });
  try {
    await assert.rejects(
      () => api.setUIStyle("minimal", { timeoutMs: 35 }),
      (err: unknown) => {
        assert.ok(err instanceof ApiError);
        assert.equal(err.code, "timeout");
        assert.equal(
          formatUIStyleSaveError(err),
          "切换超时，未收到本地服务响应，已保留当前风格",
        );
        return true;
      },
    );
  } finally {
    restore();
  }

  // 3. Server 500 JSON error preserves message
  restore = installGlobals(async () => {
    return new Response(JSON.stringify({ error: "database is locked" }), {
      status: 500,
      headers: { "Content-Type": "application/json" },
    });
  });
  try {
    await assert.rejects(
      () => api.setUIStyle("minimal"),
      (err: unknown) => {
        assert.ok(err instanceof ApiError);
        assert.equal(err.status, 500);
        assert.equal(
          formatUIStyleSaveError(err),
          "切换未保存（database is locked），已保留当前风格",
        );
        return true;
      },
    );
  } finally {
    restore();
  }

  // 4. Success returns persisted style snapshot
  restore = installGlobals(async () => {
    return new Response(JSON.stringify({ style: "minimal", presets: [], agents: [] }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  });
  try {
    const snap = await api.setUIStyle("minimal");
    assert.equal(snap.style, "minimal");
    assert.deepEqual(snap.agents, []);
  } finally {
    restore();
  }
});

test("backendConnection tracks disconnect on failed style save, invokes desktop bridge recovery, and triggers SSE reconnect", async () => {
  let backendUp = false;
  let bridgeRecoverCalls = 0;

  const restore = installGlobals(async (input) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url === "http://127.0.0.1:65100/backend/recover") {
      bridgeRecoverCalls += 1;
      backendUp = true;
      return new Response(
        JSON.stringify({ status: "recovered", url: "http://127.0.0.1:4242", attached: false }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }
    if (!backendUp) {
      throw new TypeError("Failed to fetch");
    }
    if (url === "/api/v1/health") {
      return new Response(JSON.stringify({ status: "ok", version: "2.0.17" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    if (url === "/api/v1/ui-style") {
      return new Response(JSON.stringify({ style: "minimal", presets: [], agents: [] }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }
    return new Response("not found", { status: 404 });
  });

  try {
    resetGlobalEventsForTest();
    resetBackendConnectionForTest();
    setDesktopBridgeForTest(null);

    let reconnectCount = 0;
    const unsubApp = subscribeGlobalEvents({
      onReconnect: () => {
        reconnectCount += 1;
      },
    });
    const stopMonitor = startBackendConnectionMonitor();

    assert.equal(FakeEventSource.instances.length, 1);
    FakeEventSource.instances[0].emit("ready", '{"scope":"global"}');
    assert.equal(getBackendConnectionState().status, "connected");

    // Failed style toggle immediately marks backend disconnected
    await assert.rejects(() => api.setUIStyle("minimal"));
    assert.equal(getBackendConnectionState().status, "disconnected");

    // Enable desktop bridge and click retry: bridge recovers backend, health succeeds, SSE reconnects
    setDesktopBridgeForTest({
      bridgeUrl: "http://127.0.0.1:65100",
      token: "tok-123",
      platform: "windows",
      canOpenSettings: false,
      supportsUpdate: true,
    });

    const ok = await retryBackendConnection();
    assert.equal(ok, true);
    assert.equal(bridgeRecoverCalls, 1);
    assert.equal(getBackendConnectionState().status, "connected");
    assert.equal(getBackendConnectionState().recoveredSeq, 1);

    // Forced SSE reconnect preserves prior opened state so App's onReconnect fires to reload UI style
    assert.equal(FakeEventSource.instances.length, 2);
    FakeEventSource.instances[1].emit("ready", '{"scope":"global"}');
    assert.equal(reconnectCount, 1);

    // Retry style toggle now succeeds
    const snap = await api.setUIStyle("minimal");
    assert.equal(snap.style, "minimal");

    stopMonitor();
    unsubApp();
  } finally {
    setDesktopBridgeForTest(null);
    resetBackendConnectionForTest();
    resetGlobalEventsForTest();
    restore();
  }
});

test("backendConnection enters calm reconnecting state during server_handover and recovers on ready", () => {
  const restore = installGlobals(async () => {
    return new Response(JSON.stringify({ status: "ok" }), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  });

  try {
    resetGlobalEventsForTest();
    resetBackendConnectionForTest();
    const stopMonitor = startBackendConnectionMonitor();
    const es = FakeEventSource.instances[0];
    es.emit("ready", '{"scope":"global"}');

    es.emit("server_handover", "{}");
    const mid = getBackendConnectionState();
    assert.equal(mid.status, "reconnecting");
    assert.equal(mid.handoverInProgress, true);

    es.emit("ready", '{"scope":"global"}');
    const after = getBackendConnectionState();
    assert.equal(after.status, "connected");
    assert.equal(after.handoverInProgress, false);
    assert.equal(after.recoveredSeq, 1);

    stopMonitor();
  } finally {
    resetBackendConnectionForTest();
    resetGlobalEventsForTest();
    restore();
  }
});
