import { Check, Lock, RefreshCw, Target } from "lucide-react";
import { useCallback, useEffect, useLayoutEffect, useRef, useState, type RefObject } from "react";
import { createPortal } from "react-dom";
import { useI18n } from "../lib/i18n";
import { isImeComposing } from "../lib/ime";

const isMac =
  typeof navigator !== "undefined" &&
  /Mac|iPhone|iPad/.test(navigator.platform || navigator.userAgent);

function EndlessGoalEditor({
  goalDraft,
  goalSaving,
  goalError,
  setGoalDraft,
  onCancel,
  onSave,
}: {
  goalDraft: string;
  goalSaving: boolean;
  goalError: string;
  setGoalDraft: (v: string) => void;
  onCancel: () => void;
  onSave: () => void;
}) {
  const { L } = useI18n();
  const goalTextareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    const ta = goalTextareaRef.current;
    if (!ta) return;
    ta.focus();
    const end = ta.value.length;
    ta.setSelectionRange(end, end);
  }, []);

  return (
    <div className="endless-goal-editor">
      <textarea
        ref={goalTextareaRef}
        className="endless-goal-ta"
        value={goalDraft}
        disabled={goalSaving}
        placeholder={L(
          "写下本话题的终极目标、禁止滑向的红线与检验标准…",
          "Describe the ultimate goal, hard constraints, and acceptance criteria…",
        )}
        onChange={(e) => setGoalDraft(e.target.value)}
        onKeyDown={(e) => {
          if (isImeComposing(e)) return;
          if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
            e.preventDefault();
            onSave();
          }
        }}
      />
      {goalError && <div className="endless-goal-err">{goalError}</div>}
      <div className="endless-goal-actions">
        <span className="endless-goal-foot">
          {goalDraft.trim()
            ? L(
                `保存后锁定为你的口径 · ${isMac ? "⌘↵" : "Ctrl+↵"}`,
                `Locked as your wording once saved · ${isMac ? "⌘↵" : "Ctrl+↵"}`,
              )
            : L("留空保存将由统筹重新起草", "Leave empty to let the Lead draft it")}
        </span>
        <div className="endless-goal-btn-row">
          <button type="button" className="btn ghost btn-sm" disabled={goalSaving} onClick={onCancel}>
            {L("取消", "Cancel")}
          </button>
          <button type="button" className="btn primary btn-sm" disabled={goalSaving} onClick={onSave}>
            {goalSaving ? L("保存中…", "Saving…") : L("保存目标", "Save goal")}
          </button>
        </div>
      </div>
    </div>
  );
}

function useEndlessGoalPopoverPosition(
  anchorRef: RefObject<HTMLButtonElement | null>,
  goalPopRef: RefObject<HTMLDivElement | null>,
  goalEditing: boolean,
  onCancelEdit: () => void,
  onClose: () => void,
) {
  const [goalPos, setGoalPos] = useState<{ top?: number; bottom?: number; maxHeight?: number; right: number; width: number } | null>(null);

  const updateGoalPos = useCallback(() => {
    const btn = anchorRef.current;
    if (!btn) return;
    const rect = btn.getBoundingClientRect();
    const vw = window.innerWidth;
    const width = Math.min(392, Math.max(260, vw - 24));
    const right = Math.max(12, Math.min(vw - width - 12, vw - rect.right));
    const vh = window.innerHeight;
    // The new-topic page keeps the button at the bottom: open upwards there.
    const vertical =
      rect.top > vh / 2
        ? { bottom: vh - rect.top + 8, maxHeight: rect.top - 16 }
        : { top: Math.min(vh - 120, rect.bottom + 8) };
    setGoalPos({ ...vertical, right, width });
  }, [anchorRef]);

  useLayoutEffect(() => {
    updateGoalPos();
    window.addEventListener("resize", updateGoalPos);
    window.addEventListener("scroll", updateGoalPos, true);
    return () => {
      window.removeEventListener("resize", updateGoalPos);
      window.removeEventListener("scroll", updateGoalPos, true);
    };
  }, [updateGoalPos]);

  useEffect(() => {
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (
        (goalPopRef.current && goalPopRef.current.contains(target)) ||
        (anchorRef.current && anchorRef.current.contains(target))
      ) {
        return;
      }
      onClose();
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (goalEditing) {
          e.stopPropagation();
          onCancelEdit();
        } else {
          onClose();
        }
      }
    };
    document.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [anchorRef, goalPopRef, goalEditing, onCancelEdit, onClose]);

  return goalPos;
}

