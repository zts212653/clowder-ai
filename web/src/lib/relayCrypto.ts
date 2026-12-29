// Browser-native Web Crypto E2EE primitives matching internal/relay/crypto.go byte-for-byte.
// Uses ECDSA P-256 (long-term identity, non-extractable in IndexedDB),
// ephemeral ECDH P-256 + HKDF-SHA256 -> directional AES-256-GCM with monotonic replay protection.

import { tr } from "./i18n.ts";

const DIR_CLIENT_TO_DAEMON = 0x01;
const DIR_DAEMON_TO_CLIENT = 0x02;

const te = new TextEncoder();
const td = new TextDecoder();

export interface PairingPayload {
  v: number;
  relay: string;
  token?: string;
  deviceId: string;
  deviceName: string;
  signPub: string;
  pairSecret: string;
  lanAddrs?: string[];
}

export interface PairedHost {
  ownedNode?: boolean;
  vouchedByHostId?: string;
  deviceId: string;
  deviceName: string;
  relayUrl: string;
  token?: string;
  signPubB64: string;
  fingerprint: string;
  lanAddrs?: string[];
  pairedAt: string;
  lastConnectedAt?: string;
}

export interface ClientIdentity {
  clientId: string;
  signPubB64: string;
  privateKey: CryptoKey;
  publicKey: CryptoKey;
}

export function b64uEncode(bytes: Uint8Array): string {
  let bin = "";
  for (let i = 0; i < bytes.length; i++) {
    bin += String.fromCharCode(bytes[i]);
  }
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/g, "");
}

export function b64uDecode(input: string): Uint8Array {
  const clean = input.trim().replace(/-/g, "+").replace(/_/g, "/");
  const pad = clean.length % 4 === 0 ? "" : "=".repeat(4 - (clean.length % 4));
  const bin = atob(clean + pad);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

export function b64StdEncode(bytes: Uint8Array): string {
  let bin = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    bin += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(bin);
}

export function b64StdDecode(input: string): Uint8Array {
  const bin = atob(input.trim());
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) {
    out[i] = bin.charCodeAt(i);
  }
  return out;
}

function toArrayBuffer(u8: Uint8Array): ArrayBuffer {
  return u8.buffer.slice(u8.byteOffset, u8.byteOffset + u8.byteLength) as ArrayBuffer;
}

export async function keyIdFromPublicBytes(pubRaw: Uint8Array): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", toArrayBuffer(pubRaw)));
  let hex = "";
  for (let i = 0; i < 8; i++) {
    hex += digest[i].toString(16).padStart(2, "0");
  }
  return hex;
}

export function formatFingerprint(id: string): string {
  const up = id.trim().toUpperCase();
  const parts: string[] = [];
  for (let i = 0; i < up.length; i += 4) {
    parts.push(up.slice(i, i + 4));
  }
  return parts.join(" · ");
}

export function buildHandshakeInitTranscript(
  deviceId: string,
  clientId: string,
  clientEphPubB64: string,
  clientNonceB64: string,
): Uint8Array {
  return te.encode(
    `clowder-relay-v1:init|${deviceId}|${clientId}|${clientEphPubB64}|${clientNonceB64}`,
  );
}

export function buildHandshakeRespTranscript(
  deviceId: string,
  clientId: string,
  clientEphPubB64: string,
  clientNonceB64: string,
  daemonEphPubB64: string,
  daemonNonceB64: string,
): Uint8Array {
  return te.encode(
    `clowder-relay-v1:resp|${deviceId}|${clientId}|${clientEphPubB64}|${clientNonceB64}|${daemonEphPubB64}|${daemonNonceB64}`,
  );
}

export async function generateClientIdentity(): Promise<ClientIdentity> {
  const kp = await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    false, // private key non-extractable
    ["sign", "verify"],
  );
  const pubRaw = new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey));
  const clientId = await keyIdFromPublicBytes(pubRaw);
  return {
    clientId,
    signPubB64: b64uEncode(pubRaw),
    privateKey: kp.privateKey,
    publicKey: kp.publicKey,
  };
}

