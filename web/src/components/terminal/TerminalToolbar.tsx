import {
  ChevronDown,
  Folder,
  GitBranch,
  MessageSquareQuote,
  Moon,
  RotateCw,
  Sun,
  Trash2,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { useI18n } from "../../lib/i18n";
import { formatDisplayCwd } from "./terminalThemes";

export interface TerminalDirOption {
  path: string;
  label: string;
  tag: string;
  isWorktree?: boolean;
}

interface TerminalToolbarProps {
  cwd: string;
  shell: string;
  dirOptions: TerminalDirOption[];
  preferDarkSurface: boolean;
  appDark: boolean;
  quoteNotice: boolean;
  onChangeCwd: (dirPath: string) => void;
  onSendToChat: () => void;
  onToggleDarkSurface: () => void;
  onClear: () => void;
  onRestart: () => void;
}

function normalizePath(p: string): string {
  return p.replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase();
}

export function TerminalToolbar({
  cwd,
  shell,
  dirOptions,
  preferDarkSurface,
  appDark,
  quoteNotice,
  onChangeCwd,
  onSendToChat,
  onToggleDarkSurface,
  onClear,
  onRestart,
}: TerminalToolbarProps) {
  const { L } = useI18n();
  const [menuOpen, setMenuOpen] = useState(false);
  const anchorRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!menuOpen) return;
    const onDown = (e: MouseEvent) => {
      if (anchorRef.current && !anchorRef.current.contains(e.target as Node)) {
        setMenuOpen(false);
      }
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setMenuOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
    };
  }, [menuOpen]);

  const canPickDir = dirOptions.length > 0;
  const displayCwd = formatDisplayCwd(cwd);
  const normCurrent = normalizePath(cwd);

  return (
    <div className="term-bar">
      <div className="term-bar-left" ref={anchorRef}>
        {canPickDir ? (
          <div className="term-cwd-anchor">
            <button
              type="button"
              className={`term-cwd-btn${menuOpen ? " is-open" : ""}`}
              title={cwd || L("切换终端目录", "Switch terminal directory")}
              aria-expanded={menuOpen}
              onClick={() => setMenuOpen((v) => !v)}
            >
              <Folder size={13} strokeWidth={1.8} className="term-cwd-ico" />
              <span className="term-cwd-text">{displayCwd}</span>
              <ChevronDown size={12} strokeWidth={2} className="term-cwd-caret" />
            </button>

            {menuOpen && (
              <div className="term-dir-pop" role="menu" aria-label={L("切换终端目录", "Switch terminal directory")}>
                <div className="term-dir-pop-title">{L("切换目录并重启终端", "Switch directory & restart")}</div>
                {dirOptions.map((opt) => {
                  const selected = normalizePath(opt.path) === normCurrent;
                  return (
                    <button
                      key={opt.path}
                      type="button"
                      role="menuitem"
                      className={`term-dir-item${selected ? " is-selected" : ""}`}
                      title={opt.path}
                      onClick={() => {
                        setMenuOpen(false);
                        if (!selected) onChangeCwd(opt.path);
                      }}
                    >
                      <span className="term-dir-item-main">
                        {opt.isWorktree ? <GitBranch size={12.5} /> : <Folder size={13} />}
                        <span className="term-dir-item-label">{opt.label}</span>
                      </span>
                      <span className="term-dir-item-tag">{opt.tag}</span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        ) : (
          <span className="term-cwd-static" title={cwd}>
            <Folder size={13} strokeWidth={1.8} className="term-cwd-ico" />
            <span className="term-cwd-text">{displayCwd}</span>
          </span>
        )}
        {shell && <span className="term-shell-meta">{shell}</span>}
      </div>

      <div className="term-bar-actions">
        <button
          type="button"
          className={`term-bar-btn is-accent${quoteNotice ? " is-copied" : ""}`}
          title={L("将选中内容或最近输出发到左侧输入框", "Send selection or recent output to chat")}
          aria-label={L("发到聊天", "Send to chat")}
          onClick={onSendToChat}
        >
          <MessageSquareQuote size={13} strokeWidth={1.8} />
          <span className="term-bar-btn-label">
            {quoteNotice ? L("已填入", "Inserted") : L("发到聊天", "Send to chat")}
          </span>
        </button>

        {!appDark && (
          <button
            type="button"
            className="term-bar-btn"
            title={preferDarkSurface ? L("切回浅纸终端", "Switch to light paper terminal") : L("切换暖炭深色终端", "Switch to dark charcoal terminal")}
            aria-label={preferDarkSurface ? L("切回浅纸终端", "Switch to light paper terminal") : L("切换暖炭深色终端", "Switch to dark charcoal terminal")}
            onClick={onToggleDarkSurface}
          >
            {preferDarkSurface ? <Sun size={13} strokeWidth={1.8} /> : <Moon size={13} strokeWidth={1.8} />}
          </button>
        )}

        <button
          type="button"
          className="term-bar-btn"
          title={L("清空终端输出", "Clear terminal")}
          aria-label={L("清空终端输出", "Clear terminal")}
          onClick={onClear}
        >
          <Trash2 size={13} strokeWidth={1.8} />
        </button>

        <button
          type="button"
          className="term-bar-btn"
          title={L("重启终端会话", "Restart terminal session")}
          aria-label={L("重启终端会话", "Restart terminal session")}
          onClick={onRestart}
        >
          <RotateCw size={13} strokeWidth={1.8} />
        </button>
      </div>
    </div>
  );
}
