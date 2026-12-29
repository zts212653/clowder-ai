import assert from "node:assert/strict";
import test from "node:test";
import {
  b64uDecode,
  b64uEncode,
  buildHandshakeInitTranscript,
  buildHandshakeRespTranscript,
  computePairProof,
  formatFingerprint,
  generateClientIdentity,
  generateEphemeralECDH,
  parsePairingInput,
  signRawECDSA,
  verifyRawECDSA,
} from "../src/lib/relayCrypto.ts";

test("ECDSA P-256 identity sign & verify roundtrip matches IEEE P1363 64-byte format", async () => {
  const id = await generateClientIdentity();
  assert.equal(id.clientId.length, 16);
  const pubRaw = b64uDecode(id.signPubB64);
  assert.equal(pubRaw.length, 65);
  assert.equal(pubRaw[0], 0x04);

  const msg = buildHandshakeInitTranscript("0123456789abcdef", id.clientId, "eph", "nonce");
  const sig = await signRawECDSA(id.privateKey, msg);
  assert.equal(sig.length, 64);

  assert.equal(await verifyRawECDSA(pubRaw, msg, sig), true);
  assert.equal(await verifyRawECDSA(pubRaw, new TextEncoder().encode("tampered"), sig), false);
});

test("parsePairingInput extracts fragment payload and rejects malformed inputs", () => {
  const payload = {
    v: 1,
    relay: "https://clowder.example.com/",
    token: "abc123",
    deviceId: "8f3ac91d2b047e11",
    deviceName: "Mac Mini",
    signPub: "B" + "A".repeat(86),
    pairSecret: "C".repeat(43),
  };
  const encoded = b64uEncode(new TextEncoder().encode(JSON.stringify(payload)));
  const parsed = parsePairingInput(`https://clowder.example.com/#pair=${encoded}`);
  assert.ok(parsed);
  assert.equal(parsed.relay, "https://clowder.example.com");
  assert.equal(parsed.deviceId, payload.deviceId);
  assert.equal(parsed.deviceName, "Mac Mini");
  assert.equal(parsed.token, "abc123");
  assert.equal(formatFingerprint(parsed.deviceId), "8F3A · C91D · 2B04 · 7E11");

  assert.equal(parsePairingInput("not-a-valid-pair"), null);
  assert.equal(parsePairingInput("https://example.com/#pair=!!!"), null);
});

test("HMAC pairProof and ephemeral ECDH + HKDF transcript derivation succeed", async () => {
  const secret = new Uint8Array(32).fill(7);
  const ephA = await generateEphemeralECDH();
  const ephB = await generateEphemeralECDH();
  assert.equal(b64uDecode(ephA.publicRawB64).length, 65);

  const t1 = buildHandshakeInitTranscript("dev1", "cli1", ephA.publicRawB64, "n1");
  const proof1 = await computePairProof(secret, t1);
  const proof2 = await computePairProof(secret, t1);
  assert.equal(proof1.length, 32);
  assert.equal(b64uEncode(proof1), b64uEncode(proof2));

  const t2 = buildHandshakeRespTranscript("dev1", "cli1", ephA.publicRawB64, "n1", ephB.publicRawB64, "n2");
  assert.ok(t2.length > t1.length);
});

test("relayClient.getSnapshot returns a referentially stable snapshot for useSyncExternalStore", async () => {
  const { relayClient } = await import("../src/lib/relayClient.ts");
  const snap1 = relayClient.getSnapshot();
  const snap2 = relayClient.getSnapshot();
  assert.equal(Object.is(snap1, snap2), true);
  assert.equal(snap1.hosts, snap2.hosts);
});

