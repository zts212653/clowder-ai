import assert from "node:assert/strict";
import test from "node:test";
import { api, type Attachment } from "../src/lib/api.ts";
import { getAttachmentUploadLimitBytes } from "../src/lib/fileRef.ts";
import {
  RELAY_MAX_RAW_UPLOAD_BYTES,
  RELAY_MAX_SEND_ENVELOPE_BYTES,
  encodeTunnelRequestPayload,
  formatRelayFrameTooLargeMessage,
  formatRemoteUploadTooLargeMessage,
  gunzipBytes,
} from "../src/lib/relayClientHelpers.ts";
import {
  STREAM_FLAG_DATA,
  StreamBlobAccumulator,
  buildLanStreamWSURL,
  fetchTunneledMedia,
  parseTunneledMediaResponse,
  responseToBlob,
  shouldUseDirectLanStream,
} from "../src/lib/relayLanStream.ts";
import { downloadFileFromHref } from "../src/lib/desktopDownload.ts";
import { saveRelayWork } from "../src/lib/saveWork.ts";
import { fetchAttachment } from "../src/lib/api/client.ts";
import { BrowserSessionCipher, generateEphemeralECDH } from "../src/lib/relayCrypto.ts";
import { relayClient } from "../src/lib/relayClient.ts";

const te = new TextEncoder();
const MAX_PLAINTEXT_BYTES = Math.floor((RELAY_MAX_SEND_ENVELOPE_BYTES - 256) * 3 / 4) - 64;

type TestSession = {
  deviceId: string;
  sessionId: string;
  cipher: {
    sealBytes: (pt: Uint8Array) => Promise<{ seq: number; ctB64: string }>;
    openJson: (seq: number, ctB64: string) => Promise<unknown>;
  };
  pendingHttp: Map<string, { resolve: (res: unknown) => void; reject: (err: Error) => void; timer: ReturnType<typeof setTimeout> }>;
  sseStreams: Map<string, unknown>;
  sendChain: Promise<void>;
  recvChain: Promise<void>;
};

const mgr = relayClient as unknown as {
  hosts: Map<string, Record<string, unknown>>;
  sockets: Map<string, unknown>;
  sessions: Map<string, unknown>;
  sessionById: Map<string, unknown>;
  sendEncrypted: (sess: TestSession, frame: Record<string, unknown>) => Promise<void>;
  handleEnvelope: (env: Record<string, unknown>) => Promise<void>;
};

