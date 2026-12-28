import type { FitAddon } from "@xterm/addon-fit";
import type { Terminal } from "@xterm/xterm";
import { useEffect, useRef, type RefObject } from "react";
import { api, terminalWebSocketUrl, type TerminalSessionInfo } from "../../lib/api";
import { relayClient } from "../../lib/relayClient";
import type { TerminalTab, TerminalTabStatus } from "../../lib/workbenchTabs";
import { buildTerminalTabTitle } from "./terminalThemes";

export interface TerminalSocket {
  send: (data: string | Uint8Array) => void;
  close: () => void;
  isOpen: () => boolean;
}

interface UseTerminalSessionOptions {
  disabled: boolean;
  cwd: string;
  restartSeq: number;
  reconnectSeq: number;
  termRef: RefObject<Terminal | null>;
  fitRef: RefObject<FitAddon | null>;
  wsRef: RefObject<TerminalSocket | null>;
  sessionIdRef: RefObject<string | undefined>;
  onUpdateTab: (patch: Partial<TerminalTab>) => void;
  onCwdResolved: (cwd: string) => void;
  onExitCode: (code: number | null) => void;
  onConnError: (msg: string | null) => void;
  L: (zh: string, en: string) => string;
}

const RECONNECT_DELAYS_MS = [600, 1200, 2500, 4000, 6000];

function handleControlMessage(
  raw: string,
  callbacks: {
    onMeta: (s: TerminalSessionInfo) => void;
    onExit: (code: number) => void;
  },
) {
  try {
    const msg = JSON.parse(raw) as {
      type?: string;
      session?: TerminalSessionInfo;
      exitCode?: number;
    };
    if (msg.type === "meta" && msg.session) callbacks.onMeta(msg.session);
    else if (msg.type === "exit") callbacks.onExit(typeof msg.exitCode === "number" ? msg.exitCode : 0);
  } catch {
    // ignore malformed frames
  }
}

function openTerminalSocket(params: {
  sid: string;
  isRemote: boolean;
  boundHostId: string;
  onOpen: (sock: TerminalSocket) => void;
  onPayload: (payload: string | Uint8Array) => void;
  onClose: (reason?: string) => void;
}): TerminalSocket {
  const { sid, isRemote, boundHostId, onOpen, onPayload, onClose } = params;
  if (isRemote) {
    let opened = false;
    const tunnelPath = `/api/v1/terminals/${encodeURIComponent(sid)}/ws`;
    const handle = relayClient.openWS(
      tunnelPath,
      {
        onOpen: () => {
          opened = true;
          onOpen(sock);
        },
        onMessage: onPayload,
        onClose: (reason) => {
          opened = false;
          onClose(reason);
        },
      },
      boundHostId || undefined,
    );
    const sock: TerminalSocket = {
      send: (data) => handle.send(data),
      close: () => {
        opened = false;
        handle.close();
      },
      isOpen: () => opened,
    };
    return sock;
  }

  const ws = new WebSocket(terminalWebSocketUrl(sid));
  ws.binaryType = "arraybuffer";
  const sock: TerminalSocket = {
    send: (data) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(data);
    },
    close: () => ws.close(),
    isOpen: () => ws.readyState === WebSocket.OPEN,
  };
  ws.onopen = () => onOpen(sock);
  ws.onmessage = (ev) => {
    if (ev.data instanceof ArrayBuffer) onPayload(new Uint8Array(ev.data));
    else if (typeof ev.data === "string") onPayload(ev.data);
  };
  ws.onclose = () => onClose();
  return sock;
}