function EndlessGoalReadView({
  trimmedGoal,
  goalSavedFlash,
  onStartEdit,
}: {
  trimmedGoal: string;
  goalSavedFlash: boolean;
  onStartEdit: () => void;
}) {
  const { L } = useI18n();
  return (
    <>
      <button
        type="button"
        className={`endless-goal-read${!trimmedGoal ? " is-empty" : ""}`}
        onClick={onStartEdit}
        title={L("点击直接修改本话题唯一目标", "Click to edit the topic goal")}
      >
        {trimmedGoal ||
          L(
            "当前尚未设定目标。开启 RSI 模式后，统筹 Agent 会在首轮自动起草初稿；你也可以现在点击这里提前写下目标与红线。",
            "No goal set yet. The Lead will draft one on the first round, or click here to write your own goal and constraints now.",
          )}
        <span className="endless-goal-read-hint">
          {trimmedGoal
            ? L(
                "点击正文直接修改 · 保存后锁定为你的口径（Agent 仅只读）",
                "Click to edit · Locked as read-only for agents once saved",
              )
            : L(
                "点击直接输入，或等待统筹在下一轮起草初稿",
                "Click to write now, or let the Lead draft on the next round",
              )}
        </span>
      </button>
      <div className="endless-goal-actions">
        {goalSavedFlash ? (
          <span className="endless-goal-saved">
            <Check size={12} strokeWidth={2.3} />
            {L("已保存，下轮开头自动注入", "Saved — injected on the next round")}
          </span>
        ) : (
          <span className="endless-goal-foot">
            {L("每轮开头自动注入全员 · 每 15 轮换气自检", "Injected every round · Self-check every 15 rounds")}
          </span>
        )}
      </div>
    </>
  );
}

function useEndlessGoalEditState(onSaveEndlessGoal: (goal: string) => void | Promise<void>) {
  const { L } = useI18n();
  const [goalEditing, setGoalEditing] = useState(false);
  const [goalDraft, setGoalDraft] = useState("");
  const [goalSaving, setGoalSaving] = useState(false);
  const [goalError, setGoalError] = useState("");
  const [goalSavedFlash, setGoalSavedFlash] = useState(false);
  const savedTimerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (savedTimerRef.current !== null) window.clearTimeout(savedTimerRef.current);
    };
  }, []);

  const cancelEdit = useCallback(() => {
    setGoalEditing(false);
    setGoalError("");
  }, []);

  const startEdit = useCallback((initialGoal: string) => {
    setGoalDraft(initialGoal);
    setGoalError("");
    setGoalEditing(true);
  }, []);

  const handleSaveGoal = async () => {
    if (goalSaving) return;
    setGoalSaving(true);
    setGoalError("");
    try {
      await onSaveEndlessGoal(goalDraft);
      setGoalEditing(false);
      setGoalSavedFlash(true);
      if (savedTimerRef.current !== null) window.clearTimeout(savedTimerRef.current);
      savedTimerRef.current = window.setTimeout(() => setGoalSavedFlash(false), 2200);
    } catch (err) {
      setGoalError(err instanceof Error ? err.message : L("保存失败，请重试", "Save failed, please try again"));
    } finally {
      setGoalSaving(false);
    }
  };

  return {
    goalEditing, goalDraft, setGoalDraft, goalSaving, goalError, goalSavedFlash,
    cancelEdit, startEdit, handleSaveGoal,
  };
}

export interface EndlessGoalPopoverProps {
  anchorRef: RefObject<HTMLButtonElement | null>;
  endlessRounds: number;
  endlessRetrying: boolean;
  endlessGoal: string;
  endlessGoalSource: "agent" | "manual" | "";
  busy: boolean;
  onClose: () => void;
  onStopEndless: () => void;
  onSaveEndlessGoal: (goal: string) => void | Promise<void>;
}

