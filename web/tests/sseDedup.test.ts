import assert from "node:assert/strict";
import test from "node:test";
import { resetGlobalEventsForTest, subscribeGlobalEvents, subscribeTopicEvents } from "../src/lib/api.ts";
import { relayClient } from "../src/lib/relayClient.ts";
import {
  setDesktopBridgeForTest,
  subscribeDesktopNotificationClicks,
  subscribeDesktopUpdateEvents,
} from "../src/lib/desktopBridge.ts";

class FakeEventSource {
  static readonly CLOSED = 2;
  static instances: FakeEventSource[] = [];
  readonly url: string;
  readyState = 1;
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
    this.readyState = 2;
  }
}

function installFakeEventSource() {
  const orig = (globalThis as Record<string, unknown>).EventSource;
  FakeEventSource.instances = [];
  (globalThis as Record<string, unknown>).EventSource = FakeEventSource;
  return () => {
    (globalThis as Record<string, unknown>).EventSource = orig;
    FakeEventSource.instances = [];
  };
}

test("subscribeGlobalEvents shares a single EventSource across subscribers with ref-counted lifecycle", async () => {
  const restore = installFakeEventSource();
  try {
    resetGlobalEventsForTest();

    let readyA = 0;
    let reconnectA = 0;
    let handoversA = 0;
    let readyB = 0;
    let reconnectB = 0;
    let handoversB = 0;
    let updatedTopicId = "";

    const unsubA = subscribeGlobalEvents({
      onReady: () => {
        readyA += 1;
      },
      onReconnect: () => {
        reconnectA += 1;
      },
      onServerHandover: () => {
        handoversA += 1;
      },
      onTopicUpdated: (t) => {
        updatedTopicId = t.id;
      },
    });
    const unsubB = subscribeGlobalEvents({
      onReady: () => {
        readyB += 1;
      },
      onReconnect: () => {
        reconnectB += 1;
      },
      onServerHandover: () => {
        handoversB += 1;
      },
    });

    assert.equal(FakeEventSource.instances.length, 1);
    const es = FakeEventSource.instances[0];
    assert.equal(es.url, "/api/v1/events");

    // Initial ready notifies both subscribers
    es.emit("ready", '{"scope":"global"}');
    assert.equal(readyA, 1);
    assert.equal(readyB, 1);
    assert.equal(reconnectA, 0);

    // Late subscriber receives async onReady without opening a second EventSource
    let readyC = 0;
    const unsubC = subscribeGlobalEvents({
      onReady: () => {
        readyC += 1;
      },
    });
    assert.equal(FakeEventSource.instances.length, 1);
    await new Promise<void>((r) => queueMicrotask(r));
    assert.equal(readyC, 1);

    // Malformed JSON does not throw or break subsequent events
    es.emit("topic_updated", "{bad-json");
    es.emit("topic_updated", JSON.stringify({ id: "t-42" }));
    assert.equal(updatedTopicId, "t-42");

    // Subsequent ready triggers onReconnect
    es.emit("ready", '{"scope":"global"}');
    assert.equal(reconnectA, 1);
    assert.equal(reconnectB, 1);

    // server_handover fans out to all
    es.emit("server_handover", "{}");
    assert.equal(handoversA, 1);
    assert.equal(handoversB, 1);

    // Unsubscribing some subscribers keeps shared EventSource alive until last leaves
    unsubA();
    unsubC();
    assert.equal(es.closed, false);

    unsubB();
    assert.equal(es.closed, true);

    // Next subscription opens a fresh EventSource
    const unsubD = subscribeGlobalEvents({});
    assert.equal(FakeEventSource.instances.length, 2);
    unsubD();
    assert.equal(FakeEventSource.instances[1].closed, true);
  } finally {
    resetGlobalEventsForTest();
    restore();
  }
});