test("relayClient serializes concurrent outbound frames and inbound burst + session_close", async () => {
  const { relayClient } = await import("../src/lib/relayClient.ts");
  const mgr = relayClient as unknown as {
    hosts: Map<string, Record<string, unknown>>;
    sockets: Map<string, unknown>;
    sessions: Map<string, Record<string, unknown>>;
    sessionById: Map<string, Record<string, unknown>>;
    sendEncrypted: (sess: Record<string, unknown>, frame: Record<string, unknown>) => Promise<void>;
    handleEnvelope: (env: Record<string, unknown>) => Promise<void>;
  };

  const sentSeqs: number[] = [];
  const fakeWS = {
    readyState: 1,
    send(raw: string) {
      const parsed = JSON.parse(raw) as { seq?: number };
      if (typeof parsed.seq === "number") sentSeqs.push(parsed.seq);
    },
  };

  let sendCounter = 0;
  let recvSeq = 0;
  const fakeCipher = {
    async sealBytes(pt: Uint8Array) {
      const obj = JSON.parse(new TextDecoder().decode(pt));
      const seq = ++sendCounter;
      // Earlier frames intentionally finish slower than later frames to force a race if unserialized.
      const delayMs = obj.id === "slow-1" ? 25 : obj.id === "slow-2" ? 15 : 1;
      await new Promise((r) => setTimeout(r, delayMs));
      return { seq, ctB64: JSON.stringify(obj) };
    },
    async openJson(seq: number, ctB64: string) {
      if (seq <= recvSeq) throw new Error("replayed or out-of-order frame");
      const delayMs = seq === 1 ? 25 : 2;
      await new Promise((r) => setTimeout(r, delayMs));
      recvSeq = seq;
      return JSON.parse(ctB64);
    },
  };

  const deviceId = "dev-order-test";
  const sessionId = "sess-order-test";
  const relayUrl = "https://relay.example.com";
  const sockKey = `${relayUrl}|`;

  const sseEvents: string[] = [];
  let httpResolved: { status: number } | null = null;
  let httpRejected: Error | null = null;
  const httpPromise = new Promise<void>((resolve) => {
    const sess = {
      deviceId,
      sessionId,
      cipher: fakeCipher,
      pendingHttp: new Map([
        [
          "req-1",
          {
            resolve: (res: { status: number }) => {
              httpResolved = res;
              resolve();
            },
            reject: (err: Error) => {
              httpRejected = err;
              resolve();
            },
            timer: setTimeout(() => {}, 10_000),
          },
        ],
      ]),
      sseStreams: new Map([
        [
          "sse-1",
          {
            id: "sse-1",
            path: "/api/v1/topics/t1/events",
            buffer: "",
            onEvent: (name: string, data: string) => sseEvents.push(`${name}:${data}`),
          },
        ],
      ]),
      sendChain: Promise.resolve(),
      recvChain: Promise.resolve(),
    };

    mgr.hosts.set(deviceId, {
      deviceId,
      deviceName: "Test Host",
      relayUrl,
      signPubB64: "",
      fingerprint: "",
      pairedAt: "",
      online: true,
      statusKnown: true,
      sessionReady: true,
    });
    mgr.sockets.set(sockKey, fakeWS);
    mgr.sessions.set(deviceId, sess);
    mgr.sessionById.set(sessionId, sess);

    // 1. Fire concurrent outbound sends with inverted encryption latency.
    void Promise.all([
      mgr.sendEncrypted(sess, { t: "http_req", id: "slow-1" }),
      mgr.sendEncrypted(sess, { t: "http_req", id: "slow-2" }),
      mgr.sendEncrypted(sess, { t: "ping", id: "fast-3" }),
      mgr.sendEncrypted(sess, { t: "ping", id: "fast-4" }),
    ]).then(async () => {
      // 2. Deliver burst of inbound frames (slow SSE chunk #1, fast SSE chunk #2, http_res #3)
      //    immediately followed by session_close.
      await mgr.handleEnvelope({
        op: "frame",
        sessionId,
        seq: 1,
        ct: JSON.stringify({ t: "sse_chunk", id: "sse-1", chunk: "event: message_created\ndata: 1\n\n" }),
      });
      await mgr.handleEnvelope({
        op: "frame",
        sessionId,
        seq: 2,
        ct: JSON.stringify({ t: "sse_chunk", id: "sse-1", chunk: "event: message_done\ndata: 2\n\n" }),
      });
      await mgr.handleEnvelope({
        op: "frame",
        sessionId,
        seq: 3,
        ct: JSON.stringify({ t: "http_res", id: "req-1", status: 201, headers: {}, bodyB64: btoa("{}") }),
      });
      await mgr.handleEnvelope({
        op: "session_close",
        sessionId,
        error: "session_closed",
      });
    });
  });

  try {
    await httpPromise;
    assert.deepEqual(sentSeqs, [1, 2, 3, 4]);
    assert.deepEqual(sseEvents, ["message_created:1", "message_done:2"]);
    assert.equal(httpRejected, null);
    assert.equal(httpResolved?.status, 201);
  } finally {
    mgr.hosts.delete(deviceId);
    mgr.sockets.delete(sockKey);
    mgr.sessions.delete(deviceId);
    mgr.sessionById.delete(sessionId);
  }
});

