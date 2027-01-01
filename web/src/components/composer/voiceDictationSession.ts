import type { VoiceCaptureHandle } from "../../lib/voiceAudio.ts";

export interface SpeechStatus {
  state: string; providerLabel?: string; downloadedBytes?: number; totalBytes?: number; message?: string; maxDurationSeconds?: number;
}
export type DictationPhase = "idle" | "starting" | "guide" | "recording" | "transcribing";
export type LocalizeFn = (zh: string, en: string) => string;

export const IDLE_DICTATION = {
  phase: "idle" as DictationPhase, status: null as SpeechStatus | null, elapsed: 0,
  error: "", notice: "", committedText: "", activeText: "", showStarting: false,
};
export type DictationState = typeof IDLE_DICTATION;
const RESET_RUN: Partial<DictationState> = { phase: "idle", elapsed: 0, committedText: "", activeText: "", showStarting: false };

export interface DictationDeps {
  status: (signal: AbortSignal) => Promise<SpeechStatus>;
  prepare: (method: "POST" | "DELETE", signal: AbortSignal) => Promise<SpeechStatus>;
  transcribe: (wav: Blob, signal: AbortSignal, timeoutMs?: number) => Promise<string>;
  loadAudio: () => Promise<Pick<typeof import("../../lib/voiceAudio.ts"), "startVoiceCapture" | "silentWav">>;
  pollMs?: number; startingDelayMs?: number; previewDelayMs?: number; previewIntervalMs?: number;
}

export interface DictationRuntime {
  L: LocalizeFn;
  onInsertText: (text: string) => void;
  onLevel: (level: number) => void;
  onRecordingStarted: () => void;
  onState: (state: DictationState) => void;
}

interface DictationRun {
  ac: AbortController; capture: VoiceCaptureHandle | null; previewAc: AbortController | null;
  pendingSealed: Blob | null; committed: string;
}
interface SessionCtx { state: DictationState; run: DictationRun | null; rt: () => DictationRuntime; deps: DictationDeps; }

export const needsSpaceBetween = (a: string, b: string) => Boolean(a && b && /[a-z0-9]$/i.test(a) && /^[a-z0-9]/i.test(b));
export const joinSeg = (a: string, b: string) => (!a ? b : !b ? a : needsSpaceBetween(a, b) ? `${a} ${b}` : `${a}${b}`);
const isPermDenied = (e: unknown) => {
  const err = e as { name?: string; message?: string };
  return err?.name === "NotAllowedError" || err?.name === "PermissionDeniedError" || /permission denied|notallowed/i.test(err?.message ?? "");
};
const isAlive = (ctx: SessionCtx, run: DictationRun) => ctx.run === run && !run.ac.signal.aborted;
const emit = (ctx: SessionCtx, patch: Partial<DictationState>) => {
  ctx.state = { ...ctx.state, ...patch };
  ctx.rt().onState(ctx.state);
};

const abortableDelay = (ms: number, signal: AbortSignal) =>
  signal.aborted
    ? Promise.resolve()
    : new Promise<void>((resolve) => {
        const onAbort = () => { globalThis.clearTimeout(id); resolve(); };
        const id = globalThis.setTimeout(() => { signal.removeEventListener("abort", onAbort); resolve(); }, ms);
        signal.addEventListener("abort", onAbort, { once: true });
      });

async function pollPrepare(ctx: SessionCtx, run: DictationRun) {
  let errs = 0;
  while (isAlive(ctx, run)) {
    await abortableDelay(ctx.deps.pollMs ?? 1000, run.ac.signal);
    if (!isAlive(ctx, run)) return;
    try {
      const st = await ctx.deps.status(run.ac.signal);
      if (!isAlive(ctx, run)) return;
      errs = 0;
      emit(ctx, { status: st });
      if (st.state !== "preparing") {
        if (st.state === "ready" && ctx.run === run) {
          ctx.run = null;
          emit(ctx, { phase: "idle", showStarting: false });
        }
        return;
      }
    } catch (e) {
      if (!isAlive(ctx, run)) return;
      if (++errs >= 3) {
        emit(ctx, { error: (e as Error).message || ctx.rt().L("无法读取语音插件状态", "Speech plugin status unavailable") });
        return;
      }
    }
  }
}

