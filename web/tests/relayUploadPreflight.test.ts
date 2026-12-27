import assert from "node:assert/strict";
import test from "node:test";
import { api, type Attachment } from "../src/lib/api.ts";
import { getAttachmentUploadLimitBytes } from "../src/lib/fileRef.ts";
import {
  RELAY_MAX_RAW_UPLOAD_BYTES,
  RELAY_MAX_SEND_ENVELOPE_BYTES,
  encodeTunnelRequestPayload,
  estimateEncryptedEnvelopeBytes,
  formatRelayFrameTooLargeMessage,
  formatRemoteUploadTooLargeMessage,
} from "../src/lib/relayClientHelpers.ts";
import { relayClient } from "../src/lib/relayClient.ts";

const te = new TextEncoder();
const MAX_PLAINTEXT_BYTES = Math.floor((RELAY_MAX_SEND_ENVELOPE_BYTES - 256) * 3 / 4) - 64;

type TestSession = {
  deviceId: string;
  sessionId: string;
  cipher: {
    sealJson: (obj: unknown) => Promise<{ seq: number; ctB64: string }>;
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
      async sealJson(obj: unknown) {
        const seq = ++sealCalls;
        return { seq, ctB64: JSON.stringify(obj) };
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
    assert.equal(estimateEncryptedEnvelopeBytes(MAX_PLAINTEXT_BYTES), RELAY_MAX_SEND_ENVELOPE_BYTES);
    assert.ok(estimateEncryptedEnvelopeBytes(MAX_PLAINTEXT_BYTES + 1) > RELAY_MAX_SEND_ENVELOPE_BYTES);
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

    await mgr.sendEncrypted(h.sess, atLimit);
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
    assert.equal(h.sealCalls, 1, "oversized frame must not call sealJson or advance seq");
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

test("remote upload preflight rejects oversize before relay request while direct upload stays unchanged", async () => {
  const limit = RELAY_MAX_RAW_UPLOAD_BYTES;
  assert.equal(limit, 8 * 1024 * 1024);
  assert.equal(limit, getAttachmentUploadLimitBytes(true));
  assert.equal(formatRemoteUploadTooLargeMessage("big.bin"), "big.bin 超过远程中继 8 MB 上限（局域网/本机直连支持 32 MB）");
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
  const origRequest = relayClient.request;
  const origFetch = globalThis.fetch;
  let relayRequestCalls = 0;
  let fetchCalls = 0;
  try {
    relayClient.isRemoteMode = () => true;
    relayClient.request = async () => {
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
    assert.equal(relayRequestCalls, 0, "oversized remote attachment must be rejected before encoding/request");

    const edgeFile = new File([new Uint8Array(limit)], "edge.bin");
    const uploaded = await api.uploadAttachment(edgeFile, "t1");
    assert.equal(relayRequestCalls, 1);
    assert.equal(uploaded.id, att.id);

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
    assert.equal(relayRequestCalls, 1, "direct upload must not go through relay request/preflight");
    assert.equal(directAtt.id, att.id);
  } finally {
    relayClient.isRemoteMode = origIsRemote;
    relayClient.request = origRequest;
    globalThis.fetch = origFetch;
  }
});
