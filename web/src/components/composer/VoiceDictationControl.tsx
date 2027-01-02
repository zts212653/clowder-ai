import { Check, Mic } from "lucide-react";
import { useEffect, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { getActivePlugins, subscribeActivePlugins } from "../../lib/activePlugins";
import { req } from "../../lib/api/client";
import { getDesktopPlatform } from "../../lib/desktopBridge";
import { useI18n } from "../../lib/i18n";
import { relayClient } from "../../lib/relayClient";
import {
  IDLE_DICTATION, createVoiceSession, needsSpaceBetween,
  type DictationDeps, type DictationRuntime, type DictationState, type LocalizeFn, type SpeechStatus,
} from "./voiceDictationSession";
import "./VoiceDictationControl.css";

const BAR_COUNT = 12;
const fmtSec = (s: number) => `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
const fmtMB = (b = 0) => `${Math.round(b / 1048576)} MB`;
const localSpeechActive = () => !relayClient.isRemoteMode() && getActivePlugins().some((p) => p.hasSpeech);

const SPEECH_DEPS: DictationDeps = {
  status: (signal) => req<SpeechStatus>("/api/v1/speech/status", { signal }, ""),
  prepare: (method, signal) => req<SpeechStatus>("/api/v1/speech/prepare", { method, signal }, ""),
  transcribe: async (wav, signal, timeoutMs = 120000) => {
    const { withAbortTimeout } = await import("../../lib/voiceAudio");
    return withAbortTimeout(signal, timeoutMs, (requestSignal) =>
      req<{ text?: string }>("/api/v1/speech/transcribe", {
        method: "POST", headers: { "Content-Type": "audio/wav" }, body: wav, signal: requestSignal,
      }, "").then((res) => (res.text ?? "").trim()),
    );
  },
  loadAudio: () => import("../../lib/voiceAudio"),
};

export function VoiceDictationControl({ draftKey, topicId, onInsertText }: {
  draftKey: string; topicId?: string; onInsertText: (text: string) => void;
}) {
  const { L } = useI18n();
  const hasSpeech = useSyncExternalStore(subscribeActivePlugins, localSpeechActive);
  const [snap, setSnap] = useState<DictationState>(IDLE_DICTATION);
  const micBtnRef = useRef<HTMLButtonElement | null>(null);
  const previewBodyRef = useRef<HTMLDivElement | null>(null);
  const barsRef = useRef<(SVGRectElement | null)[]>([]);
  const scope = `${draftKey}\0${topicId ?? ""}`;
  const micSupported = typeof navigator !== "undefined" && Boolean(navigator.mediaDevices?.getUserMedia);

  const rtRef = useRef<DictationRuntime>(null!);
  rtRef.current = {
    L,
    onInsertText,
    onState: setSnap,
    onLevel: (lvl) => {
      const t = Date.now() / 130;
      for (let i = 0; i < BAR_COUNT; i++) {
        const el = barsRef.current[i];
        if (!el) continue;
        const h = Math.max(3, Math.round(3 + lvl * (0.55 + 0.45 * Math.sin(t + i * 0.9)) * 15));
        el.setAttribute("height", String(h));
        el.setAttribute("y", String(10 - h / 2));
      }
    },
    onRecordingStarted: () => {
      const box = micBtnRef.current?.closest(".composer-box");
      const ae = document.activeElement;
      if (!ae || ae === document.body || box?.contains(ae)) {
        box?.querySelector<HTMLElement>(".rich-composer-editor")?.focus();
      }
    },
  };

  const [session] = useState(() => createVoiceSession(() => rtRef.current, SPEECH_DEPS));

  useEffect(() => {
    const el = previewBodyRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [snap.committedText, snap.activeText]);
  useEffect(() => () => session.cancel(), [session, scope]);
  useEffect(() => {
    if (!hasSpeech) session.cancel({ clearError: true, clearStatus: true });
  }, [session, hasSpeech]);

  useEffect(() => {
    if (snap.phase === "idle") return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        e.stopPropagation();
        session.cancel({ clearError: snap.phase === "guide" });
        return;
      }
      if (e.key !== "Enter" || (snap.phase !== "recording" && snap.phase !== "transcribing")) return;
      const box = micBtnRef.current?.closest(".composer-box");
      const target = e.target as HTMLElement | null;
      if (!box || !target || !box.contains(target) || target.closest("button")) return;
      if (e.isComposing || e.keyCode === 229 || e.shiftKey || e.ctrlKey || e.metaKey || e.altKey) return;
      e.preventDefault();
      e.stopPropagation();
      if (snap.phase === "recording") void session.finish();
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [session, snap.phase]);

  if (!hasSpeech) return null;
  const label = snap.status?.providerLabel || L("本地 · SenseVoice", "Local · SenseVoice");
  const boxEl = micBtnRef.current?.closest<HTMLElement>(".composer-box") ?? null;
  const inBox = (node: ReactNode) => (boxEl ? createPortal(node, boxEl) : node);
  const handlePrepare = (method: "POST" | "DELETE", btn?: HTMLButtonElement | null) => {
    if (method === "POST" && btn) btn.disabled = true;
    void session.prepare(method).finally(() => { if (method === "POST" && btn) btn.disabled = false; });
  };

  return (
    <>
      <button ref={micBtnRef} type="button" className={`composer-tool-btn${snap.phase !== "idle" ? " is-active" : ""}`} disabled={!micSupported}
        title={micSupported ? L("本地语音输入", "Local voice input") : L("本机/桌面端/HTTPS 可用；手机端请用系统键盘听写", "Requires localhost, desktop app, or HTTPS")}
        aria-label={L("语音输入", "Voice input")} onClick={() => void session.start(micSupported)}><Mic size={14} /></button>
      {snap.phase === "guide" && snap.status && (
        <VoiceGuidePopover status={snap.status} label={label} error={snap.error} L={L}
          onCancel={() => session.cancel({ clearError: true })} onPrepare={handlePrepare} />
      )}
      <VoiceStatusStrip snap={snap} label={label} barsRef={barsRef} previewBodyRef={previewBodyRef} L={L} inBox={inBox}
        onClearError={session.clearFeedback} onRetry={() => void session.start(micSupported)}
        onCancel={() => session.cancel()} onFinish={() => void session.finish()} />
    </>
  );
}

function VoiceGuidePopover({ status, label, error, L, onCancel, onPrepare }: {
  status: SpeechStatus; label: string; error: string; L: LocalizeFn;
  onCancel: () => void; onPrepare: (method: "POST" | "DELETE", btn?: HTMLButtonElement | null) => void;
}) {
  const pct = status.totalBytes ? Math.min(100, Math.round(((status.downloadedBytes ?? 0) / status.totalBytes) * 100)) : 0;
  const guideErr = error || (status.state === "error" ? status.message || "" : "");
  return (
    <div className="topic-effort-pop voice-pop" role="dialog" aria-label={L("本地离线语音准备", "Prepare local voice")}>
      <div className="voice-pop-title">{label}</div>
      <p className="voice-pop-desc">
        {status.state === "unsupported"
          ? status.message || L("当前平台暂不支持本地离线语音", "Local offline speech is unsupported on this platform")
          : status.totalBytes && status.totalBytes > 0
            ? L(`本机离线处理，不保存听写历史，处理后清理临时文件。首次使用需下载约 ${fmtMB(status.totalBytes)} 运行库与 SenseVoice 模型。`, `Processed offline on this device with no history saved; temp files are cleaned afterward. First use downloads ~${fmtMB(status.totalBytes)}.`)
            : L("本机离线处理，不保存听写历史，处理后清理临时文件。首次使用需下载运行库与 SenseVoice 模型。", "Processed offline on this device with no history saved; temp files are cleaned afterward. First use downloads the runtime and SenseVoice model.")}
      </p>
      {status.state === "preparing" && (
        <div className="voice-pop-prog">
          <div className="voice-pop-bar"><span style={{ width: `${pct}%` }} /></div>
          <span className="voice-meta">{fmtMB(status.downloadedBytes)} / {fmtMB(status.totalBytes)} ({pct}%)</span>
        </div>
      )}
      {guideErr && <p className="voice-pop-err" role="alert">{guideErr}</p>}
      <div className="voice-pop-actions">
        <button type="button" className="composer-tool-btn" onClick={onCancel}>{L("取消", "Cancel")}</button>
        {status.state === "preparing"
          ? <button key="stop" type="button" className="btn btn-sm" onClick={() => onPrepare("DELETE")}>{L("中止下载", "Stop")}</button>
          : status.state !== "unsupported"
            ? <button key="start" type="button" className="btn primary btn-sm" onClick={(e) => onPrepare("POST", e.currentTarget)}>{L("下载并准备", "Download & prepare")}</button>
            : null}
      </div>
    </div>
  );
}

function VoiceStatusStrip({ snap, label, barsRef, previewBodyRef, L, inBox, onClearError, onRetry, onCancel, onFinish }: {
  snap: DictationState; label: string;
  barsRef: React.MutableRefObject<(SVGRectElement | null)[]>;
  previewBodyRef: React.MutableRefObject<HTMLDivElement | null>;
  L: LocalizeFn; inBox: (node: ReactNode) => ReactNode;
  onClearError: () => void; onRetry: () => void; onCancel: () => void; onFinish: () => void;
}) {
  const { phase, showStarting, error, notice, committedText, activeText, elapsed, status } = snap;
  if ((error || notice) && phase === "idle") {
    return inBox(
      <div className={error ? "voice-err" : "voice-notice"} role={error ? "alert" : "status"}>
        <span className="voice-err-text">{error || notice}</span>
        <div className="voice-actions">
          <button type="button" className="btn btn-sm ghost" onClick={onClearError}>{L("关闭", "Close")}</button>
          {error && <button type="button" className="btn btn-sm" onClick={onRetry}>{L("重新尝试", "Try again")}</button>}
        </div>
      </div>
    );
  }
  if (phase === "starting" && showStarting) {
    const waitHint = getDesktopPlatform() === "windows"
      ? L("↖ 请在窗口左上角提示中点「允许」使用麦克风", "↖ Click \"Allow\" in the prompt at the top-left of the window")
      : L("正在等待麦克风授权…", "Waiting for microphone permission…");
    return inBox(
      <div className="voice-bar is-starting" role="status" aria-live="polite">
        <span className="voice-wait-text">{waitHint}</span>
        <div className="voice-actions">
          <button type="button" className="btn btn-sm" onClick={onCancel}>{L("取消等待", "Cancel")}</button>
        </div>
      </div>
    );
  }
  if (phase !== "recording" && phase !== "transcribing") return null;
  const maxSec = status?.maxDurationSeconds || 120;
  const hasText = Boolean(committedText || activeText);
  return inBox(
    <div className="voice-stack">
      <div className="voice-preview" role="region" aria-label={L("听写预览", "Dictation preview")}>
        <div className="voice-preview-head">{phase === "transcribing" ? L("听写内容（已关麦，待填入）", "Dictation captured (inserting soon)") : L("听写内容（待确认，不改草稿）", "Dictation preview (draft unchanged)")}</div>
        <div ref={previewBodyRef} className="voice-preview-body" aria-live="polite">
          {hasText ? <>{committedText && <span>{committedText}</span>}{activeText && <span className="voice-preview-active">{needsSpaceBetween(committedText, activeText) ? ` ${activeText}` : activeText}</span>}</>
            : <span className="voice-preview-empty">{phase === "transcribing" ? L("正在整理最后一段文字…", "Finishing last segment…") : L("正在聆听，可直接开口或随时点完成…", "Listening — speak now or click Finish anytime…")}</span>}
        </div>
      </div>
      <div className="voice-bar" role="status" aria-live="polite">
        <svg className="voice-wave" viewBox={`0 0 ${BAR_COUNT * 5} 20`} aria-hidden="true">
          {Array.from({ length: BAR_COUNT }, (_, i) => <rect key={i} ref={(el) => { barsRef.current[i] = el; }} x={i * 5 + 1} y={8} width={3} height={4} rx={1.5} fill="currentColor" />)}
        </svg>
        <span className="voice-meta">{phase === "transcribing" ? L("正在整理文字…", "Finishing text…") : `${fmtSec(elapsed)} / ${fmtSec(maxSec)}`}</span>
        <span className="voice-src">{label}</span>
        <div className="voice-actions">
          <button type="button" className="btn btn-sm ghost" title="Esc" onClick={onCancel}>{L("取消听写", "Cancel dictation")}</button>
          {phase === "recording" && (
            <button type="button" className="btn primary btn-sm voice-done-btn" onClick={onFinish}>
              <Check size={14} aria-hidden="true" /><span>{L("完成听写", "Finish dictation")}</span>
            </button>
          )}
        </div>
      </div>
    </div>
  );
}