export function EndlessGoalPopover({
  anchorRef,
  endlessRounds,
  endlessRetrying,
  endlessGoal,
  endlessGoalSource,
  busy,
  onClose,
  onStopEndless,
  onSaveEndlessGoal,
}: EndlessGoalPopoverProps) {
  const { L } = useI18n();
  const goalPopRef = useRef<HTMLDivElement>(null);
  const edit = useEndlessGoalEditState(onSaveEndlessGoal);
  const goalPos = useEndlessGoalPopoverPosition(
    anchorRef,
    goalPopRef,
    edit.goalEditing,
    edit.cancelEdit,
    onClose,
  );

  if (!goalPos) return null;
  const trimmedGoal = endlessGoal.trim();
  const goalBadge = !trimmedGoal
    ? { kind: "empty", label: L("待首轮起草", "Drafted on round 1") }
    : endlessGoalSource === "manual"
      ? { kind: "human", label: L("你已修订 · 只读锁定", "Edited by you · Locked") }
      : { kind: "agent", label: L("Agent 首轮起草 · 仅你可改", "Drafted by agent · Only you can edit") };

  return createPortal(
    <div
      ref={goalPopRef}
      className="endless-goal-popover"
      role="dialog"
      aria-label={L("RSI 模式与话题目标", "RSI mode & topic goal")}
      style={goalPos}
    >
      <div className="endless-goal-head">
        <div className="endless-goal-head-title">
          <Target size={14} strokeWidth={2} className="endless-goal-ico" />
          <span>
            {L("RSI 模式", "RSI mode")}
            {endlessRetrying
              ? L(" · 重试中", " · Retrying")
              : endlessRounds > 0
                ? L(` · 第 ${endlessRounds} 轮`, ` · Round ${endlessRounds}`)
                : ""}
          </span>
        </div>
        <button
          type="button"
          className="endless-goal-stop-btn"
          disabled={busy || edit.goalSaving}
          onClick={onStopEndless}
        >
          {L("关闭 RSI", "Stop")}
        </button>
      </div>

      <div className="endless-goal-body">
        <div className="endless-goal-label-row">
          <span className="endless-goal-label">{L("本话题唯一目标", "Topic goal")}</span>
          <span
            className={
              goalBadge.kind === "human"
                ? "endless-goal-badge is-human"
                : goalBadge.kind === "agent"
                  ? "endless-goal-badge is-agent"
                  : "endless-goal-badge is-empty"
            }
          >
            {goalBadge.kind === "human" && <Lock size={10.5} strokeWidth={2.2} />}
            {goalBadge.label}
          </span>
        </div>

        {edit.goalEditing ? (
          <EndlessGoalEditor
            goalDraft={edit.goalDraft}
            goalSaving={edit.goalSaving}
            goalError={edit.goalError}
            setGoalDraft={edit.setGoalDraft}
            onCancel={edit.cancelEdit}
            onSave={() => void edit.handleSaveGoal()}
          />
        ) : (
          <EndlessGoalReadView
            trimmedGoal={trimmedGoal}
            goalSavedFlash={edit.goalSavedFlash}
            onStartEdit={() => edit.startEdit(endlessGoal)}
          />
        )}
      </div>
    </div>,
    document.body,
  );
}

export interface FreshLoopPopoverProps {
  anchorRef: RefObject<HTMLButtonElement | null>;
  freshLoopMode: boolean;
  freshLoopRounds: number;
  freshLoopPrompt: string;
  busy: boolean;
  onClose: () => void;
  onUpdateFreshLoop: (patch: { freshLoopMode?: boolean; freshLoopPrompt?: string }) => void | Promise<void>;
}