test("desktopBridge shares a single EventSource across update and notification subscriptions", () => {
  const restore = installFakeEventSource();
  try {
    setDesktopBridgeForTest({
      bridgeUrl: "http://127.0.0.1:65040",
      token: "secret-tok",
      platform: "darwin",
      canOpenSettings: true,
      supportsUpdate: true,
    });

    let updateVersion = "";
    let modalOpens = 0;
    let clickedTopic = "";

    const unsubUpdate = subscribeDesktopUpdateEvents({
      onUpdateState: (st) => {
        updateVersion = st.latestVersion ?? "";
      },
      onOpenModal: () => {
        modalOpens += 1;
      },
    });
    const unsubClick = subscribeDesktopNotificationClicks((ev) => {
      clickedTopic = ev.topicId ?? "";
    });

    assert.equal(FakeEventSource.instances.length, 1);
    const es = FakeEventSource.instances[0];
    assert.equal(es.url, "http://127.0.0.1:65040/events?token=secret-tok");

    es.emit("update_state", JSON.stringify({ latestVersion: "v2.1.0" }));
    es.emit("open_update_modal", "{}");
    es.emit("notification_click", JSON.stringify({ topicId: "tp-9" }));

    assert.equal(updateVersion, "v2.1.0");
    assert.equal(modalOpens, 1);
    assert.equal(clickedTopic, "tp-9");

    unsubUpdate();
    assert.equal(es.closed, false);
    unsubClick();
    assert.equal(es.closed, true);
  } finally {
    setDesktopBridgeForTest(null);
    restore();
  }
});

test("subscribeGlobalEvents dispatches projects_changed with projects list and deletedProjectId", () => {
  const restore = installFakeEventSource();
  try {
    resetGlobalEventsForTest();
    let seenCount = -1;
    let deletedId = "";
    const unsub = subscribeGlobalEvents({
      onProjectsChanged: ({ projects, deletedProjectId }) => {
        seenCount = projects?.length ?? -1;
        deletedId = deletedProjectId ?? "";
      },
    });
    const es = FakeEventSource.instances[0];
    es.emit(
      "projects_changed",
      JSON.stringify({
        projects: [{ id: "p1", name: "demo", path: "/tmp/demo", createdAt: "2026-01-01T00:00:00Z" }],
        deletedProjectId: "p2",
      }),
    );
    assert.equal(seenCount, 1);
    assert.equal(deletedId, "p2");
    unsub();
  } finally {
    resetGlobalEventsForTest();
    restore();
  }
});

test("SSE resync dispatches to onResync and falls back to onReconnect for both topic and global streams", () => {
  const restore = installFakeEventSource();
  try {
    resetGlobalEventsForTest();

    let topicResyncExplicit = 0;
    let topicReconnectExplicit = 0;
    const unsubTopic1 = subscribeTopicEvents("tp-1", {
      onResync: () => { topicResyncExplicit += 1; },
      onReconnect: () => { topicReconnectExplicit += 1; },
    });
    const es1 = FakeEventSource.instances[0];
    es1.emit("resync", '{"reason":"lagged","topicId":"tp-1"}');
    assert.equal(topicResyncExplicit, 1);
    assert.equal(topicReconnectExplicit, 0);
    unsubTopic1();

    let topicFallbackReconnect = 0;
    const unsubTopic2 = subscribeTopicEvents("tp-2", {
      onReconnect: () => { topicFallbackReconnect += 1; },
    });
    const es2 = FakeEventSource.instances[1];
    es2.emit("resync", '{"reason":"lagged","topicId":"tp-2"}');
    assert.equal(topicFallbackReconnect, 1);
    unsubTopic2();

    const topicErrors: boolean[] = [];
    const unsubTopicErr = subscribeTopicEvents("tp-err", {
      onError: ({ closed }) => topicErrors.push(closed),
    });
    const esErr = FakeEventSource.instances[2];
    esErr.readyState = 0;
    esErr.emit("error", "");
    esErr.readyState = 2;
    esErr.emit("error", "");
    assert.deepEqual(topicErrors, [false, true]);
    unsubTopicErr();

    let globalResync = 0;
    let globalFallbackReconnect = 0;
    const unsubGlobal1 = subscribeGlobalEvents({
      onResync: () => { globalResync += 1; },
    });
    const unsubGlobal2 = subscribeGlobalEvents({
      onReconnect: () => { globalFallbackReconnect += 1; },
    });
    const esGlobal = FakeEventSource.instances[3];
    esGlobal.emit("resync", '{"reason":"lagged","scope":"global"}');
    assert.equal(globalResync, 1);
    assert.equal(globalFallbackReconnect, 1);
    unsubGlobal1();
    unsubGlobal2();
  } finally {
    resetGlobalEventsForTest();
    restore();
  }
});