function makeRelayHarness(deviceId: string, sessionId: string) {
  const relayUrl = "https://relay.example.com";
  const sockKey = `${relayUrl}|`;
  const sent: { seq?: number; ct?: string }[] = [];
  let sealCalls = 0;
  let closeCalls = 0;
  const fakeWS = {
    readyState: 1,
    send(raw: string) {
      const parsed = JSON.parse(raw) as { seq?: number; ct?: string };
      if (typeof parsed.seq === "number") sent.push(parsed);
    },
    close() {
      closeCalls++;
    },
  };
  const sess: TestSession = {
    deviceId,
    sessionId,
    cipher: {
      async sealBytes(pt: Uint8Array) {
        const seq = ++sealCalls;
        return { seq, ctB64: new TextDecoder().decode(pt) };
      },
      async openJson(_seq: number, ctB64: string) {
        return JSON.parse(ctB64);
      },
    },
    pendingHttp: new Map(),
    sseStreams: new Map(),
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
  return {
    sess,
    sent,
    get sealCalls() { return sealCalls; },
    get closeCalls() { return closeCalls; },
    cleanup() {
      mgr.hosts.delete(deviceId);
      mgr.sockets.delete(sockKey);
      mgr.sessions.delete(deviceId);
      mgr.sessionById.delete(sessionId);
    },
  };
}

test("sendEncrypted enforces 15 MiB envelope budget before seal/seq and keeps session usable", async () => {
  const h = makeRelayHarness("dev-preflight", "sess-preflight");
  try {
    assert.equal(RELAY_MAX_SEND_ENVELOPE_BYTES, 15 * 1024 * 1024);
    const base = {
      t: "http_req",
      id: "edge",
      method: "POST",
      path: "/api/v1/attachments",
      headers: {},
      bodyB64: "",
    };
    const baseBytes = te.encode(JSON.stringify(base)).length;
    const atLimit = { ...base, bodyB64: "A".repeat(MAX_PLAINTEXT_BYTES - baseBytes) };
    assert.equal(te.encode(JSON.stringify(atLimit)).length, MAX_PLAINTEXT_BYTES);

    let serializations = 0;
    await mgr.sendEncrypted(h.sess, {
      ...atLimit,
      toJSON() { serializations++; return atLimit; },
    });
    assert.equal(serializations, 1, "preflight and encryption must share one encoding");
    assert.equal(h.sealCalls, 1);
    assert.equal(h.sent.length, 1);
    assert.equal(h.sent[0].seq, 1);

    const overLimit = { ...base, id: "over", bodyB64: "A".repeat(MAX_PLAINTEXT_BYTES - baseBytes + 1) };
    await assert.rejects(
      () => mgr.sendEncrypted(h.sess, overLimit),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.equal(err.message, formatRelayFrameTooLargeMessage());
        assert.match(err.message, /15 MiB.*未发送|15 MiB.*not sent/i);
        return true;
      },
    );
    assert.equal(h.sealCalls, 1, "oversized frame must not call sealBytes or advance seq");
    assert.equal(h.sent.length, 1, "oversized frame must not hit the wire");
    assert.equal(h.closeCalls, 0, "oversized frame must not close relay socket");
    assert.equal(mgr.sessions.get("dev-preflight"), h.sess);
    assert.equal(mgr.sessionById.get("sess-preflight"), h.sess);

    // Subsequent chat request continues on the same session with contiguous seq and inbound delivery.
    let chatResolved = false;
    h.sess.pendingHttp.set("chat-1", {
      resolve: () => { chatResolved = true; },
      reject: () => {},
      timer: setTimeout(() => {}, 5000),
    });
    await mgr.sendEncrypted(h.sess, {
      t: "http_req",
      id: "chat-1",
      method: "POST",
      path: "/api/v1/topics/t1/messages",
      headers: { "Content-Type": "application/json" },
      bodyB64: btoa("{}"),
    });
    assert.equal(h.sealCalls, 2);
    assert.deepEqual(h.sent.map((f) => f.seq), [1, 2]);
    assert.equal(h.closeCalls, 0);

    await mgr.handleEnvelope({
      op: "frame",
      sessionId: "sess-preflight",
      seq: 1,
      ct: JSON.stringify({ t: "http_res", id: "chat-1", status: 200, headers: {}, bodyB64: btoa("{}") }),
    });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(chatResolved, true);
  } finally {
    for (const p of h.sess.pendingHttp.values()) clearTimeout(p.timer);
    h.cleanup();
  }
});

test("sendEncrypted counts UTF-8 bytes rather than JS string length for multibyte frames", async () => {
  const h = makeRelayHarness("dev-utf8", "sess-utf8");
  try {
    const frame = { t: "http_req", id: "utf8", method: "POST", path: "/" + "汉".repeat(4_000_000), headers: {} };
    const json = JSON.stringify(frame);
    assert.ok(json.length < MAX_PLAINTEXT_BYTES, "UTF-16 length alone looks under budget");
    assert.ok(te.encode(json).length > MAX_PLAINTEXT_BYTES, "actual UTF-8 bytes exceed budget");

    await assert.rejects(
      () => mgr.sendEncrypted(h.sess, frame),
      (err: unknown) => err instanceof Error && err.message === formatRelayFrameTooLargeMessage(),
    );
    assert.equal(h.sealCalls, 0);
    assert.equal(h.sent.length, 0);
    assert.equal(h.closeCalls, 0);

    await mgr.sendEncrypted(h.sess, { t: "ping", id: "after-utf8" });
    assert.equal(h.sealCalls, 1);
    assert.deepEqual(h.sent.map((f) => f.seq), [1]);
  } finally {
    h.cleanup();
  }
});