export function FreshLoopPopover({
  anchorRef,
  freshLoopMode,
  freshLoopRounds,
  freshLoopPrompt,
  busy,
  onClose,
  onUpdateFreshLoop,
}: FreshLoopPopoverProps) {
  const { L } = useI18n();
  const popRef = useRef<HTMLDivElement>(null);
  const taRef = useRef<HTMLTextAreaElement>(null);
  const [draft, setDraft] = useState(freshLoopPrompt);
  const [saving, setSaving] = useState(false);
  const [errMsg, setErrMsg] = useState("");
  const [savedFlash, setSavedFlash] = useState(false);
  const flashTimerRef = useRef<number | null>(null);

  useEffect(() => {
    setDraft(freshLoopPrompt);
  }, [freshLoopPrompt]);

  useEffect(() => {
    const ta = taRef.current;
    if (!ta) return;
    ta.focus();
    const end = ta.value.length;
    ta.setSelectionRange(end, end);
  }, []);

  useEffect(() => {
    return () => {
      if (flashTimerRef.current !== null) window.clearTimeout(flashTimerRef.current);
    };
  }, []);

  const pos = useEndlessGoalPopoverPosition(anchorRef, popRef, false, onClose, onClose);
  if (!pos) return null;

  const runPatch = async (patch: { freshLoopMode?: boolean; freshLoopPrompt?: string }, closeAfter: boolean) => {
    if (saving || busy) return;
    setSaving(true);
    setErrMsg("");
    try {
      await onUpdateFreshLoop(patch);
      if (closeAfter) {
        onClose();
        return;
      }
      setSavedFlash(true);
      if (flashTimerRef.current !== null) window.clearTimeout(flashTimerRef.current);
      flashTimerRef.current = window.setTimeout(() => setSavedFlash(false), 2200);
    } catch (err) {
      setErrMsg(err instanceof Error ? err.message : L("操作失败，请重试", "Action failed, please try again"));
    } finally {
      setSaving(false);
    }
  };

  return createPortal(
    <div
      ref={popRef}
      className="endless-goal-popover"
      role="dialog"
      aria-label={L("冷启循环与引导词", "Fresh Loop & prompt")}
      style={pos}
    >
      <div className="endless-goal-head">
        <div className="endless-goal-head-title">
          <RefreshCw size={14} strokeWidth={2} className="endless-goal-ico" />
          <span>
            {L("冷启循环", "Fresh Loop")}
            {freshLoopMode && freshLoopRounds > 0
              ? L(` · 第 ${freshLoopRounds} 轮`, ` · Round ${freshLoopRounds}`)
              : ""}
          </span>
        </div>
        {freshLoopMode && (
          <button
            type="button"
            className="endless-goal-stop-btn"
            disabled={busy || saving}
            onClick={() => void runPatch({ freshLoopMode: false }, true)}
          >
            {L("关闭循环", "Stop")}
          </button>
        )}
      </div>

      <div className="endless-goal-body">
        <div className="endless-goal-label-row">
          <span className="endless-goal-label">{L("每轮引导词", "Per-round prompt")}</span>
          <span className={`endless-goal-badge ${freshLoopMode ? "is-human" : "is-empty"}`}>
            {freshLoopMode ? L("运行中", "Running") : L("未开启", "Off")}
          </span>
        </div>

        <div className="endless-goal-editor">
          <textarea
            ref={taRef}
            className="endless-goal-ta"
            value={draft}
            disabled={saving || busy}
            placeholder={L(
              "写下每轮重启新会话时喂给统筹的文字（例如指示它读哪份文档、怎么推进）…",
              "Write the text fed to a fresh Lead session each round (e.g. which docs to read and how to proceed)…",
            )}
            onChange={(e) => setDraft(e.target.value)}
            onKeyDown={(e) => {
              if (isImeComposing(e)) return;
              if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                e.preventDefault();
                void runPatch(
                  freshLoopMode ? { freshLoopPrompt: draft } : { freshLoopPrompt: draft, freshLoopMode: true },
                  !freshLoopMode,
                );
              }
            }}
          />
          {errMsg && <div className="endless-goal-err">{errMsg}</div>}
          <div className="endless-goal-actions">
            {savedFlash ? (
              <span className="endless-goal-saved">
                <Check size={12} strokeWidth={2.3} />
                {L("已保存，下轮生效", "Saved for next round")}
              </span>
            ) : (
              <span className="endless-goal-foot">
                {L(
                  `每轮清空上下文，只喂这段字与新人类插话 · ${isMac ? "⌘↵" : "Ctrl+↵"}`,
                  `Clears context each round; feeds this text + new human input · ${isMac ? "⌘↵" : "Ctrl+↵"}`,
                )}
              </span>
            )}
            <div className="endless-goal-btn-row">
              {!freshLoopMode && (
                <button
                  type="button"
                  className="btn ghost btn-sm"
                  disabled={saving || busy}
                  onClick={() => void runPatch({ freshLoopPrompt: draft }, false)}
                >
                  {L("仅保存", "Save")}
                </button>
              )}
              <button
                type="button"
                className="btn primary btn-sm"
                disabled={saving || busy}
                onClick={() =>
                  void runPatch(
                    freshLoopMode ? { freshLoopPrompt: draft } : { freshLoopPrompt: draft, freshLoopMode: true },
                    !freshLoopMode,
                  )
                }
              >
                {saving
                  ? L("处理中…", "Saving…")
                  : freshLoopMode
                    ? L("保存引导词", "Save prompt")
                    : L("开启循环", "Start loop")}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>,
    document.body,
  );
}