async function runPreviewStep(ctx: SessionCtx, run: DictationRun, handle: VoiceCaptureHandle, signal: AbortSignal) {
  const sealed = run.pendingSealed ?? handle.takeSealedSegment();
  const wav = sealed ?? handle.snapshotSegment();
  if (!wav) return;
  if (sealed) run.pendingSealed = sealed;
  const text = await ctx.deps.transcribe(wav, signal, 30000);
  if (signal.aborted || !isAlive(ctx, run)) return;
  if (sealed) {
    run.pendingSealed = null;
    if (text) run.committed = joinSeg(run.committed, text);
    emit(ctx, { committedText: run.committed, activeText: "" });
  } else {
    emit(ctx, { activeText: text });
  }
}

async function runPreviewLoop(ctx: SessionCtx, run: DictationRun, handle: VoiceCaptureHandle, signal: AbortSignal) {
  let delay = ctx.deps.previewDelayMs ?? 1800;
  while (!signal.aborted && isAlive(ctx, run)) {
    await abortableDelay(delay, signal);
    if (signal.aborted || !isAlive(ctx, run)) return;
    delay = ctx.deps.previewIntervalMs ?? 1000;
    try {
      await runPreviewStep(ctx, run, handle, signal);
    } catch {
      /* silent preview failure: preserve last frame */
    }
  }
}

async function beginCapture(ctx: SessionCtx, run: DictationRun, st: SpeechStatus) {
  const { startVoiceCapture, silentWav } = await ctx.deps.loadAudio();
  if (!isAlive(ctx, run)) return;
  void ctx.deps.transcribe(silentWav(0.1), run.ac.signal, 15000).catch(() => {});
  const handle = await startVoiceCapture({
    signal: run.ac.signal,
    onLevel: (lvl) => ctx.rt().onLevel(lvl),
    maxDurationMs: (st.maxDurationSeconds || 120) * 1000,
    onAutoStop: () => void finishSession(ctx),
  });
  if (!isAlive(ctx, run)) {
    handle.cancel();
    return;
  }
  const previewAc = new AbortController();
  run.ac.signal.addEventListener("abort", () => previewAc.abort(), { once: true });
  run.capture = handle;
  run.previewAc = previewAc;
  emit(ctx, { elapsed: 0, phase: "recording", showStarting: false });
  ctx.rt().onRecordingStarted();
  const t0 = Date.now();
  const tick = globalThis.setInterval(() => {
    if (isAlive(ctx, run)) emit(ctx, { elapsed: Math.floor((Date.now() - t0) / 1000) });
  }, 1000);
  previewAc.signal.addEventListener("abort", () => globalThis.clearInterval(tick), { once: true });
  void runPreviewLoop(ctx, run, handle, previewAc.signal);
}

function cancelSession(ctx: SessionCtx, opts?: { clearError?: boolean; clearStatus?: boolean }) {
  const prev = ctx.run;
  ctx.run = null;
  prev?.ac.abort();
  prev?.capture?.cancel();
  emit(ctx, { ...RESET_RUN, ...(opts?.clearError ? { error: "" } : null), ...(opts?.clearStatus ? { status: null } : null) });
}

