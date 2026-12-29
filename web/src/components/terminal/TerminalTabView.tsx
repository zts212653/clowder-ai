import "@xterm/xterm/css/xterm.css";
import { FitAddon } from "@xterm/addon-fit";
import { Terminal } from "@xterm/xterm";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { api, type ProjectWorktrees, type Topic } from "../../lib/api";
import { useI18n } from "../../lib/i18n";
import { relayClient } from "../../lib/relayClient";
import type { TerminalTab } from "../../lib/workbenchTabs";
import {
  extractTerminalQuote,
  readTerminalDarkSurface,
  resolveTerminalSurfaceTheme,
  writeTerminalDarkSurface,
} from "./terminalThemes";
import { TerminalToolbar, type TerminalDirOption } from "./TerminalToolbar";
import { useTerminalSession, type TerminalSocket } from "./useTerminalSession";
import "./TerminalTabView.css";

interface TerminalTabViewProps {
  tab: TerminalTab;
  topic: Topic;
  worktreeRepos: ProjectWorktrees[];
  onUpdateTab: (patch: Partial<TerminalTab>) => void;
  onQuoteToChat: (text: string) => void;
}

const TERM_FONT_FAMILY =
  '"Noto Sans Mono Variable", "Noto Sans Mono", ui-monospace, "SF Mono", Menlo, "Cascadia Mono", Consolas, "Noto Sans SC", monospace';

function buildDirOptions(
  topic: Topic,
  worktreeRepos: ProjectWorktrees[],
  L: (zh: string, en: string) => string,
): TerminalDirOption[] {
  const seen = new Set<string>();
  const out: TerminalDirOption[] = [];
  const add = (opt: TerminalDirOption) => {
    const key = opt.path.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
    if (!key || seen.has(key)) return;
    seen.add(key);
    out.push(opt);
  };
  topic.projects.forEach((p, idx) => {
    add({
      path: p.path,
      label: p.name,
      tag: idx === 0 ? L("主项目", "Primary") : L("参考目录", "Reference"),
    });
  });
  for (const repo of worktreeRepos) {
    for (const wt of repo.worktrees) {
      if (wt.isMain) continue;
      add({ path: wt.path, label: wt.branch || repo.projectName, tag: "worktree", isWorktree: true });
    }
  }
  return out;
}

function applyViewportBackground(container: HTMLElement | null, bg: string | undefined) {
  if (!container) return;
  const vp = container.querySelector<HTMLElement>(".xterm-viewport");
  if (vp) vp.style.backgroundColor = bg || "transparent";
}

function useXtermMount(
  mountRef: React.RefObject<HTMLDivElement | null>,
  wsRef: React.RefObject<TerminalSocket | null>,
  preferDark: boolean,
  disabled: boolean,
) {
  const termRef = useRef<Terminal | null>(null);
  const fitRef = useRef<FitAddon | null>(null);

  useEffect(() => {
    const container = mountRef.current;
    if (!container || disabled) return;
    const initialTheme = resolveTerminalSurfaceTheme(preferDark).theme;
    const term = new Terminal({
      cursorBlink: true,
      fontSize: 13,
      lineHeight: 1.45,
      fontFamily: TERM_FONT_FAMILY,
      theme: initialTheme,
      scrollback: 4000,
    });
    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.open(container);
    applyViewportBackground(container, initialTheme.background);
    fitAddon.fit();
    termRef.current = term;
    fitRef.current = fitAddon;

    const encoder = new TextEncoder();
    const inputDisp = term.onData((data) => {
      const ws = wsRef.current;
      if (ws && ws.isOpen()) ws.send(encoder.encode(data));
    });

    let timer: ReturnType<typeof setTimeout> | null = null;
    const ro = new ResizeObserver(() => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        try {
          fitAddon.fit();
        } catch {
          return;
        }
        const ws = wsRef.current;
        if (ws && ws.isOpen()) {
          ws.send(JSON.stringify({ type: "resize", cols: term.cols, rows: term.rows }));
        }
      }, 40);
    });
    ro.observe(container);

    return () => {
      if (timer) clearTimeout(timer);
      ro.disconnect();
      inputDisp.dispose();
      term.dispose();
      termRef.current = null;
      fitRef.current = null;
    };
  }, [disabled]);

  return { termRef, fitRef };
}

