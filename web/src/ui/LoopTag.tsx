import { Infinity as InfinityIcon, Lock, RefreshCw } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "../lib/i18n";
import { isImeComposing } from "../lib/ime";
import "./LoopTag.css";

export interface RsiBoardShortcut {
  version: number;
  title: string;
  open: () => void;
}

/** RSI keeps one conversation going toward a goal; Fresh Loop starts a clean session each round from a prompt. */
export type LoopKind = "rsi" | "fresh";

interface LoopProps {
  kind: LoopKind;
  rounds: number;
  retrying?: boolean;
  /** RSI's goal, or the prompt Fresh Loop feeds each round. */
  text: string;
  /** The user has edited the goal, so cats can only read it. */
  locked?: boolean;
  leadName: string;
  onStop: () => void | Promise<void>;
  onSave: (text: string) => void | Promise<void>;
}

const POPOVER_WIDTH = 328;

export function LoopIcon({ kind, size, strokeWidth }: { kind: LoopKind; size: number; strokeWidth?: number }) {
  const Icon = kind === "fresh" ? RefreshCw : InfinityIcon;
  return <Icon size={kind === "fresh" ? size - 1 : size} strokeWidth={strokeWidth} />;
}

/** Sits beside the topic title while a loop runs: which round it is on, and the board if there is one. */
export function LoopTag({ board, ...loop }: LoopProps & { board?: RsiBoardShortcut | null }) {
  const { L } = useI18n();
  const [open, setOpen] = useState(false);
  const anchorRef = useRef<HTMLButtonElement>(null);
  const progress = useLoopProgress(loop);
  const name = loop.kind === "fresh" ? L("冷启", "Fresh") : "RSI";
  return (
    <span className={`status-tag is-split loop-tag${loop.retrying ? " is-retrying" : ""}`}>
      <button
        ref={anchorRef}
        type="button"
        className={`status-tag-jump${open ? " is-open" : ""}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        aria-label={`${name} ${progress}`.trim()}
        title={loop.kind === "fresh" ? L("冷启循环的引导词", "Fresh Loop prompt") : L("RSI 目标", "RSI goal")}
        onClick={() => setOpen((v) => !v)}
      >
        <LoopIcon kind={loop.kind} size={13} strokeWidth={2.2} />
        <span>{progress || name}</span>
      </button>
      {board && (
        <button
          type="button"
          className="loop-tag-board"
          title={L(`打开看板：${board.title}`, `Open board: ${board.title}`)}
          aria-label={L(`打开看板 ${board.title} v${board.version}`, `Open board ${board.title} v${board.version}`)}
          onClick={board.open}
        >
          <span className="loop-tag-board-name">{L("看板 ", "Board ")}</span>
          {`v${board.version}`}
        </button>
      )}
      {open && <LoopPopover {...loop} anchorRef={anchorRef} onClose={() => setOpen(false)} />}
    </span>
  );
}

function useLoopProgress({ rounds, retrying }: Pick<LoopProps, "rounds" | "retrying">): string {
  const { L } = useI18n();
  if (retrying) return L("重试中", "Retrying");
  return rounds > 0 ? L(`第 ${rounds} 轮`, `Round ${rounds}`) : "";
}

function LoopPopover({
  anchorRef,
  onClose,
  ...loop
}: LoopProps & { anchorRef: RefObject<HTMLButtonElement | null>; onClose: () => void }) {
  const { L } = useI18n();
  const popRef = useRef<HTMLDivElement>(null);
  const [editing, setEditing] = useState(false);
  const stopEditing = useCallback(() => setEditing(false), []);
  const pos = usePopoverBelow(anchorRef);
  useDismiss(popRef, anchorRef, editing ? stopEditing : onClose, onClose);
  const progress = useLoopProgress(loop);
  const name = loop.kind === "fresh" ? L("冷启循环", "Fresh Loop") : "RSI";

  if (!pos) return null;
  return createPortal(
    <div
      ref={popRef}
      className={`loop-pop${loop.retrying ? " is-retrying" : ""}`}
      role="dialog"
      aria-label={loop.kind === "fresh" ? L("冷启循环与引导词", "Fresh Loop and prompt") : L("RSI 与目标", "RSI and goal")}
      style={pos}
    >
      <button
        type="button"
        role="switch"
        aria-checked
        aria-label={name}
        className="loop-pop-switch"
        title={L("关掉后，做完手上这一轮就停", "Turn off to stop after the current round")}
        onClick={() => void loop.onStop()}
      >
        <LoopIcon kind={loop.kind} size={15} />
        <span>{name}</span>
        <span className="loop-pop-round">{progress}</span>
        <span className="toggle-switch is-on" aria-hidden="true" />
      </button>
      {editing ? (
        <LoopTextEditor kind={loop.kind} initial={loop.text} onDone={stopEditing} onSave={loop.onSave} />
      ) : (
        <LoopText {...loop} onEdit={() => setEditing(true)} />
      )}
    </div>,
    document.body,
  );
}

function LoopText({
  kind,
  rounds,
  text,
  locked,
  leadName,
  onEdit,
}: Pick<LoopProps, "kind" | "rounds" | "text" | "locked" | "leadName"> & { onEdit: () => void }) {
  const { L } = useI18n();
  const shown = text.trim();
  const drafter = leadName || L("统筹", "The Lead");
  const empty =
    kind === "fresh"
      ? L("没有引导词", "No prompt")
      : rounds > 1
        ? L(`${drafter}会在下一轮起草`, `${drafter} will draft it next round`)
        : L(`${drafter}会在第一轮起草`, `${drafter} will draft it in round 1`);
  return (
    <button
      type="button"
      className={`loop-text${shown ? "" : " is-empty"}`}
      onClick={onEdit}
    >
      {shown && locked && (
        <span className="loop-text-lock" title={L("你改过，猫只能读", "Edited by you; cats can only read it")}>
          <Lock size={12} />
        </span>
      )}
      {shown || empty}
    </button>
  );
}

/** Edits a goal or prompt in place. The recipient menu also uses it, to write the prompt before Fresh Loop starts. */
export function LoopTextEditor({
  kind,
  initial,
  starting = false,
  onDone,
  onSave,
}: {
  kind: LoopKind;
  initial: string;
  /** Saving also starts the loop. */
  starting?: boolean;
  onDone: () => void;
  onSave: (text: string) => void | Promise<void>;
}) {
  const { L } = useI18n();
  const [draft, setDraft] = useState(initial);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  const inputRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    const el = inputRef.current;
    el?.focus();
    el?.setSelectionRange(el.value.length, el.value.length);
  }, []);

  const save = async () => {
    if (saving) return;
    setSaving(true);
    setError("");
    try {
      await onSave(draft);
      onDone();
    } catch (err) {
      setError(err instanceof Error ? err.message : L("保存失败，请重试", "Save failed, please try again"));
      setSaving(false);
    }
  };

  return (
    <div className="loop-text-editor">
      <textarea
        ref={inputRef}
        className="loop-text-input"
        value={draft}
        disabled={saving}
        aria-label={kind === "fresh" ? L("每轮引导词", "Per-round prompt") : L("目标", "Goal")}
        placeholder={
          kind === "fresh"
            ? L("先读哪份文档、怎么往下推进；它不记得前几轮聊过什么", "Which docs to read first and how to proceed; it remembers nothing from earlier rounds")
            : L("做到什么算完成、哪些不能碰；留空则由统筹起草", "What counts as done, what is off limits; leave empty to let the Lead draft it")
        }
        onChange={(e) => setDraft(e.target.value)}
        onKeyDown={(e) => {
          if (isImeComposing(e)) return;
          if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
            e.preventDefault();
            void save();
          }
        }}
      />
      {error && <div className="loop-text-error">{error}</div>}
      <div className="loop-text-actions">
        <button type="button" className="btn ghost btn-sm" disabled={saving} onClick={onDone}>
          {L("取消", "Cancel")}
        </button>
        <button type="button" className="btn primary btn-sm" disabled={saving} onClick={() => void save()}>
          {starting
            ? saving ? L("开启中…", "Starting…") : L("开启", "Start")
            : saving ? L("保存中…", "Saving…") : L("保存", "Save")}
        </button>
      </div>
    </div>
  );
}

function usePopoverBelow(anchorRef: RefObject<HTMLButtonElement | null>) {
  const [pos, setPos] = useState<{ top: number; left: number; width: number } | null>(null);
  useLayoutEffect(() => {
    const place = () => {
      const rect = anchorRef.current?.getBoundingClientRect();
      if (!rect) return;
      const width = Math.min(POPOVER_WIDTH, window.innerWidth - 24);
      setPos({
        width,
        left: Math.max(12, Math.min(rect.left, window.innerWidth - width - 12)),
        top: Math.min(window.innerHeight - 120, rect.bottom + 6),
      });
    };
    place();
    window.addEventListener("resize", place);
    window.addEventListener("scroll", place, true);
    return () => {
      window.removeEventListener("resize", place);
      window.removeEventListener("scroll", place, true);
    };
  }, [anchorRef]);
  return pos;
}

function useDismiss(
  popRef: RefObject<HTMLDivElement | null>,
  anchorRef: RefObject<HTMLButtonElement | null>,
  onEscape: () => void,
  onOutside: () => void,
) {
  useEffect(() => {
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (!popRef.current?.contains(target) && !anchorRef.current?.contains(target)) onOutside();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || isImeComposing(e)) return;
      e.stopPropagation();
      onEscape();
    };
    document.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown, true);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown, true);
    };
  }, [popRef, anchorRef, onEscape, onOutside]);
}