export async function signRawECDSA(privateKey: CryptoKey, msg: Uint8Array): Promise<Uint8Array> {
  const sig = await crypto.subtle.sign(
    { name: "ECDSA", hash: "SHA-256" },
    privateKey,
    toArrayBuffer(msg),
  );
  return new Uint8Array(sig);
}

export async function verifyRawECDSA(
  pubRaw: Uint8Array,
  msg: Uint8Array,
  sig: Uint8Array,
): Promise<boolean> {
  if (pubRaw.length !== 65 || sig.length !== 64) return false;
  try {
    const pub = await crypto.subtle.importKey(
      "raw",
      toArrayBuffer(pubRaw),
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    );
    return await crypto.subtle.verify(
      { name: "ECDSA", hash: "SHA-256" },
      pub,
      toArrayBuffer(sig),
      toArrayBuffer(msg),
    );
  } catch {
    return false;
  }
}

export async function computePairProof(
  pairSecret: Uint8Array,
  transcript: Uint8Array,
): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey(
    "raw",
    toArrayBuffer(pairSecret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const mac = await crypto.subtle.sign("HMAC", key, toArrayBuffer(transcript));
  return new Uint8Array(mac);
}

export async function generateEphemeralECDH(): Promise<{
  privateKey: CryptoKey;
  publicRawB64: string;
}> {
  const kp = await crypto.subtle.generateKey(
    { name: "ECDH", namedCurve: "P-256" },
    false,
    ["deriveBits"],
  );
  const pubRaw = new Uint8Array(await crypto.subtle.exportKey("raw", kp.publicKey));
  return { privateKey: kp.privateKey, publicRawB64: b64uEncode(pubRaw) };
}

function makeFrameNonce(dir: number, seq: number): Uint8Array {
  const nonce = new Uint8Array(12);
  nonce[0] = dir;
  const view = new DataView(nonce.buffer);
  const hi = Math.floor(seq / 0x100000000);
  const lo = seq >>> 0;
  view.setUint32(4, hi, false);
  view.setUint32(8, lo, false);
  return nonce;
}

function makeFrameAAD(sessionId: string, dir: number, seq: number): Uint8Array {
  const sidBytes = te.encode(sessionId);
  const aad = new Uint8Array(sidBytes.length + 1 + 8);
  aad.set(sidBytes, 0);
  aad[sidBytes.length] = dir;
  const view = new DataView(aad.buffer);
  const hi = Math.floor(seq / 0x100000000);
  const lo = seq >>> 0;
  view.setUint32(sidBytes.length + 1, hi, false);
  view.setUint32(sidBytes.length + 5, lo, false);
  return aad;
}

function makeStreamFrameAAD(
  sessionId: string,
  streamId: string,
  dir: number,
  flag: number,
  seq: number,
): Uint8Array {
  const sidBytes = te.encode(sessionId);
  const stBytes = te.encode(streamId);
  const aad = new Uint8Array(sidBytes.length + 1 + stBytes.length + 2 + 8);
  aad.set(sidBytes, 0);
  aad[sidBytes.length] = 0x7c; // '|'
  aad.set(stBytes, sidBytes.length + 1);
  const off = sidBytes.length + 1 + stBytes.length;
  aad[off] = dir;
  aad[off + 1] = flag;
  const view = new DataView(aad.buffer);
  const hi = Math.floor(seq / 0x100000000);
  const lo = seq >>> 0;
  view.setUint32(off + 2, hi, false);
  view.setUint32(off + 6, lo, false);
  return aad;
}

export class BrowserStreamCipher {
  private readonly sessionId: string;
  private readonly streamId: string;
  private readonly sendKey: CryptoKey;
  private readonly recvKey: CryptoKey;
  private sendSeq = 0;
  private recvSeq = 0;

  constructor(sessionId: string, streamId: string, sendKey: CryptoKey, recvKey: CryptoKey) {
    this.sessionId = sessionId;
    this.streamId = streamId;
    this.sendKey = sendKey;
    this.recvKey = recvKey;
  }

  async sealCiphertext(flag: number, pt: Uint8Array): Promise<{ seq: number; ct: Uint8Array }> {
    const seq = ++this.sendSeq;
    const iv = makeFrameNonce(DIR_CLIENT_TO_DAEMON, seq);
    const aad = makeStreamFrameAAD(this.sessionId, this.streamId, DIR_CLIENT_TO_DAEMON, flag, seq);
    const ct = new Uint8Array(
      await crypto.subtle.encrypt(
        { name: "AES-GCM", iv: toArrayBuffer(iv), additionalData: toArrayBuffer(aad) },
        this.sendKey,
        toArrayBuffer(pt),
      ),
    );
    return { seq, ct };
  }

  async sealBinaryFrame(flag: number, pt: Uint8Array): Promise<Uint8Array> {
    const { seq, ct } = await this.sealCiphertext(flag, pt);
    const frame = new Uint8Array(9 + ct.byteLength);
    frame[0] = flag;
    const view = new DataView(frame.buffer);
    view.setUint32(1, Math.floor(seq / 0x100000000), false);
    view.setUint32(5, seq >>> 0, false);
    frame.set(ct, 9);
    return frame;
  }

  async openBinaryFrame(frame: Uint8Array): Promise<{ flag: number; pt: Uint8Array }> {
    if (frame.byteLength < 9 + 16) {
      throw new Error("truncated stream frame");
    }
    const flag = frame[0];
    const view = new DataView(frame.buffer, frame.byteOffset, frame.byteLength);
    const hi = view.getUint32(1, false);
    const lo = view.getUint32(5, false);
    const seq = hi * 0x100000000 + lo;
    if (!Number.isSafeInteger(seq) || seq <= 0 || seq <= this.recvSeq) {
      throw new Error("replayed or out-of-order stream frame");
    }
    const iv = makeFrameNonce(DIR_DAEMON_TO_CLIENT, seq);
    const aad = makeStreamFrameAAD(this.sessionId, this.streamId, DIR_DAEMON_TO_CLIENT, flag, seq);
    const ct = frame.subarray(9);
    const pt = new Uint8Array(
      await crypto.subtle.decrypt(
        { name: "AES-GCM", iv: toArrayBuffer(iv), additionalData: toArrayBuffer(aad) },
        this.recvKey,
        toArrayBuffer(ct),
      ),
    );
    this.recvSeq = seq;
    return { flag, pt };
  }
}

export class BrowserSessionCipher {
  private readonly sessionId: string;
  private readonly sendKey: CryptoKey;
  private readonly recvKey: CryptoKey;
  private readonly streamRootKey: CryptoKey | null;
  private sendSeq = 0;
  private recvSeq = 0;

  constructor(
    sessionId: string,
    sendKey: CryptoKey,
    recvKey: CryptoKey,
    streamRootKey: CryptoKey | null = null,
  ) {
    this.sessionId = sessionId;
    this.sendKey = sendKey;
    this.recvKey = recvKey;
    this.streamRootKey = streamRootKey;
  }

  static async derive(
    sessionId: string,
    myEphPriv: CryptoKey,
    peerEphRaw: Uint8Array,
    transcript2: Uint8Array,
  ): Promise<BrowserSessionCipher> {
    const peerPub = await crypto.subtle.importKey(
      "raw",
      toArrayBuffer(peerEphRaw),
      { name: "ECDH", namedCurve: "P-256" },
      false,
      [],
    );
    const sharedBits = await crypto.subtle.deriveBits(
      { name: "ECDH", public: peerPub },
      myEphPriv,
      256,
    );
    const hkdfKey = await crypto.subtle.importKey(
      "raw",
      sharedBits,
      "HKDF",
      false,
      ["deriveBits", "deriveKey"],
    );
    const salt = await crypto.subtle.digest("SHA-256", toArrayBuffer(transcript2));
    const sendKey = await crypto.subtle.deriveKey(
      { name: "HKDF", hash: "SHA-256", salt, info: te.encode("clowder-relay-v1:c2d") },
      hkdfKey,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt"],
    );
    const recvKey = await crypto.subtle.deriveKey(
      { name: "HKDF", hash: "SHA-256", salt, info: te.encode("clowder-relay-v1:d2c") },
      hkdfKey,
      { name: "AES-GCM", length: 256 },
      false,
      ["decrypt"],
    );
    const streamRootBits = await crypto.subtle.deriveBits(
      { name: "HKDF", hash: "SHA-256", salt, info: te.encode("clowder-relay-v1:stream") },
      hkdfKey,
      256,
    );
    const streamRootKey = await crypto.subtle.importKey(
      "raw",
      streamRootBits,
      "HKDF",
      false,
      ["deriveKey"],
    );
    return new BrowserSessionCipher(sessionId, sendKey, recvKey, streamRootKey);
  }

  async deriveStreamCipher(streamId: string): Promise<BrowserStreamCipher> {
    if (!this.streamRootKey) {
      throw new Error("stream key unavailable");
    }
    const sid = streamId.trim();
    const subSalt = await crypto.subtle.digest(
      "SHA-256",
      toArrayBuffer(te.encode(`clowder-relay-v1:stream-salt|${this.sessionId}|${sid}`)),
    );
    const sendKey = await crypto.subtle.deriveKey(
      { name: "HKDF", hash: "SHA-256", salt: subSalt, info: te.encode("c2d") },
      this.streamRootKey,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt"],
    );
    const recvKey = await crypto.subtle.deriveKey(
      { name: "HKDF", hash: "SHA-256", salt: subSalt, info: te.encode("d2c") },
      this.streamRootKey,
      { name: "AES-GCM", length: 256 },
      false,
      ["decrypt"],
    );
    return new BrowserStreamCipher(this.sessionId, sid, sendKey, recvKey);
  }

  async sealJson(obj: unknown): Promise<{ seq: number; ctB64: string }> {
    return this.sealBytes(te.encode(JSON.stringify(obj)));
  }

  async sealBytes(pt: Uint8Array): Promise<{ seq: number; ctB64: string }> {
    const seq = ++this.sendSeq;
    const iv = makeFrameNonce(DIR_CLIENT_TO_DAEMON, seq);
    const aad = makeFrameAAD(this.sessionId, DIR_CLIENT_TO_DAEMON, seq);
    const ct = new Uint8Array(
      await crypto.subtle.encrypt(
        { name: "AES-GCM", iv: toArrayBuffer(iv), additionalData: toArrayBuffer(aad) },
        this.sendKey,
        toArrayBuffer(pt),
      ),
    );
    return { seq, ctB64: b64StdEncode(ct) };
  }

  async openJson<T = unknown>(seq: number, ctB64: string): Promise<T> {
    if (!Number.isSafeInteger(seq) || seq <= 0 || seq <= this.recvSeq) {
      throw new Error("replayed or out-of-order frame");
    }
    const iv = makeFrameNonce(DIR_DAEMON_TO_CLIENT, seq);
    const aad = makeFrameAAD(this.sessionId, DIR_DAEMON_TO_CLIENT, seq);
    const ct = b64StdDecode(ctB64);
    const pt = await crypto.subtle.decrypt(
      { name: "AES-GCM", iv: toArrayBuffer(iv), additionalData: toArrayBuffer(aad) },
      this.recvKey,
      toArrayBuffer(ct),
    );
    this.recvSeq = seq;
    return JSON.parse(td.decode(pt)) as T;
  }
}

export function parsePairingInput(raw: string): PairingPayload | null {
  const s = raw.trim();
  if (!s) return null;
  let encoded = s;
  const hashIdx = s.indexOf("#pair=");
  if (hashIdx >= 0) {
    encoded = s.slice(hashIdx + 6);
  } else if (s.startsWith("pair=")) {
    encoded = s.slice(5);
  }
  const ampIdx = encoded.indexOf("&");
  if (ampIdx >= 0) encoded = encoded.slice(0, ampIdx);
  try {
    const jsonText = td.decode(b64uDecode(encoded));
    const parsed = JSON.parse(jsonText) as Partial<PairingPayload>;
    if (
      parsed.v !== 1 ||
      typeof parsed.relay !== "string" ||
      typeof parsed.deviceId !== "string" ||
      typeof parsed.signPub !== "string" ||
      typeof parsed.pairSecret !== "string"
    ) {
      return null;
    }
    return {
      v: 1,
      relay: parsed.relay.replace(/\/+$/, ""),
      token: typeof parsed.token === "string" ? parsed.token : undefined,
      deviceId: parsed.deviceId,
      deviceName:
        typeof parsed.deviceName === "string" && parsed.deviceName
          ? parsed.deviceName
          : tr("我的电脑", "My Computer"),
      signPub: parsed.signPub,
      pairSecret: parsed.pairSecret,
      lanAddrs: Array.isArray(parsed.lanAddrs)
        ? parsed.lanAddrs.filter((a): a is string => typeof a === "string" && a.trim().length > 0)
        : undefined,
    };
  } catch {
    return null;
  }
}

/* ==================== IndexedDB Vault (non-extractable identity + paired hosts) ==================== */

const IDB_NAME = "clowder-relay-vault-v1";
const STORE_IDENTITY = "identity";
const STORE_HOSTS = "hosts";

let memIdentity: ClientIdentity | null = null;
const memHosts = new Map<string, PairedHost>();

function openVaultDB(): Promise<IDBDatabase | null> {
  if (typeof indexedDB === "undefined") return Promise.resolve(null);
  return new Promise((resolve) => {
    try {
      const req = indexedDB.open(IDB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(STORE_IDENTITY)) {
          db.createObjectStore(STORE_IDENTITY, { keyPath: "id" });
        }
        if (!db.objectStoreNames.contains(STORE_HOSTS)) {
          db.createObjectStore(STORE_HOSTS, { keyPath: "deviceId" });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => resolve(null);
    } catch {
      resolve(null);
    }
  });
}

export async function loadOrCreateClientIdentity(): Promise<ClientIdentity> {
  if (memIdentity) return memIdentity;
  const db = await openVaultDB();
  if (db) {
    const existing = await new Promise<ClientIdentity | null>((resolve) => {
      try {
        const tx = db.transaction(STORE_IDENTITY, "readonly");
        const req = tx.objectStore(STORE_IDENTITY).get("self");
        req.onsuccess = () => {
          const rec = req.result as (ClientIdentity & { id: string }) | undefined;
          if (rec && rec.clientId && rec.privateKey && rec.publicKey) {
            resolve({
              clientId: rec.clientId,
              signPubB64: rec.signPubB64,
              privateKey: rec.privateKey,
              publicKey: rec.publicKey,
            });
          } else {
            resolve(null);
          }
        };
        req.onerror = () => resolve(null);
      } catch {
        resolve(null);
      }
    });
    if (existing) {
      memIdentity = existing;
      return existing;
    }
  }
  const created = await generateClientIdentity();
  memIdentity = created;
  if (db) {
    await new Promise<void>((resolve) => {
      try {
        const tx = db.transaction(STORE_IDENTITY, "readwrite");
        tx.objectStore(STORE_IDENTITY).put({ id: "self", ...created });
        tx.oncomplete = () => resolve();
        tx.onerror = () => resolve();
      } catch {
        resolve();
      }
    });
  }
  return created;
}

export async function clearStoredClientIdentity(): Promise<void> {
  memIdentity = null;
  const db = await openVaultDB();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_IDENTITY, "readwrite");
      tx.objectStore(STORE_IDENTITY).delete("self");
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

export async function loadPairedHosts(): Promise<PairedHost[]> {
  const db = await openVaultDB();
  if (!db) return Array.from(memHosts.values());
  return new Promise((resolve) => {
    try {
      const tx = db.transaction(STORE_HOSTS, "readonly");
      const req = tx.objectStore(STORE_HOSTS).getAll();
      req.onsuccess = () => resolve((req.result as PairedHost[]) ?? []);
      req.onerror = () => resolve(Array.from(memHosts.values()));
    } catch {
      resolve(Array.from(memHosts.values()));
    }
  });
}

export async function savePairedHost(host: PairedHost): Promise<void> {
  memHosts.set(host.deviceId, host);
  const db = await openVaultDB();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_HOSTS, "readwrite");
      tx.objectStore(STORE_HOSTS).put(host);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}

export async function deletePairedHost(deviceId: string): Promise<void> {
  memHosts.delete(deviceId);
  const db = await openVaultDB();
  if (!db) return;
  await new Promise<void>((resolve) => {
    try {
      const tx = db.transaction(STORE_HOSTS, "readwrite");
      tx.objectStore(STORE_HOSTS).delete(deviceId);
      tx.oncomplete = () => resolve();
      tx.onerror = () => resolve();
    } catch {
      resolve();
    }
  });
}