test("encodeTunnelRequestPayload rejects oversized body before reading/encoding", async () => {
  const huge = new Blob([new Uint8Array(10 * 1024 * 1024)]);
  let read = false;
  huge.arrayBuffer = async () => {
    read = true;
    return new ArrayBuffer(0);
  };
  await assert.rejects(
    () => encodeTunnelRequestPayload({ method: "POST", body: huge }),
    (err: unknown) => err instanceof Error && err.message === formatRelayFrameTooLargeMessage(),
  );
  assert.equal(read, false, "oversized body must be rejected before arrayBuffer/base64 encoding");

  const small = await encodeTunnelRequestPayload({ method: "POST", body: "ok" });
  assert.equal(typeof small.bodyB64, "string");
  assert.equal(small.method, "POST");
});

test("remote upload preflight rejects oversize on public relay while direct LAN and localhost stay unlimited", async () => {
  const limit = RELAY_MAX_RAW_UPLOAD_BYTES;
  assert.equal(limit, 8 * 1024 * 1024);
  assert.equal(limit, getAttachmentUploadLimitBytes(true));
  assert.equal(getAttachmentUploadLimitBytes(false), Number.POSITIVE_INFINITY);
  assert.equal(formatRemoteUploadTooLargeMessage("big.bin"), "big.bin 超过公网中继 8 MB 上限（局域网/本机直连无限制）");
  const att: Attachment = {
    id: "att-1",
    name: "edge.bin",
    size: limit,
    mimeType: "application/octet-stream",
    isImage: false,
    isText: false,
    url: "/api/v1/attachments/att-1",
  };
  const origIsRemote = relayClient.isRemoteMode;
  const origIsRelayOnly = relayClient.isRelayOnlyMode;
  const origRequest = relayClient.request;
  const origFetch = globalThis.fetch;
  let relayRequestCalls = 0;
  let fetchCalls = 0;
  try {
    relayClient.isRemoteMode = () => true;
    relayClient.isRelayOnlyMode = () => true;
    relayClient.request = async (_path, init) => {
      assert.equal(init?.timeoutMs, 90_000);
      relayRequestCalls++;
      return {
        ok: true,
        status: 201,
        statusText: "Created",
        headers: { "Content-Type": "application/json" },
        bytes: te.encode(JSON.stringify(att)),
        text: () => JSON.stringify(att),
        json: () => att,
      };
    };

    const overFile = new File([new Uint8Array(limit + 1)], "big.bin");
    await assert.rejects(
      () => api.uploadAttachment(overFile, "t1"),
      (err: unknown) => {
        assert.ok(err instanceof Error);
        assert.equal(err.message, formatRemoteUploadTooLargeMessage("big.bin"));
        return true;
      },
    );
    assert.equal(relayRequestCalls, 0, "oversized public-relay attachment must be rejected before encoding/request");

    const edgeFile = new File([new Uint8Array(limit)], "edge.bin");
    const uploaded = await api.uploadAttachment(edgeFile, "t1");
    assert.equal(relayRequestCalls, 1);
    assert.equal(uploaded.id, att.id);

    // Direct LAN remote session bypasses the 8 MiB public-relay preflight and routes through relayClient.request.
    relayClient.isRelayOnlyMode = () => false;
    const lanBigAtt = await api.uploadAttachment(overFile, "t1");
    assert.equal(relayRequestCalls, 2);
    assert.equal(lanBigAtt.id, att.id);

    relayClient.isRemoteMode = () => false;
    const directFile = new File([new Uint8Array(limit + 1)], "direct.bin");
    globalThis.fetch = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      fetchCalls++;
      assert.equal(init?.method, "POST");
      assert.ok(init?.body instanceof FormData);
      return { ok: true, json: async () => att } as Response;
    }) as typeof fetch;
    const directAtt = await api.uploadAttachment(directFile, "t1");
    assert.equal(fetchCalls, 1);
    assert.equal(relayRequestCalls, 2, "localhost upload must use fetch directly");
    assert.equal(directAtt.id, att.id);
  } finally {
    relayClient.isRemoteMode = origIsRemote;
    relayClient.isRelayOnlyMode = origIsRelayOnly;
    relayClient.request = origRequest;
    globalThis.fetch = origFetch;
  }
});

