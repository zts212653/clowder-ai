import { Mic, Square, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { getActivePlugins, subscribeActivePlugins } from "../../lib/activePlugins";
import { req } from "../../lib/api/client";
import { useI18n } from "../../lib/i18n";
import { relayClient } from "../../lib/relayClient";
import type { VoiceCaptureHandle } from "../../lib/voiceAudio";

interface SpeechStatus {
  state: string;
  providerLabel?: string;
  downloadedBytes?: number;
  totalBytes?: number;
  message?: string;
  maxDurationSeconds?: number;
}

type Phase = "idle" | "guide" | "recording" | "transcribing";
const BAR_COUNT = 12;
const fmtSec = (s: number) => `${String(Math.floor(s / 60)).padStart(2, "0")}:${String(s % 60).padStart(2, "0")}`;
const fmtMB = (b = 0) => `${Math.round(b / 1048576)} MB`;

export function VoiceDictationControl({ draftKey, topicId, onInsertText }: {
  draftKey: string;
  topicId?: string;
  onInsertText: (text: string) => void;
}) {
  const { L } = useI18n();
  const [hasSpeech, setHasSpeech] = useState(() => !relayClient.isRemoteMode() && getActivePlugins().some((p) => p.hasSpeech));
  const [phase, setPhase] = useState<Phase>("idle");
  const [status, setStatus] = useState<SpeechStatus | null>(null);
  const [elapsed, setElapsed] = useState(0);
  const [error, setError] = useState("");
  const scope = `${draftKey}\0${topicId ?? ""}`;
  const scopeRef = useRef(scope);
  scopeRef.current = scope;
  const captureRef = useRef<VoiceCaptureHandle | null>(null);
  const abortRef = useRef<AbortController | null>(null);
  const barsRef = useRef<(SVGRectElement | null)[]>([]);
  const pollRef = useRef<number | null>(null);
  const tickRef = useRef<number | null>(null);
  const pollErrsRef = useRef(0);
  const maxSec = status?.maxDurationSeconds || 120;
  const micSupported = typeof navigator !== "undefined" && Boolean(navigator.mediaDevices?.getUserMedia);

  useEffect(() => subscribeActivePlugins(() => {
    setHasSpeech(!relayClient.isRemoteMode() && getActivePlugins().some((p) => p.hasSpeech));
  }), []);

  const stopTimers = useCallback(() => {
    if (pollRef.current != null) { window.clearInterval(pollRef.current); pollRef.current = null; }
    if (tickRef.current != null) { window.clearInterval(tickRef.current); tickRef.current = null; }
    pollErrsRef.current = 0;
  }, []);

  const cleanup = useCallback(() => {
    stopTimers();
    captureRef.current?.cancel();
    captureRef.current = null;
    abortRef.current?.abort();
    abortRef.current = null;
    setPhase("idle");
    setElapsed(0);
  }, [stopTimers]);

  useEffect(() => cleanup, [cleanup, scope]);
  useEffect(() => {
    if (!hasSpeech) { cleanup(); setError(""); setStatus(null); }
  }, [cleanup, hasSpeech]);

  const updateBars = useCallback((lvl: number) => {
    const t = Date.now() / 130;
    for (let i = 0; i < BAR_COUNT; i++) {
      const el = barsRef.current[i];
      if (!el) continue;
      const h = Math.max(3, Math.round(3 + lvl * (0.55 + 0.45 * Math.sin(t + i * 0.9)) * 15));
      el.setAttribute("height", String(h));
      el.setAttribute("y", String(10 - h / 2));
    }
  }, []);

  const stopAndTranscribe = useCallback(async () => {
    const handle = captureRef.current;
    if (!handle) return;
    captureRef.current = null;
    stopTimers();
    const startScope = scopeRef.current;
    const ac = new AbortController();
    abortRef.current = ac;
    setPhase("transcribing");
    setError("");
    try {
      const wav = await handle.stop();
      if (ac.signal.aborted || scopeRef.current !== startScope) return;
      const data = await req<{ text?: string }>("/api/v1/speech/transcribe", {
        method: "POST",
        headers: { "Content-Type": "audio/wav" },
        body: wav,
        signal: ac.signal,
        timeoutMs: 120000,
      }, "");
      if (!ac.signal.aborted && scopeRef.current === startScope && data.text?.trim()) {
        onInsertText(data.text.trim());
      }
    } catch (e) {
      if (!ac.signal.aborted && (e as Error).name !== "AbortError" && scopeRef.current === startScope) {
        setError((e as Error).message || L("语音转写失败", "Transcription failed"));
      }
    } finally {
      if (abortRef.current === ac) abortRef.current = null;
      if (scopeRef.current === startScope) { setPhase("idle"); setElapsed(0); }
    }
  }, [L, onInsertText, stopTimers]);

  const startRecording = useCallback(async () => {
    const startScope = scopeRef.current;
    setError("");
    try {
      const { startVoiceCapture } = await import("../../lib/voiceAudio");
      if (scopeRef.current !== startScope) return;
      const handle = await startVoiceCapture({
        onLevel: updateBars,
        maxDurationMs: maxSec * 1000,
        onAutoStop: () => void stopAndTranscribe(),
      });
      if (scopeRef.current !== startScope) { handle.cancel(); return; }
      captureRef.current = handle;
      setElapsed(0);
      setPhase("recording");
      const t0 = Date.now();
      tickRef.current = window.setInterval(() => setElapsed(Math.floor((Date.now() - t0) / 1000)), 1000);
    } catch (e) {
      setError((e as Error).message || L("无法访问麦克风", "Microphone unavailable"));
      setPhase("idle");
    }
  }, [L, maxSec, stopAndTranscribe, updateBars]);

  useEffect(() => {
    if (phase === "idle") return;
    const onKey = (e: KeyboardEvent) => { if (e.key === "Escape") { e.preventDefault(); cleanup(); } };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [cleanup, phase]);

  const pollPrepare = useCallback(() => {
    if (pollRef.current != null) return;
    pollErrsRef.current = 0;
    pollRef.current = window.setInterval(async () => {
      try {
        const st = await req<SpeechStatus>("/api/v1/speech/status", undefined, "");
        pollErrsRef.current = 0;
        setStatus(st);
        if (st.state !== "preparing") {
          stopTimers();
          if (st.state === "ready") setPhase("idle");
        }
      } catch (e) {
        if (++pollErrsRef.current >= 3) {
          stopTimers();
          setError((e as Error).message || L("无法读取语音插件状态", "Speech plugin status unavailable"));
        }
      }
    }, 1000);
  }, [L, stopTimers]);

  const onMicClick = async () => {
    if (!micSupported) return;
    setError("");
    try {
      const st = await req<SpeechStatus>("/api/v1/speech/status", undefined, "");
      setStatus(st);
      if (st.state === "ready") { await startRecording(); return; }
      setPhase("guide");
      if (st.state === "preparing") pollPrepare();
    } catch (e) {
      setError((e as Error).message || L("无法读取语音插件状态", "Speech plugin status unavailable"));
    }
  };

  if (!hasSpeech) return null;
  const pct = status?.totalBytes ? Math.min(100, Math.round(((status.downloadedBytes ?? 0) / status.totalBytes) * 100)) : 0;
  const label = status?.providerLabel || L("本地 · SenseVoice", "Local · SenseVoice");
  const guideErr = error || (status?.state === "error" ? status.message || "" : "");

  return (
    <>
      <button
        type="button"
        className={`composer-tool-btn${phase === "guide" ? " is-active" : ""}`}
        disabled={!micSupported}
        title={micSupported ? L("本地语音输入", "Local voice input") : L("本机/桌面端/HTTPS 可用；手机端请用系统键盘听写", "Requires localhost, desktop app, or HTTPS")}
        aria-label={L("语音输入", "Voice input")}
        onClick={() => void onMicClick()}
      >
        <Mic size={14} />
      </button>
      {error && phase === "idle" && (
        <div className="voice-err" role="alert">
          <span>{error}</span>
          <button type="button" className="composer-tool-btn" aria-label={L("关闭", "Close")} onClick={() => setError("")}><X size={12} /></button>
        </div>
      )}
      {phase === "guide" && status && (
        <div className="topic-effort-pop voice-pop" role="dialog" aria-label={L("本地离线语音准备", "Prepare local voice")}>
          <div className="voice-pop-title">{label}</div>
          <p className="voice-pop-desc">
            {status.state === "unsupported"
              ? status.message || L("当前平台暂不支持本地离线语音", "Local offline speech is unsupported on this platform")
              : L("本机离线处理，不保存听写历史，处理后清理临时文件。首次使用需下载约 260 MB 运行库与 SenseVoice 模型。", "Processed offline on this device with no history saved; temp files are cleaned afterward. First use downloads ~260 MB.")}
          </p>
          {status.state === "preparing" && (
            <div className="voice-pop-prog">
              <div className="voice-pop-bar"><span style={{ width: `${pct}%` }} /></div>
              <span className="voice-meta">{fmtMB(status.downloadedBytes)} / {fmtMB(status.totalBytes)} ({pct}%)</span>
            </div>
          )}
          {guideErr && <p className="voice-pop-err" role="alert">{guideErr}</p>}
          <div className="voice-pop-actions">
            <button type="button" className="composer-tool-btn" onClick={() => { stopTimers(); setError(""); setPhase("idle"); }}>{L("取消", "Cancel")}</button>
            {status.state === "preparing" ? (
              <button type="button" className="btn btn-sm" onClick={() => { stopTimers(); void req<SpeechStatus>("/api/v1/speech/prepare", { method: "DELETE" }, "").then(setStatus).catch((e) => setError((e as Error).message)); }}>{L("中止下载", "Stop")}</button>
            ) : status.state !== "unsupported" ? (
              <button type="button" className="btn primary btn-sm" onClick={() => { setError(""); void req<SpeechStatus>("/api/v1/speech/prepare", { method: "POST" }, "").then((st) => { setStatus(st); pollPrepare(); }).catch((e) => setError((e as Error).message)); }}>{L("下载并准备", "Download & prepare")}</button>
            ) : null}
          </div>
        </div>
      )}
      {(phase === "recording" || phase === "transcribing") && (
        <div className="voice-bar" role="status" aria-live="polite">
          <button type="button" className="composer-tool-btn" aria-label={L("取消录音", "Cancel recording")} title="Esc" onClick={cleanup}><X size={14} /></button>
          <svg className="voice-wave" viewBox={`0 0 ${BAR_COUNT * 5} 20`} aria-hidden="true">
            {Array.from({ length: BAR_COUNT }, (_, i) => (
              <rect key={i} ref={(el) => { barsRef.current[i] = el; }} x={i * 5 + 1} y={8} width={3} height={4} rx={1.5} fill="currentColor" />
            ))}
          </svg>
          <span className="voice-meta">{phase === "transcribing" ? L("正在离线转写…", "Transcribing…") : `${fmtSec(elapsed)} / ${fmtSec(maxSec)}`}</span>
          <span className="voice-src">{label}</span>
          {phase === "recording" && (
            <button type="button" className="composer-stop-icon-btn" aria-label={L("停止并转写", "Stop and transcribe")} onClick={() => void stopAndTranscribe()}>
              <Square size={10} fill="currentColor" strokeWidth={0} />
            </button>
          )}
        </div>
      )}
    </>
  );
}
