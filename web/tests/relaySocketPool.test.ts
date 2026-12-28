import assert from "node:assert/strict";
import test from "node:test";
import { RelaySocketPool, relaySocketKey } from "../src/lib/relaySocketPool.ts";
import type { RelayHostState } from "../src/lib/relayClientHelpers.ts";

class FakeWebSocket {
  static CONNECTING = 0;
  static OPEN = 1;
  static CLOSING = 2;
  static CLOSED = 3;

  readyState = FakeWebSocket.CONNECTING;
  url: string;
  sent: string[] = [];
  private handlers = new Map<string, Array<(ev: unknown) => void>>();

  constructor(url: string) {
    this.url = url;
  }

  addEventListener(type: string, fn: (ev: unknown) => void) {
    const list = this.handlers.get(type) ?? [];
    list.push(fn);
    this.handlers.set(type, list);
  }

  send(data: string) {
    this.sent.push(data);
  }

  close(code = 1000) {
    this.readyState = FakeWebSocket.CLOSED;
    this.emit("close", { code });
  }

  triggerOpen() {
    this.readyState = FakeWebSocket.OPEN;
    this.emit("open", {});
  }

  triggerMessage(data: string) {
    this.emit("message", { data });
  }

  private emit(type: string, ev: unknown) {
    for (const fn of this.handlers.get(type) ?? []) fn(ev);
  }
}

function makeHost(deviceId: string, relayUrl: string, token = ""): RelayHostState {
  return {
    deviceId,
    deviceName: deviceId,
    relayUrl,
    token,
    signPubB64: "pub",
    fingerprint: "fp",
    pairedAt: "2026-01-01T00:00:00Z",
    online: false,
    statusKnown: false,
    sessionReady: false,
  };
}

test("relaySocketKey normalizes trailing slashes and tokens", () => {
  assert.equal(relaySocketKey("https://r.example.com///", "tok"), "https://r.example.com|tok");
  assert.equal(relaySocketKey("https://r.example.com"), "https://r.example.com|");
});

test("RelaySocketPool multiplexes hosts sharing a relay, sends watch, and handles disabled state", async () => {
  const prevWS = globalThis.WebSocket;
  (globalThis as unknown as { WebSocket: typeof FakeWebSocket }).WebSocket = FakeWebSocket;
  try {
    const created: FakeWebSocket[] = [];
    const envelopes: unknown[] = [];
    const closedKeys: string[] = [];
    let disabled = false;
    const hosts = [
      makeHost("dev-a", "https://relay.example.com/"),
      makeHost("dev-b", "https://relay.example.com"),
    ];
    const pool = new RelaySocketPool({
      isDisabled: () => disabled,
      getHosts: () => hosts,
      onEnvelope: (env) => envelopes.push(env),
      onSocketClosed: (k) => closedKeys.push(k),
      onStateChange: () => {},
      createSocket: (url) => {
        const ws = new FakeWebSocket(url);
        created.push(ws);
        return ws as unknown as WebSocket;
      },
    });

    pool.ensureForAllHosts();
    assert.equal(created.length, 1);
    assert.equal(pool.hasEverConnected, false);

    created[0].triggerOpen();
    assert.equal(pool.hasEverConnected, true);
    assert.equal(created[0].sent.length, 1);
    assert.deepEqual(JSON.parse(created[0].sent[0]), { op: "watch", deviceIds: ["dev-a", "dev-b"] });

    created[0].triggerMessage(JSON.stringify({ op: "device_status", deviceId: "dev-a", online: true }));
    assert.equal(envelopes.length, 1);

    disabled = true;
    await assert.rejects(() => pool.openOrGet("https://relay.example.com"));
    pool.closeAll();
    assert.deepEqual(closedKeys, ["https://relay.example.com|"]);
  } finally {
    globalThis.WebSocket = prevWS;
  }
});

test("RelaySocketPool isolates invalid relay URLs and ignores stale socket close events", async () => {
  const prevWS = globalThis.WebSocket;
  (globalThis as unknown as { WebSocket: typeof FakeWebSocket }).WebSocket = FakeWebSocket;
  try {
    const created: FakeWebSocket[] = [];
    const closedKeys: string[] = [];
    const hosts = [
      makeHost("dev-bad", "https://[fe80::1%eth0]:8443"),
      makeHost("dev-good", "https://good.example.com"),
    ];
    const pool = new RelaySocketPool({
      isDisabled: () => false,
      getHosts: () => hosts,
      onEnvelope: () => {},
      onSocketClosed: (k) => closedKeys.push(k),
      onStateChange: () => {},
      createSocket: (url) => {
        const ws = new FakeWebSocket(url);
        created.push(ws);
        return ws as unknown as WebSocket;
      },
    });

    // Invalid URL rejects asynchronously instead of aborting the host loop.
    assert.doesNotThrow(() => pool.ensureForAllHosts());
    await new Promise<void>((r) => setImmediate(r));
    assert.equal(created.length, 1);
    assert.equal(created[0].url, "wss://good.example.com/relay/client");

    // Simulate a replacement socket taking over before the old socket emits close.
    const oldWs = created[0];
    oldWs.triggerOpen();
    const newWs = new FakeWebSocket(oldWs.url);
    newWs.readyState = FakeWebSocket.OPEN;
    pool.sockets.set("https://good.example.com|", newWs as unknown as WebSocket);

    oldWs.close();
    assert.deepEqual(closedKeys, []);
    assert.equal(pool.sockets.get("https://good.example.com|"), newWs as unknown as WebSocket);
    pool.clearReconnectTimers();
  } finally {
    globalThis.WebSocket = prevWS;
  }
});
