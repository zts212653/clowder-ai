import { Check, Mic } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";
import { getActivePlugins, subscribeActivePlugins } from "../../lib/activePlugins";
import { req } from "../../lib/api/client";
import { getDesktopPlatform } from "../../lib/desktopBridge";
import { useI18n } from "../../lib/i18n";
import { relayClient } from "../../lib/relayClient";
import type { VoiceCaptureHandle } from "../../lib/voiceAudio";

interface SpeechStatus {
  state: string; providerLabel?: string; downloadedBytes?: number; totalBytes?: number; message?: string; maxDurationSeconds?: number;
}
type Phase = "idle" | "starting" | "guide" | "recording" | "transcribing";
const BAR_COUNT = 12;
const fmtSec = (s: number) => `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
const fmtMB = (b = 0) => `${Math.round(b / 1048576)} MB`;
const localSpeechActive = () => !relayClient.isRemoteMode() && getActivePlugins().some((p) => p.hasSpeech);
const isPermDenied = (e: unknown) => {
  const err = e as { name?: string; message?: string };
  return err?.name === "NotAllowedError" || err?.name === "PermissionDeniedError" || /permission denied|notallowed/i.test(err?.message ?? "");
};

export function VoiceDictationControl({ draftKey, topicId, onInsertText }: {
  draftKey: string; topicId?: string; onInsertText: (text: string) => void;
}) {
  const { L } = useI18n();
  const [hasSpeech, setHasSpeech] = useState(localSpeechActive);
  const [phase, setPhase] = useState<Phase>("idle");
  const [status, setStatus] = useState<SpeechStatus | null>(null);
  const [elapsed, setElapsed] = useState(0);
  const [error, setError] = useState("");
  const [showStarting, setShowStarting] = useState(false);
  const scope = `${draftKey}\0${topicId ?? ""}`;
  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  const micBtnRef = useRef<HTMLButtonElement | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const captureRef = useRef<VoiceCaptureHandle | null>(null);
  const barsRef = useRef<(SVGRectElement | null)[]>([]);
  const tickRef = useRef<number | null>(null);
  const maxSec = status?.maxDurationSeconds || 120;
  const micSupported = typeof navigator !== "undefined" && Boolean(navigator.mediaDevices?.getUserMedia);

  useEffect(() => subscribeActivePlugins(() => setHasSpeech(localSpeechActive())), []);
  const stopTick = useCallback(() => { if (tickRef.current != null) { window.clearInterval(tickRef.current); tickRef.current = null; } }, []);
  const cleanup = useCallback(() => {
    stopTick();
    const ac = abortRef.current; abortRef.current = null; ac?.abort();
    captureRef.current?.cancel(); captureRef.current = null;
    setPhase("idle"); setElapsed(0);
  }, [stopTick]);

  useEffect(() => cleanup, [cleanup, scope]);
  useEffect(() => { if (!hasSpeech) { cleanup(); setError(""); setStatus(null); } }, [cleanup, hasSpeech]);
  useEffect(() => {
    if (phase !== "starting") { setShowStarting(false); return; }
    const id = window.setTimeout(() => setShowStarting(true), 300);
    return () => window.clearTimeout(id);
  }, [phase]);
  const owns = (ac: AbortController) => abortRef.current === ac && !ac.signal.aborted;
  const updateBars = useCallback((lvl: number) => {
    const t = Date.now() / 130;
    for (let i = 0; i < BAR_COUNT; i++) {
      const el = barsRef.current[i]; if (!el) continue;
      const h = Math.max(3, Math.round(3 + lvl * (0.55 + 0.45 * Math.sin(t + i * 0.9)) * 15));
      el.setAttribute("height", String(h)); el.setAttribute("y", String(10 - h / 2));
    }
  }, []);

  const pollPrepare = useCallback(async (ac: AbortController) => {
    let errs = 0;
    while (owns(ac)) {
      await new Promise<void>((res) => {
        const id = window.setTimeout(() => { ac.signal.removeEventListener("abort", onA); res(); }, 1000);
        const onA = () => { window.clearTimeout(id); res(); };
        ac.signal.addEventListener("abort", onA, { once: true });
      });
      if (!owns(ac)) return;
      try {
        const st = await req<SpeechStatus>("/api/v1/speech/status", { signal: ac.signal }, "");
        if (!owns(ac)) return;
        errs = 0; setStatus(st);
        if (st.state !== "preparing") { if (st.state === "ready") { abortRef.current = null; setPhase("idle"); } return; }
      } catch (e) {
        if (!owns(ac)) return;
        if (++errs >= 3) { setError((e as Error).message || L("无法读取语音插件状态", "Speech plugin status unavailable")); return; }
      }
    }
  }, [L]);

  const stopAndTranscribe = useCallback(async () => {
    const ac = abortRef.current, handle = captureRef.current;
    if (!ac || !handle) return;
    captureRef.current = null; stopTick();
    const startScope = scopeRef.current;
    setPhase("transcribing"); setError("");
    try {
      const wav = await handle.stop();
      if (!owns(ac) || scopeRef.current !== startScope) return;
      const data = await req<{ text?: string }>("/api/v1/speech/transcribe", {
        method: "POST", headers: { "Content-Type": "audio/wav" }, body: wav, signal: ac.signal, timeoutMs: 120000,
      }, "");
      if (owns(ac) && scopeRef.current === startScope && data.text?.trim()) onInsertText(data.text.trim());
    } catch (e) {
      if (owns(ac) && (e as Error).name !== "AbortError" && scopeRef.current === startScope) {
        setError((e as Error).message || L("语音转写失败", "Transcription failed"));
      }
    } finally {
      if (abortRef.current === ac) { abortRef.current = null; if (scopeRef.current === startScope) { setPhase("idle"); setElapsed(0); } }
    }
  }, [L, onInsertText, stopTick]);

  const onMicClick = async () => {
    if (phase === "guide") { setError(""); cleanup(); return; }
    if (!micSupported || abortRef.current) return;
    const startScope = scopeRef.current, ac = new AbortController();
    abortRef.current = ac; setError(""); setPhase("starting");
    try {
      const st = await req<SpeechStatus>("/api/v1/speech/status", { signal: ac.signal }, "");
      if (!owns(ac) || scopeRef.current !== startScope) return;
      setStatus(st);
      if (st.state !== "ready") { setPhase("guide"); if (st.state === "preparing") void pollPrepare(ac); return; }
      const { startVoiceCapture } = await import("../../lib/voiceAudio");
      if (!owns(ac) || scopeRef.current !== startScope) return;
      const handle = await startVoiceCapture({
        signal: ac.signal, onLevel: updateBars, maxDurationMs: (st.maxDurationSeconds || 120) * 1000,
        onAutoStop: () => void stopAndTranscribe(),
      });
      if (!owns(ac) || scopeRef.current !== startScope) { handle.cancel(); return; }
      captureRef.current = handle; setElapsed(0); setPhase("recording");
      const t0 = Date.now();
      tickRef.current = window.setInterval(() => setElapsed(Math.floor((Date.now() - t0) / 1000)), 1000);
    } catch (e) {
      if (owns(ac) && (e as Error).name !== "AbortError") {
        setError(isPermDenied(e)
          ? L("麦克风权限被拒，未录音；请先在系统或应用设置中允许后再试", "Microphone permission denied; nothing was recorded. Allow access in system or app settings, then try again.")
          : (e as Error).message || L("无法访问麦克风", "Microphone unavailable"));
      }
      if (abortRef.current === ac) { abortRef.current = null; setPhase("idle"); }
    }
  };

  useEffect(() => {
    if (phase === "idle") return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); cleanup(); return; }
      if (e.key !== "Enter" || (phase !== "recording" && phase !== "transcribing")) return;
      const box = micBtnRef.current?.closest(".composer-box");
      const target = e.target as HTMLElement | null;
      if (!box || !target || !box.contains(target) || target.closest("button")) return;
      if (e.isComposing || e.keyCode === 229 || e.shiftKey || e.ctrlKey || e.metaKey || e.altKey) return;
      e.preventDefault(); e.stopPropagation();
      if (phase === "recording") void stopAndTranscribe();
    };
    document.addEventListener("keydown", onKey, true);
    return () => document.removeEventListener("keydown", onKey, true);
  }, [cleanup, phase, stopAndTranscribe]);

  const callPrepare = (method: "POST" | "DELETE", btn?: HTMLButtonElement | null) => {
    const ac = abortRef.current; if (!ac) return;
    if (method === "POST") { if (btn) btn.disabled = true; setError(""); }
    void req<SpeechStatus>("/api/v1/speech/prepare", { method, signal: ac.signal }, "")
      .then((st) => { if (!owns(ac)) return; setStatus(st); if (method === "POST" && st.state === "preparing") void pollPrepare(ac); })
      .catch((e) => { if (owns(ac)) setError((e as Error).message); })
      .finally(() => { if (method === "POST" && btn) btn.disabled = false; });
  };

  if (!hasSpeech) return null;
  const label = status?.providerLabel || L("本地 · SenseVoice", "Local · SenseVoice");
  const boxEl = micBtnRef.current?.closest<HTMLElement>(".composer-box") ?? null;
  const inBox = (node: ReactNode) => (boxEl ? createPortal(node, boxEl) : node);

  return (
    <>
      <button ref={micBtnRef} type="button" className={`composer-tool-btn${phase === "guide" ? " is-active" : ""}`} disabled={!micSupported}
        title={micSupported ? L("本地语音输入", "Local voice input") : L("本机/桌面端/HTTPS 可用；手机端请用系统键盘听写", "Requires localhost, desktop app, or HTTPS")}
        aria-label={L("语音输入", "Voice input")} onClick={() => void onMicClick()}><Mic size={14} /></button>
      {phase === "guide" && status && (
        <VoiceGuidePopover status={status} label={label} error={error} L={L}
          onCancel={() => { setError(""); cleanup(); }} onPrepare={callPrepare} />
      )}
      <VoiceStatusStrip phase={phase} showStarting={showStarting} error={error} elapsed={elapsed}
        maxSec={maxSec} label={label} barsRef={barsRef} L={L} inBox={inBox}
        onClearError={() => setError("")} onRetry={() => void onMicClick()}
        onCancel={cleanup} onFinish={() => void stopAndTranscribe()} />
    </>
  );
}

type LocalizeFn = ReturnType<typeof useI18n>["L"];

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

function VoiceStatusStrip({ phase, showStarting, error, elapsed, maxSec, label, barsRef, L, inBox, onClearError, onRetry, onCancel, onFinish }: {
  phase: Phase; showStarting: boolean; error: string; elapsed: number; maxSec: number; label: string;
  barsRef: React.MutableRefObject<(SVGRectElement | null)[]>; L: LocalizeFn; inBox: (node: ReactNode) => ReactNode;
  onClearError: () => void; onRetry: () => void; onCancel: () => void; onFinish: () => void;
}) {
  if (error && phase === "idle") {
    return inBox(
      <div className="voice-err" role="alert">
        <span className="voice-err-text">{error}</span>
        <div className="voice-actions">
          <button type="button" className="btn btn-sm ghost" onClick={onClearError}>{L("关闭", "Close")}</button>
          <button type="button" className="btn btn-sm" onClick={onRetry}>{L("重新尝试", "Try again")}</button>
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
  return inBox(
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
  );
}