test("direct LAN stream helpers and BrowserStreamCipher key derivation", async () => {
  assert.equal(buildLanStreamWSURL("192.168.1.9:18991", "http:"), "ws://192.168.1.9:18991/friends/v1/tunnel/stream");
  assert.equal(buildLanStreamWSURL("192.168.1.9:18991", "https:"), null);
  assert.equal(shouldUseDirectLanStream({ method: "GET" }), false);
  assert.equal(shouldUseDirectLanStream({ method: "GET", stream: true }), true);
  assert.equal(shouldUseDirectLanStream({ method: "POST", body: new FormData() }), true);

  const clientEph = await generateEphemeralECDH();
  const peerKp = await crypto.subtle.generateKey({ name: "ECDH", namedCurve: "P-256" }, false, ["deriveBits"]);
  const peerPub = new Uint8Array(await crypto.subtle.exportKey("raw", peerKp.publicKey));
  const cipher = await BrowserSessionCipher.derive("s-1", clientEph.privateKey, peerPub, te.encode("clowder-relay-v1:resp|test"));
  const streamCipher = await cipher.deriveStreamCipher("1-st_test");
  const frame = await streamCipher.sealBinaryFrame(STREAM_FLAG_DATA, te.encode("hello-stream"));
  assert.equal(frame[0], STREAM_FLAG_DATA);
  assert.ok(frame.byteLength > 9 + 16);

  // StreamBlobAccumulator folds chunks every threshold so raw Uint8Array memory stays bounded.
  const acc = new StreamBlobAccumulator(true, 1024);
  const parts = [new Uint8Array(600).fill(1), new Uint8Array(600).fill(2), new Uint8Array(300).fill(3)];
  for (const p of parts) acc.push(p);
  assert.equal(acc.pendingChunkCount, 1);
  assert.equal(acc.pendingByteLength, 300);
  acc.finalize("video/mp4");
  assert.equal(acc.pendingChunkCount, 0);
  const blob = acc.toBlob("video/mp4");
  assert.equal(blob.size, 1500);
  assert.equal(blob.type, "video/mp4");
  const got = new Uint8Array(await blob.arrayBuffer());
  assert.equal(got[0], 1);
  assert.equal(got[600], 2);
  assert.equal(got[1200], 3);
});

test("remote download entry points route through streaming binary channel", async () => {
  const origIsRemote = relayClient.isRemoteMode;
  const origRequest = relayClient.request;
  const seen: Array<{ path: string; stream: boolean | undefined; hostId?: string }> = [];
  try {
    relayClient.isRemoteMode = () => true;
    relayClient.request = async (
      path: string,
      init?: RequestInit & { stream?: boolean },
      deviceId?: string,
    ) => {
      seen.push({ path, stream: init?.stream, hostId: deviceId });
      const payload = new Uint8Array([9, 8, 7, 6]);
      return {
        ok: true,
        status: 200,
        statusText: "OK",
        headers: { "Content-Type": "application/octet-stream" },
        bytes: payload,
        toBlob: (mime?: string) => new Blob([payload], { type: mime || "application/octet-stream" }),
        text: () => "",
        json: () => ({}),
      };
    };

    const att = await fetchAttachment("/api/v1/topics/t1/attachments/a1");
    assert.equal(att.ok, true);
    assert.equal((await att.blob()).size, 4);

    // downloadFileFromHref & saveRelayWork in headless node (no document) still call relayClient.request with stream: true.
    await downloadFileFromHref("/api/v1/topics/t1/attachments/a2?download=1", "big.mp4");
    await saveRelayWork("/api/v1/works/w1/versions/1/raw?download=1", "clip.mp4", "host-1");

    assert.deepEqual(seen, [
      { path: "/api/v1/topics/t1/attachments/a1", stream: true, hostId: undefined },
      { path: "/api/v1/topics/t1/attachments/a2?download=1", stream: true, hostId: undefined },
      { path: "/api/v1/works/w1/versions/1/raw?download=1", stream: true, hostId: "host-1" },
    ]);

    const fallbackBlob = responseToBlob({
      ok: true,
      status: 200,
      statusText: "OK",
      headers: {},
      bytes: new Uint8Array([1, 2]),
      text: () => "",
      json: () => ({}),
    });
    assert.equal(fallbackBlob.size, 2);
  } finally {
    relayClient.isRemoteMode = origIsRemote;
    relayClient.request = origRequest;
  }
});

