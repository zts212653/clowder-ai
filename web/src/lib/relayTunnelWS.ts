import { b64StdDecode, b64StdEncode } from "./relayCrypto.ts";

export interface ActiveWS {
  id: string;
  path: string;
  onMessage: (data: string | Uint8Array) => void;
  onClose?: (reason?: string) => void;
}

export interface TunnelWSHandlers {
  onOpen?: () => void;
  onMessage: (data: string | Uint8Array) => void;
  onClose?: (reason?: string) => void;
}

export interface TunnelWSFrameLike {
  t: string;
  id?: string;
  path?: string;
  bin?: boolean;
  bodyB64?: string;
  error?: string;
}

export interface TunnelStreamSessionLike {
  sseStreams: Map<string, { id: string; path: string; buffer: string; onEvent: (eventName: string, data: string) => void; onClose?: () => void }>;
  wsStreams: Map<string, ActiveWS>;
}

const te = new TextEncoder();
const td = new TextDecoder();

export function routeTunnelWSFrame(wsStreams: Map<string, ActiveWS> | undefined, tf: TunnelWSFrameLike): boolean {
  if (!wsStreams || !tf.id) return false;
  if (tf.t === "ws_msg") {
    const ws = wsStreams.get(tf.id);
    if (ws) {
      const raw = tf.bodyB64 ? b64StdDecode(tf.bodyB64) : new Uint8Array(0);
      ws.onMessage(tf.bin ? raw : td.decode(raw));
    }
    return true;
  }
  if (tf.t === "ws_close") {
    const ws = wsStreams.get(tf.id);
    if (ws) {
      wsStreams.delete(tf.id);
      ws.onClose?.(tf.error);
    }
    return true;
  }
  return false;
}

export function teardownTunnelWSStreams(wsStreams: Map<string, ActiveWS> | undefined, reason: string): void {
  if (!wsStreams) return;
  for (const w of wsStreams.values()) {
    w.onClose?.(reason);
  }
  wsStreams.clear();
}

export function openTunneledSSE<S extends TunnelStreamSessionLike>(params: {
  sseId: string;
  path: string;
  ensureSession: () => Promise<S>;
  sendEncrypted: (sess: S, frame: { t: "sse_open" | "sse_close"; id: string; path?: string }) => Promise<void>;
  onEvent: (eventName: string, data: string) => void;
  onClose?: () => void;
}): () => void {
  const { sseId, path, ensureSession, sendEncrypted, onEvent, onClose } = params;
  let closed = false;
  let activeSess: S | null = null;

  void ensureSession()
    .then(async (sess) => {
      if (closed) return;
      activeSess = sess;
      sess.sseStreams.set(sseId, {
        id: sseId,
        path,
        buffer: "",
        onEvent,
        onClose: () => {
          if (!closed) onClose?.();
        },
      });
      await sendEncrypted(sess, { t: "sse_open", id: sseId, path });
    })
    .catch(() => {
      if (!closed) onClose?.();
    });

  return () => {
    if (closed) return;
    closed = true;
    if (activeSess) {
      activeSess.sseStreams.delete(sseId);
      void sendEncrypted(activeSess, { t: "sse_close", id: sseId }).catch(() => {});
    }
  };
}