test("req() in remote mode preserves relay error message instead of desktop local-service wording", async () => {
  const { relayClient } = await import("../src/lib/relayClient.ts");
  const { req, ApiError } = await import("../src/lib/api/client.ts");
  const origIsRemote = relayClient.isRemoteMode.bind(relayClient);
  const origRequest = relayClient.request.bind(relayClient);
  (relayClient as unknown as Record<string, unknown>).isRemoteMode = () => true;
  (relayClient as unknown as Record<string, unknown>).request = async () => {
    throw new Error("远程请求超时");
  };
  try {
    await assert.rejects(
      () => req("/api/v1/topics/t1/messages", { method: "POST", body: "{}" }),
      (err: unknown) => {
        assert.ok(err instanceof ApiError);
        assert.equal(err.code, "timeout");
        assert.equal(err.message, "远程请求超时");
        return true;
      },
    );
    (relayClient as unknown as Record<string, unknown>).request = async () => {
      throw new Error("目标电脑当前离线");
    };
    await assert.rejects(
      () => req("/api/v1/topics/t1/messages", { method: "POST", body: "{}" }),
      (err: unknown) => {
        assert.ok(err instanceof ApiError);
        assert.equal(err.code, "network_error");
        assert.equal(err.message, "目标电脑当前离线");
        return true;
      },
    );
  } finally {
    (relayClient as unknown as Record<string, unknown>).isRemoteMode = origIsRemote;
    (relayClient as unknown as Record<string, unknown>).request = origRequest;
  }
});

test("empty owned-device snapshot forgets linked hosts but preserves manual pairings", async () => {
  const { relayClient } = await import("../src/lib/relayClient.ts");
  const { loadPairedHosts } = await import("../src/lib/relayCrypto.ts");
  const { hosts } = relayClient as unknown as { hosts: Map<string, object> };
  hosts.set("manual", { deviceId: "manual", relayUrl: "", pairedAt: new Date().toISOString() });
  const node = {
    deviceId: "linked", name: "Laptop", fingerprint: "fp", signPub: "pub",
    addedAt: "2026-12-20T00:00:00Z", status: "offline" as const, lanAddrs: [], manualLanAddrs: [],
  };
  try {
    await relayClient.syncOwnedNodes([node]);
    await relayClient.renameHost("linked", "Renamed");
    const saved = (await loadPairedHosts()).find((h) => h.deviceId === "linked");
    assert.ok(saved);
    hosts.set("linked", saved);
    await relayClient.syncOwnedNodes([]);
    assert.deepEqual([...hosts.keys()], ["manual"]);
    assert.ok(!(await loadPairedHosts()).some((h) => h.deviceId === "linked"));
  } finally {
    await relayClient.removeHost("manual");
    await relayClient.removeHost("linked");
  }
});

test("timed-out direct request probes and resets only the direct session", async (t) => {
  const { relayClient } = await import("../src/lib/relayClient.ts");
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const mgr = relayClient as unknown as Record<string, Map<string, unknown>>;
  const direct = { readyState: 1, send: t.mock.fn(), close: t.mock.fn() };
  const relay = { ...direct, close: t.mock.fn() };
  const deviceId = "direct-test";
  const sess = {
    deviceId, sessionId: "sid", directWs: direct, sendChain: Promise.resolve(),
    pendingHttp: new Map(), sseStreams: new Map(), cipher: { sealBytes: async () => ({ seq: 1, ctB64: "x" }) },
  };
  mgr.hosts.set(deviceId, { deviceId, relayUrl: "https://test" });
  mgr.sessions.set(deviceId, sess);
  mgr.sessionById.set("sid", sess);
  mgr.sockets.set("https://test|", relay);
  const flush = () => new Promise<void>((resolve) => setImmediate(resolve));
  try {
    const timeout = assert.rejects(relayClient.request("/api/v1/health", { timeoutMs: 10 }, deviceId), /超时|timed out/);
    await flush();
    t.mock.timers.tick(10);
    await timeout;
    await flush();
    assert.equal(direct.send.mock.callCount(), 2);
    t.mock.timers.tick(4000);
    await flush();
    assert.equal(relay.close.mock.callCount(), 0);
    assert.equal(direct.close.mock.callCount(), 1);
    assert.equal(mgr.sessions.has(deviceId), false);
  } finally {
    mgr.sockets.delete("https://test|");
    await relayClient.removeHost(deviceId);
  }
});