export function TerminalTabView({
  tab,
  topic,
  worktreeRepos,
  onUpdateTab,
  onQuoteToChat,
}: TerminalTabViewProps) {
  const { L } = useI18n();
  const disabled = useSyncExternalStore(
    (cb) => relayClient.subscribe(cb),
    () => relayClient.isRestrictedRemoteMode(),
  );
  const mountRef = useRef<HTMLDivElement>(null);
  const wsRef = useRef<TerminalSocket | null>(null);
  const sessionIdRef = useRef<string | undefined>(tab.sessionId);

  const [preferDark, setPreferDark] = useState<boolean>(readTerminalDarkSurface);
  const [surfaceMeta, setSurfaceMeta] = useState(() => resolveTerminalSurfaceTheme(readTerminalDarkSurface()));
  const [exitCode, setExitCode] = useState<number | null>(null);
  const [connError, setConnError] = useState<string | null>(null);
  const [quoteNotice, setQuoteNotice] = useState(false);
  const [restartSeq, setRestartSeq] = useState(0);
  const [reconnectSeq, setReconnectSeq] = useState(0);
  const [cwdOverride, setCwdOverride] = useState<string>(tab.cwd);

  const dirOptions = useMemo(() => buildDirOptions(topic, worktreeRepos, L), [topic, worktreeRepos, L]);
  const { termRef, fitRef } = useXtermMount(mountRef, wsRef, preferDark, disabled);

  useEffect(() => {
    const syncTheme = () => {
      const next = resolveTerminalSurfaceTheme(preferDark);
      setSurfaceMeta(next);
      if (termRef.current) termRef.current.options.theme = next.theme;
      applyViewportBackground(mountRef.current, next.theme.background);
    };
    syncTheme();
    const obs = new MutationObserver(syncTheme);
    obs.observe(document.documentElement, { attributes: true, attributeFilter: ["data-theme", "data-ui-style"] });
    return () => obs.disconnect();
  }, [preferDark, termRef]);

  useTerminalSession({
    disabled,
    cwd: cwdOverride,
    restartSeq,
    reconnectSeq,
    termRef,
    fitRef,
    wsRef,
    sessionIdRef,
    onUpdateTab,
    onCwdResolved: setCwdOverride,
    onExitCode: setExitCode,
    onConnError: setConnError,
    L,
  });

  const handleReconnect = useCallback(() => {
    setReconnectSeq((n) => n + 1);
  }, []);

  const handleRestart = useCallback(
    (nextCwd?: string) => {
      const oldId = sessionIdRef.current;
      sessionIdRef.current = undefined;
      if (oldId) void api.deleteTerminal(oldId).catch(() => {});
      termRef.current?.reset();
      if (nextCwd && nextCwd !== cwdOverride) setCwdOverride(nextCwd);
      setReconnectSeq(0);
      setRestartSeq((n) => n + 1);
    },
    [cwdOverride, termRef],
  );

  const handleClear = useCallback(() => {
    termRef.current?.clear();
    if (sessionIdRef.current) void api.clearTerminal(sessionIdRef.current).catch(() => {});
    termRef.current?.focus();
  }, [termRef]);

  const handleSendToChat = useCallback(() => {
    if (!termRef.current) return;
    const text = extractTerminalQuote(termRef.current);
    if (!text) return;
    onQuoteToChat(text);
    setQuoteNotice(true);
    setTimeout(() => setQuoteNotice(false), 1600);
  }, [onQuoteToChat, termRef]);

  const handleToggleDarkSurface = useCallback(() => {
    setPreferDark((prev) => {
      const next = !prev;
      writeTerminalDarkSurface(next);
      return next;
    });
  }, []);

  if (disabled) {
    return (
      <div className="term-view term-view-empty">
        <p>{L("远程访问模式下暂不支持交互式终端，请升级目标电脑猫咖或在同主权电脑端使用。", "Interactive terminal requires a paired same-owner computer running an updated Clowder host.")}</p>
      </div>
    );
  }

  return (
    <div className={`term-view${surfaceMeta.isDarkSurface ? " is-dark-surface" : ""}`}>
      <TerminalToolbar
        cwd={cwdOverride}
        shell={tab.shell || ""}
        dirOptions={dirOptions}
        preferDarkSurface={preferDark}
        appDark={surfaceMeta.appDark}
        quoteNotice={quoteNotice}
        onChangeCwd={(dirPath) => handleRestart(dirPath)}
        onSendToChat={handleSendToChat}
        onToggleDarkSurface={handleToggleDarkSurface}
        onClear={handleClear}
        onRestart={() => handleRestart()}
      />
      <div className="term-canvas-wrap" style={{ background: surfaceMeta.theme.background }} onClick={() => termRef.current?.focus()}>
        <div className="term-xterm-host" ref={mountRef} />
      </div>
      {(exitCode !== null || connError) && (
        <div className="term-status-strip" role="status">
          <span>
            {connError || L(`终端会话已结束（退出码 ${exitCode}）`, `Terminal exited (code ${exitCode})`)}
          </span>
          {connError && exitCode === null && sessionIdRef.current ? (
            <button type="button" onClick={handleReconnect}>
              {L("重新连接", "Reconnect")}
            </button>
          ) : (
            <button type="button" onClick={() => handleRestart()}>
              {L("重新启动", "Restart")}
            </button>
          )}
        </div>
      )}
    </div>
  );
}

export default TerminalTabView;
