import type { FitAddon } from "@xterm/addon-fit";
import type { Terminal } from "@xterm/xterm";
import { useEffect, useRef, type RefObject } from "react";
import { api, terminalWebSocketUrl, type TerminalSessionInfo } from "../../lib/api";
import type { TerminalTab, TerminalTabStatus } from "../../lib/workbenchTabs";
import { buildTerminalTabTitle } from "./terminalThemes";

interface UseTerminalSessionOptions {
  isRemote: boolean;
  cwd: string;
  restartSeq: number;
  termRef: RefObject<Terminal | null>;
  fitRef: RefObject<FitAddon | null>;
  wsRef: RefObject<WebSocket | null>;
  sessionIdRef: RefObject<string | undefined>;
  onUpdateTab: (patch: Partial<TerminalTab>) => void;
  onCwdResolved: (cwd: string) => void;
  onExitCode: (code: number | null) => void;
  onConnError: (msg: string | null) => void;
  L: (zh: string, en: string) => string;
}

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

export function useTerminalSession({
  isRemote,
  cwd,
  restartSeq,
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
    if (isRemote) return;
    let cancelled = false;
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

    const connectToSession = (sid: string, allowRecreate: boolean) => {
      if (cancelled) return;
      const ws = new WebSocket(terminalWebSocketUrl(sid));
      ws.binaryType = "arraybuffer";
      wsRef.current = ws;

      let receivedMeta = false;
      ws.onopen = () => {
        if (cancelled) {
          ws.close();
          return;
        }
        const t = termRef.current;
        if (t) {
          fitRef.current?.fit();
          ws.send(JSON.stringify({ type: "resize", cols: t.cols, rows: t.rows }));
          t.focus();
        }
      };

      ws.onmessage = (ev) => {
        if (cancelled) return;
        if (ev.data instanceof ArrayBuffer) {
          termRef.current?.write(new Uint8Array(ev.data));
          return;
        }
        if (typeof ev.data === "string") {
          handleControlMessage(ev.data, {
            onMeta: (s) => {
              receivedMeta = true;
              applyMeta(s);
            },
            onExit: (code) => {
              onExitCode(code);
              onUpdateTabRef.current({ status: code === 0 ? "exited" : "error" });
            },
          });
        }
      };

      ws.onclose = () => {
        if (!cancelled && !receivedMeta && allowRecreate) {
          sessionIdRef.current = undefined;
          void createAndAttach(cwd);
        }
      };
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

    if (sessionIdRef.current && restartSeq === 0) {
      connectToSession(sessionIdRef.current, true);
    } else {
      void createAndAttach(cwd);
    }

    return () => {
      cancelled = true;
      const ws = wsRef.current;
      wsRef.current = null;
      if (ws) ws.close();
    };
  }, [isRemote, restartSeq, cwd, L]);
}