test("remote relay SSE auto-reconnects after single-stream sse_close and honors explicit unsubscribe", async () => {
  resetGlobalEventsForTest();
  const origIsRemote = relayClient.isRemoteMode.bind(relayClient);
  const origGetActiveHostId = relayClient.getActiveHostId.bind(relayClient);
  const origOpenSSE = relayClient.openSSE.bind(relayClient);

  type OpenedStream = {
    path: string;
    onEvent: (eventName: string, data: string) => void;
    onClose?: () => void;
    closedByClient: boolean;
  };
  const opened: OpenedStream[] = [];

  (relayClient as unknown as Record<string, unknown>).isRemoteMode = () => true;
  (relayClient as unknown as Record<string, unknown>).getActiveHostId = () => "host-1";
  (relayClient as unknown as Record<string, unknown>).openSSE = (
    path: string,
    onEvent: (eventName: string, data: string) => void,
    onClose?: () => void,
  ) => {
    const rec: OpenedStream = { path, onEvent, onClose, closedByClient: false };
    opened.push(rec);
    return () => {
      rec.closedByClient = true;
    };
  };

  try {
    let topicReady = 0;
    let topicReconnect = 0;
    const unsubTopic = subscribeTopicEvents("tp-remote", {
      onReady: () => { topicReady += 1; },
      onReconnect: () => { topicReconnect += 1; },
    });

    let globalReady = 0;
    let globalReconnect = 0;
    const unsubGlobal = subscribeGlobalEvents({
      onReady: () => { globalReady += 1; },
      onReconnect: () => { globalReconnect += 1; },
    });

    assert.equal(opened.length, 2);
    opened[0].onEvent("ready", '{"topicId":"tp-remote"}');
    opened[1].onEvent("ready", '{"scope":"global"}');
    assert.equal(topicReady, 1);
    assert.equal(globalReady, 1);

    // Simulate remote daemon closing both individual SSE streams while relay session stays ready.
    opened[0].onClose?.();
    opened[1].onClose?.();

    await new Promise((r) => setTimeout(r, 300));
    assert.equal(opened.length, 4, "expected both topic and global remote SSE streams to auto-reopen");

    opened[2].onEvent("ready", '{"topicId":"tp-remote"}');
    opened[3].onEvent("ready", '{"scope":"global"}');
    assert.equal(topicReconnect, 1);
    assert.equal(globalReconnect, 1);

    // Explicit unsubscribe must close active streams and prevent any future reconnects.
    unsubTopic();
    unsubGlobal();
    assert.equal(opened[2].closedByClient, true);
    assert.equal(opened[3].closedByClient, true);

    opened[2].onClose?.();
    opened[3].onClose?.();
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(opened.length, 4, "explicitly unsubscribed streams must never reopen");
  } finally {
    resetGlobalEventsForTest();
    (relayClient as unknown as Record<string, unknown>).isRemoteMode = origIsRemote;
    (relayClient as unknown as Record<string, unknown>).getActiveHostId = origGetActiveHostId;
    (relayClient as unknown as Record<string, unknown>).openSSE = origOpenSSE;
  }
});