async function startSession(ctx: SessionCtx, micSupported: boolean) {
  if (ctx.state.phase === "guide") {
    cancelSession(ctx, { clearError: true });
    return;
  }
  if (!micSupported || ctx.run) return;
  const run: DictationRun = { ac: new AbortController(), capture: null, previewAc: null, pendingSealed: null, committed: "" };
  ctx.run = run;
  emit(ctx, { ...RESET_RUN, phase: "starting", error: "", notice: "" });
  const startTimer = globalThis.setTimeout(() => {
    if (isAlive(ctx, run) && ctx.state.phase === "starting") emit(ctx, { showStarting: true });
  }, ctx.deps.startingDelayMs ?? 300);
  run.ac.signal.addEventListener("abort", () => globalThis.clearTimeout(startTimer), { once: true });

  try {
    const st = await ctx.deps.status(run.ac.signal);
    if (!isAlive(ctx, run)) return;
    emit(ctx, { status: st });
    if (st.state !== "ready") {
      emit(ctx, { phase: "guide", showStarting: false });
      if (st.state === "preparing") void pollPrepare(ctx, run);
      return;
    }
    await beginCapture(ctx, run, st);
  } catch (e) {
    const { L } = ctx.rt();
    if (isAlive(ctx, run) && (e as Error).name !== "AbortError") {
      emit(ctx, {
        error: isPermDenied(e)
          ? L("麦克风权限被拒，未录音；请先在系统或应用设置中允许后再试", "Microphone permission denied; nothing was recorded. Allow access in system or app settings, then try again.")
          : (e as Error).message || L("无法访问麦克风", "Microphone unavailable"),
      });
    }
    if (ctx.run === run) cancelSession(ctx);
  } finally {
    globalThis.clearTimeout(startTimer);
  }
}

async function finishSession(ctx: SessionCtx) {
  const run = ctx.run;
  const handle = run?.capture;
  if (!run || !handle) return;
  run.capture = null;
  run.previewAc?.abort();
  run.previewAc = null;
  emit(ctx, { phase: "transcribing", error: "", notice: "" });
  try {
    const tailWav = await handle.stop();
    if (!isAlive(ctx, run)) return;
    const sealed = run.pendingSealed;
    run.pendingSealed = null;
    if (sealed) {
      const sText = await ctx.deps.transcribe(sealed, run.ac.signal);
      if (!isAlive(ctx, run)) return;
      if (sText) emit(ctx, { committedText: (run.committed = joinSeg(run.committed, sText)) });
    }
    const tailText = tailWav ? await ctx.deps.transcribe(tailWav, run.ac.signal) : "";
    if (!isAlive(ctx, run)) return;
    const finalText = joinSeg(run.committed, tailText);
    if (finalText) ctx.rt().onInsertText(finalText);
    else emit(ctx, { notice: ctx.rt().L("未听清语音，草稿未改动", "No speech detected; draft unchanged") });
  } catch (e) {
    if (isAlive(ctx, run) && (e as Error).name !== "AbortError") {
      const { L } = ctx.rt();
      emit(ctx, {
        error:
          (e as Error).name === "TimeoutError"
            ? L("语音转写超时，请重试", "Voice transcription timed out")
            : (e as Error).message || L("语音转写失败", "Transcription failed"),
      });
    }
  } finally {
    if (ctx.run === run) {
      ctx.run = null;
      emit(ctx, RESET_RUN);
    }
  }
}

async function prepareSession(ctx: SessionCtx, method: "POST" | "DELETE") {
  const run = ctx.run;
  if (!run) return;
  if (method === "POST") emit(ctx, { error: "" });
  try {
    const st = await ctx.deps.prepare(method, run.ac.signal);
    if (!isAlive(ctx, run)) return;
    emit(ctx, { status: st });
    if (method === "POST" && st.state === "preparing") void pollPrepare(ctx, run);
  } catch (e) {
    if (isAlive(ctx, run)) emit(ctx, { error: (e as Error).message });
  }
}

export function createVoiceSession(rt: () => DictationRuntime, deps: DictationDeps) {
  const ctx: SessionCtx = { state: IDLE_DICTATION, run: null, rt, deps };
  return {
    getState: () => ctx.state,
    start: (micSupported: boolean) => startSession(ctx, micSupported),
    finish: () => finishSession(ctx),
    prepare: (method: "POST" | "DELETE") => prepareSession(ctx, method),
    cancel: (opts?: { clearError?: boolean; clearStatus?: boolean }) => cancelSession(ctx, opts),
    clearFeedback: () => emit(ctx, { error: "", notice: "" }),
  };
}