test("desktop relay handshake signs via local daemon endpoint without WebCrypto identity storage", async () => {
  const { relayClient } = await import("../src/lib/relayClient.ts");
  const { buildHandshakeInitBundle } = await import("../src/lib/relayClientHelpers.ts");
  const { signLocalDeviceHandshake } = await import("../src/lib/relayLanTunnel.ts");
  const mgr = relayClient as unknown as { relayShell: boolean; identity: unknown };
  const origFetch = globalThis.fetch;
  const origShell = mgr.relayShell;
  const origId = mgr.identity;
  mgr.relayShell = false;
  mgr.identity = null;

  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    assert.equal(String(input), "/api/v1/devices/handshake-sign");
    const body = JSON.parse(String(init?.body ?? "{}")) as { deviceId: string; clientEphPub: string; clientNonce: string };
    assert.equal(body.deviceId, "36df64e93f8b57fa");
    assert.equal(b64uDecode(body.clientEphPub).length, 65);
    assert.equal(b64uDecode(body.clientNonce).length, 16);
    return new Response(JSON.stringify({
      clientId: "a1b2c3d4e5f60718", clientSignPub: "B" + "A".repeat(86), sig: "S".repeat(86),
    }), { status: 200 });
  }) as typeof fetch;

  try {
    const bundle = await buildHandshakeInitBundle(
      signLocalDeviceHandshake,
      "36df64e93f8b57fa",
      new Uint8Array(32).fill(9),
      { clientName: "MacMini", clientKind: "desktop" },
    );
    assert.equal(bundle.clientId, "a1b2c3d4e5f60718");
    assert.equal(bundle.payload.sig, "S".repeat(86));
    assert.ok(bundle.payload.pairProof);
    assert.equal(mgr.identity, null);
  } finally {
    globalThis.fetch = origFetch;
    mgr.relayShell = origShell;
    mgr.identity = origId;
  }
});

test("relayClient fullControl tiering separates owned desktop hosts from legacy hosts and mobile shell", async () => {
  const { relayClient } = await import("../src/lib/relayClient.ts");
  const mgr = relayClient as unknown as {
    relayShell: boolean;
    activeHostId: string;
    hosts: Map<string, Record<string, unknown>>;
    sessions: Map<string, Record<string, unknown>>;
  };
  const origShell = mgr.relayShell;
  const origActive = mgr.activeHostId;
  try {
    // Local mode -> full control, not restricted.
    mgr.relayShell = false;
    mgr.activeHostId = "";
    assert.equal(relayClient.isFullControlMode(), true);
    assert.equal(relayClient.isRestrictedRemoteMode(), false);

    // Owned desktop host with server-confirmed fullControl=true -> full control.
    mgr.hosts.set("owned-mac", { deviceId: "owned-mac", fullControl: true });
    mgr.activeHostId = "owned-mac";
    assert.equal(relayClient.isFullControlMode(), true);
    assert.equal(relayClient.isRestrictedRemoteMode(), false);

    // Legacy / unconfirmed host -> restricted remote.
    mgr.hosts.set("legacy-mac", { deviceId: "legacy-mac", fullControl: false });
    mgr.activeHostId = "legacy-mac";
    assert.equal(relayClient.isFullControlMode(), false);
    assert.equal(relayClient.isRestrictedRemoteMode(), true);

    // Mobile relay shell -> always restricted even if host has fullControl flag.
    mgr.relayShell = true;
    mgr.activeHostId = "owned-mac";
    assert.equal(relayClient.isFullControlMode(), false);
    assert.equal(relayClient.isRestrictedRemoteMode(), true);
  } finally {
    mgr.hosts.delete("owned-mac");
    mgr.hosts.delete("legacy-mac");
    mgr.sessions.delete("owned-mac");
    mgr.sessions.delete("legacy-mac");
    mgr.relayShell = origShell;
    mgr.activeHostId = origActive;
  }
});

test("routeDecryptedTunnelFrame delivers binary and text ws_msg frames and cleans up on ws_close", async () => {
  const { routeDecryptedTunnelFrame } = await import("../src/lib/relayClientHelpers.ts");
  const { b64StdEncode } = await import("../src/lib/relayCrypto.ts");
  const received: Array<string | Uint8Array> = [];
  let closedReason: string | undefined;
  const wsStreams = new Map([
    [
      "ws-1",
      {
        id: "ws-1",
        path: "/api/v1/terminals/t1/ws",
        onMessage: (data: string | Uint8Array) => received.push(data),
        onClose: (reason?: string) => { closedReason = reason ?? ""; },
      },
    ],
  ]);
  const sess = {
    pendingHttp: new Map(),
    sseStreams: new Map(),
    wsStreams,
  } as unknown as Parameters<typeof routeDecryptedTunnelFrame>[0];

  await routeDecryptedTunnelFrame(sess, {
    t: "ws_msg",
    id: "ws-1",
    bin: true,
    bodyB64: b64StdEncode(new Uint8Array([1, 2, 3])),
  });
  await routeDecryptedTunnelFrame(sess, {
    t: "ws_msg",
    id: "ws-1",
    bin: false,
    bodyB64: b64StdEncode(new TextEncoder().encode("hello")),
  });
  await routeDecryptedTunnelFrame(sess, {
    t: "ws_close",
    id: "ws-1",
    error: "eof",
  });

  assert.equal(received.length, 2);
  assert.ok(received[0] instanceof Uint8Array);
  assert.deepEqual(Array.from(received[0] as Uint8Array), [1, 2, 3]);
  assert.equal(received[1], "hello");
  assert.equal(closedReason, "eof");
  assert.equal(wsStreams.size, 0);
});