export function useTerminalSession({
  disabled,
  cwd,
  restartSeq,
  reconnectSeq,
  termRef,
  fitRef,
  wsRef,
  sessionIdRef,
  onUpdateTab,
  onCwdResolved,
  onExitCode,
  onConnError,
  L,
}: UseTerminalSessionOptions) {
  const onUpdateTabRef = useRef(onUpdateTab);
  onUpdateTabRef.current = onUpdateTab;

  useEffect(() => {
    if (disabled) return;
    let cancelled = false;
    const boundHostId = relayClient.getActiveHostId();
    const isRemote = relayClient.isRemoteMode();
    let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
    let reconnectAttempts = 0;
    let pendingReconnectSid: string | null = null;
    let unsubRelay: (() => void) | null = null;

    const clearReconnectWait = () => {
      if (reconnectTimer !== null) {
        clearTimeout(reconnectTimer);
        reconnectTimer = null;
      }
      pendingReconnectSid = null;
      if (unsubRelay) {
        unsubRelay();
        unsubRelay = null;
      }
    };

    onExitCode(null);
    onConnError(null);

    const applyMeta = (s: TerminalSessionInfo) => {
      onCwdResolved(s.cwd);
      const nextStatus: TerminalTabStatus = s.alive
        ? "running"
        : (s.exitCode ?? 0) === 0
          ? "exited"
          : "error";
      if (!s.alive) onExitCode(s.exitCode ?? 0);
      onUpdateTabRef.current({
        status: nextStatus,
        sessionId: s.id,
        cwd: s.cwd,
        shell: s.shell,
        title: buildTerminalTabTitle(s.shell, s.cwd),
      });
    };

    const scheduleReconnect = (sid: string) => {
      if (cancelled) return;
      clearReconnectWait();
      pendingReconnectSid = sid;
      const attemptNow = () => {
        if (cancelled || pendingReconnectSid !== sid) return;
        clearReconnectWait();
        connectToSession(sid, false, true);
      };
      if (isRemote && boundHostId) {
        unsubRelay = relayClient.subscribe(() => {
          if (cancelled || pendingReconnectSid !== sid) return;
          const host = relayClient.getSnapshot().hosts.find((h) => h.deviceId === boundHostId);
          if (host?.online && host.sessionReady) attemptNow();
        });
      }
      if (reconnectAttempts >= RECONNECT_DELAYS_MS.length) {
        onUpdateTabRef.current({ status: "error" });
        onConnError(L("终端连接已断开，请点击重连", "Terminal connection lost — click Reconnect"));
        return;
      }
      const delay = RECONNECT_DELAYS_MS[reconnectAttempts++];
      onUpdateTabRef.current({ status: "connecting" });
      onConnError(L("终端连接已断开，正在重连…", "Terminal disconnected, reconnecting…"));
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        attemptNow();
      }, delay);
    };

    const connectToSession = (sid: string, allowRecreate: boolean, isReconnect = false) => {
      if (cancelled) return;
      let receivedMeta = false;
      let exited = false;
      wsRef.current = openTerminalSocket({
        sid,
        isRemote,
        boundHostId,
        onOpen: (sock) => {
          if (cancelled) {
            sock.close();
            return;
          }
          const t = termRef.current;
          if (t) {
            fitRef.current?.fit();
            sock.send(JSON.stringify({ type: "resize", cols: t.cols, rows: t.rows }));
            t.focus();
          }
        },
        onPayload: (payload) => {
          if (cancelled) return;
          if (payload instanceof Uint8Array) {
            termRef.current?.write(payload);
            return;
          }
          handleControlMessage(payload, {
            onMeta: (s) => {
              const firstMeta = !receivedMeta;
              receivedMeta = true;
              if (!s.alive) exited = true;
              if (isReconnect && firstMeta) termRef.current?.reset();
              reconnectAttempts = 0;
              clearReconnectWait();
              onConnError(null);
              applyMeta(s);
            },
            onExit: (code) => {
              exited = true;
              clearReconnectWait();
              onExitCode(code);
              onConnError(null);
              onUpdateTabRef.current({ status: code === 0 ? "exited" : "error" });
            },
          });
        },
        onClose: (reason) => {
          if (cancelled || exited) return;
          if (reason === "terminal_not_found") {
            clearReconnectWait();
            sessionIdRef.current = undefined;
            if (allowRecreate) {
              void createAndAttach(cwd);
              return;
            }
            onUpdateTabRef.current({ status: "error" });
            onConnError(L("终端会话已失效，请重新启动", "Terminal session expired — click Restart"));
            return;
          }
          if (!receivedMeta && allowRecreate && !isRemote) {
            sessionIdRef.current = undefined;
            void createAndAttach(cwd);
            return;
          }
          scheduleReconnect(sid);
        },
      });
    };

    const createAndAttach = async (targetCwd: string) => {
      onUpdateTabRef.current({ status: "connecting" });
      try {
        const cols = termRef.current?.cols || 80;
        const rows = termRef.current?.rows || 24;
        const { terminal } = await api.createTerminal({ cwd: targetCwd, cols, rows });
        if (cancelled) {
          void api.deleteTerminal(terminal.id).catch(() => {});
          return;
        }
        sessionIdRef.current = terminal.id;
        applyMeta(terminal);
        connectToSession(terminal.id, false);
      } catch (err) {
        if (cancelled) return;
        onConnError(err instanceof Error ? err.message : L("无法启动终端会话", "Failed to start terminal"));
        onUpdateTabRef.current({ status: "error" });
      }
    };

    if (sessionIdRef.current && (restartSeq === 0 || reconnectSeq > 0)) {
      connectToSession(sessionIdRef.current, reconnectSeq === 0, reconnectSeq > 0);
    } else {
      void createAndAttach(cwd);
    }

    return () => {
      cancelled = true;
      clearReconnectWait();
      const ws = wsRef.current;
      wsRef.current = null;
      if (ws) ws.close();
    };
  }, [disabled, restartSeq, reconnectSeq, cwd, L]);
}