export function openTunneledWS<S extends TunnelStreamSessionLike>(params: {
  wsId: string;
  path: string;
  handlers: TunnelWSHandlers;
  ensureSession: () => Promise<S>;
  sendEncrypted: (
    sess: S,
    frame: { t: "ws_open" | "ws_msg" | "ws_close"; id: string; path?: string; bin?: boolean; bodyB64?: string },
  ) => Promise<void>;
}): { send: (data: string | Uint8Array) => void; close: () => void } {
  const { wsId, path, handlers, ensureSession, sendEncrypted } = params;
  let closed = false;
  let activeSess: S | null = null;
  const pendingSends: Array<string | Uint8Array> = [];

  const transmit = (sess: S, data: string | Uint8Array) => {
    const bin = data instanceof Uint8Array;
    const bytes = bin ? data : te.encode(data);
    void sendEncrypted(sess, {
      t: "ws_msg",
      id: wsId,
      bin,
      bodyB64: bytes.byteLength > 0 ? b64StdEncode(bytes) : undefined,
    }).catch(() => {
      if (!closed) {
        closed = true;
        sess.wsStreams.delete(wsId);
        handlers.onClose?.("send_failed");
      }
    });
  };

  void ensureSession()
    .then(async (sess) => {
      if (closed) return;
      activeSess = sess;
      sess.wsStreams.set(wsId, {
        id: wsId,
        path,
        onMessage: handlers.onMessage,
        onClose: (reason) => {
          if (!closed) {
            closed = true;
            handlers.onClose?.(reason);
          }
        },
      });
      await sendEncrypted(sess, { t: "ws_open", id: wsId, path });
      if (closed) {
        sess.wsStreams.delete(wsId);
        void sendEncrypted(sess, { t: "ws_close", id: wsId }).catch(() => {});
        return;
      }
      handlers.onOpen?.();
      while (pendingSends.length > 0 && !closed) {
        transmit(sess, pendingSends.shift()!);
      }
    })
    .catch((err) => {
      if (!closed) {
        closed = true;
        handlers.onClose?.(err instanceof Error ? err.message : String(err));
      }
    });

  return {
    send: (data: string | Uint8Array) => {
      if (closed) return;
      if (!activeSess) {
        pendingSends.push(data);
        return;
      }
      transmit(activeSess, data);
    },
    close: () => {
      if (closed) return;
      closed = true;
      pendingSends.length = 0;
      if (activeSess) {
        activeSess.wsStreams.delete(wsId);
        void sendEncrypted(activeSess, { t: "ws_close", id: wsId }).catch(() => {});
      }
    },
  };
}

export function installRelayWakeListeners(onWake: () => void, onIdleTick: () => void): void {
  if (typeof window === "undefined") return;
  const trigger = () => {
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
    onWake();
  };
  window.addEventListener("online", trigger);
  window.addEventListener("focus", trigger);
  if (typeof document !== "undefined") document.addEventListener("visibilitychange", trigger);
  window.setInterval(onIdleTick, 25000);
}

const RECONNECT_DELAYS_MS = [600, 1200, 2500, 5000];

export function computeRelayReconnectDelayMs(attempt: number, plannedRestart: boolean): number {
  if (plannedRestart) return 300 + Math.floor(Math.random() * 600);
  return RECONNECT_DELAYS_MS[Math.min(attempt, RECONNECT_DELAYS_MS.length - 1)];
}

export function enqueueEncryptedTunnelFrame<S extends {
  deviceId: string;
  sessionId: string;
  directWs?: WebSocket;
  cipher: { sealBytes: (pt: Uint8Array) => Promise<{ seq: number; ctB64: string }> };
  sendChain: Promise<void>;
}>(params: {
  sess: S;
  isCurrent: () => boolean;
  encodePlaintext: () => Uint8Array;
  resolveSocket: () => Promise<WebSocket>;
  closedMessage: () => string;
  disconnectedMessage: (direct: boolean) => string;
}): Promise<void> {
  const { sess, isCurrent, encodePlaintext, resolveSocket, closedMessage, disconnectedMessage } = params;
  const run = async (): Promise<void> => {
    if (!isCurrent()) throw new Error(closedMessage());
    const pt = encodePlaintext();
    const ws = await resolveSocket();
    if (!isCurrent()) throw new Error(closedMessage());
    const { seq, ctB64 } = await sess.cipher.sealBytes(pt);
    if (ws.readyState !== (typeof WebSocket !== "undefined" ? WebSocket.OPEN : 1)) {
      throw new Error(disconnectedMessage(Boolean(sess.directWs)));
    }
    ws.send(JSON.stringify({
      op: "frame", deviceId: sess.deviceId, sessionId: sess.sessionId, seq, ct: ctB64,
    }));
  };
  const next = sess.sendChain.catch(() => {}).then(run);
  sess.sendChain = next.catch(() => {});
  return next;
}

export async function runWithIdempotentRetry<T>(
  isIdempotent: boolean,
  isRetryableError: (msg: string) => boolean,
  attempt: () => Promise<T>,
): Promise<T> {
  try {
    return await attempt();
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    if (!isIdempotent || !isRetryableError(msg)) throw err;
    await new Promise((r) => setTimeout(r, 500));
    return attempt();
  }
}