test("resolveRelayOrigin keeps relay PWA mode and preserves identity during transient 502/offline boots", async () => {
  const { resolveRelayOrigin } = await import("../src/lib/relayClientHelpers.ts");
  const { loadOrCreateClientIdentity } = await import("../src/lib/relayCrypto.ts");
  const { relayClient } = await import("../src/lib/relayClient.ts");
  const mgr = relayClient as unknown as {
    relayShell: boolean;
    activeHostId: string;
    wakeInstalled: boolean;
  };
  const origWindow = globalThis.window;
  const origFetch = globalThis.fetch;
  const origShell = mgr.relayShell;
  const origActive = mgr.activeHostId;
  const origWake = mgr.wakeInstalled;

  const setHost = (hostname: string, hash = "") => {
    Object.defineProperty(globalThis, "window", {
      value: {
        location: { hostname, pathname: "/", search: "", hash },
        history: { replaceState: () => {} },
        addEventListener: () => {},
        removeEventListener: () => {},
      },
      configurable: true,
      writable: true,
    });
  };

  try {
    // 1. Remote relay domain returning 502 while restarting must stay relayShell and NOT wipe identity.
    setHost("clowder.shrc.babelgo.cn");
    const idBefore = await loadOrCreateClientIdentity();
    Object.defineProperty(globalThis, "fetch", {
      value: async () => new Response("Bad Gateway", { status: 502 }),
      configurable: true,
      writable: true,
    });
    assert.deepEqual(await resolveRelayOrigin(false), { isRelay: true, confirmedLocal: false });
    const boot502 = await relayClient.bootstrap();
    assert.equal(boot502.relayShell, true);
    assert.equal((await loadOrCreateClientIdentity()).clientId, idBefore.clientId);

    // 2. Malformed #pair= link surfaces an explicit pairError instead of silently succeeding.
    setHost("clowder.shrc.babelgo.cn", "#pair=!!!not-valid-base64!!!");
    const bootBadPair = await relayClient.bootstrap();
    assert.equal(bootBadPair.relayShell, true);
    assert.ok(bootBadPair.pairError && bootBadPair.pairError.length > 0);

    // 3. Confirmed local desktop daemon (/api/v1/health 200 status=ok without mode=relay) -> confirmedLocal=true.
    setHost("127.0.0.1");
    Object.defineProperty(globalThis, "fetch", {
      value: async () => new Response(JSON.stringify({ status: "ok", adapters: [] }), { status: 200 }),
      configurable: true,
      writable: true,
    });
    assert.deepEqual(await resolveRelayOrigin(false), { isRelay: false, confirmedLocal: true });

    // 4. Loopback network error -> confirmedLocal=false (never wipes identity speculatively).
    Object.defineProperty(globalThis, "fetch", {
      value: async () => { throw new Error("ECONNREFUSED"); },
      configurable: true,
      writable: true,
    });
    assert.deepEqual(await resolveRelayOrigin(false), { isRelay: false, confirmedLocal: false });
  } finally {
    mgr.relayShell = origShell;
    mgr.activeHostId = origActive;
    mgr.wakeInstalled = origWake;
    Object.defineProperty(globalThis, "window", { value: origWindow, configurable: true, writable: true });
    Object.defineProperty(globalThis, "fetch", { value: origFetch, configurable: true, writable: true });
  }
});

test("shouldOpenDevicesSheetOnBoot opens devices sheet when initialPairError is present even with paired hosts", async () => {
  const { shouldOpenDevicesSheetOnBoot } = await import("../src/lib/relayClientHelpers.ts");
  assert.equal(shouldOpenDevicesSheetOnBoot(0), true);
  assert.equal(shouldOpenDevicesSheetOnBoot(2), false);
  assert.equal(shouldOpenDevicesSheetOnBoot(2, "   "), false);
  assert.equal(shouldOpenDevicesSheetOnBoot(2, "pairing code expired"), true);
});