test("fetchTunneledMedia falls back to HTTP Range on 413, enforces uncompressed cap, and surfaces errors", async () => {
  const makeResp = (status: number, body: Uint8Array | string, headers: Record<string, string> = {}) => {
    const bytes = typeof body === "string" ? te.encode(body) : body;
    return {
      ok: status >= 200 && status < 300, status, statusText: status < 300 ? "OK" : "Error",
      headers, bytes, text: () => new TextDecoder().decode(bytes), json: () => JSON.parse(new TextDecoder().decode(bytes)),
    };
  };
  const serveRange = (payload: Uint8Array, withContentRange = false) => {
    const seenRanges: string[] = [];
    const req = async (_p: string, init?: RequestInit & { stream?: boolean }) => {
      const range = (init?.headers as Record<string, string> | undefined)?.Range;
      if (!range) return makeResp(413, `{"error":"response too large for remote tunnel"}`);
      seenRanges.push(range);
      const [, s, e] = /^bytes=(\d+)-(\d+)$/.exec(range)!;
      const start = Number(s);
      const end = Math.min(Number(e) + 1, payload.byteLength);
      if (start >= payload.byteLength) return makeResp(416, "");
      const headers: Record<string, string> = {
        "Content-Type": "text/html",
        "Cache-Control": "private, max-age=31536000, immutable",
        ETag: '"v1"',
      };
      if (withContentRange) headers["Content-Range"] = `bytes ${start}-${end - 1}/${payload.byteLength}`;
      return makeResp(206, payload.subarray(start, end), headers);
    };
    return { req, seenRanges };
  };

  // Tail-short (11B), exact-multiple without Content-Range (8B -> 416), and exact-multiple with Content-Range (8B -> 2 RTTs, no 416).
  for (const [data, withCR, expectedCalls] of [
    [te.encode("<h1>OK!</h1>"), true, 3],
    [te.encode("12345678"), false, 3],
    [te.encode("12345678"), true, 2],
  ] as const) {
    const { req, seenRanges } = serveRange(data, withCR);
    const out = await fetchTunneledMedia(req, "/api/v1/works/w1/versions/1/raw?csp=2", { chunkBytes: 4, maxBytes: 16 });
    assert.deepEqual(new Uint8Array(await out.blob.arrayBuffer()), data);
    assert.equal(out.cacheable, true);
    assert.equal(out.mimeType, "text/html");
    assert.equal(seenRanges.length, expectedCalls);
  }

  // Policy-blocked remote video 413 must NOT bypass via Range.
  let calls = 0;
  await assert.rejects(
    () => fetchTunneledMedia(async () => { calls++; return makeResp(413, `{"error":"video too large","code":"remote_video_too_large"}`); }, "/raw"),
    /公网中继|public relay/i,
  );
  assert.equal(calls, 1);

  // Uncompressed cap fails closed (and short-circuits on the first Content-Range chunk) + ETag drift rejects.
  const oversize = serveRange(new Uint8Array(20), true);
  await assert.rejects(
    () => fetchTunneledMedia(oversize.req, "/raw", { chunkBytes: 4, maxBytes: 12 }),
    /预览上限|preview limit/i,
  );
  assert.equal(oversize.seenRanges.length, 1);
  let step = 0;
  await assert.rejects(
    () => fetchTunneledMedia(async (_p, init) => {
      if (!(init?.headers as Record<string, string> | undefined)?.Range) return makeResp(413, "{}");
      return makeResp(206, new Uint8Array(4), { ETag: step++ === 0 ? '"a"' : '"b"' });
    }, "/raw", { chunkBytes: 4, maxBytes: 16 }),
    /已变化|changed/i,
  );

  await assert.rejects(() => gunzipBytes(new Uint8Array([1, 2, 3])));
  assert.throws(
    () => parseTunneledMediaResponse(makeResp(404, `{"error":"snapshot file missing"}`)),
    /snapshot file missing/,
  );
});
