export const TARGET_SAMPLE_RATE = 16000;

export function encodeWavPcm16(samples: Float32Array, sampleRate = TARGET_SAMPLE_RATE): Blob {
  const buf = new ArrayBuffer(44 + samples.length * 2);
  const v = new DataView(buf);
  const str = (off: number, s: string) => {
    for (let i = 0; i < s.length; i++) v.setUint8(off + i, s.charCodeAt(i));
  };
  str(0, "RIFF");
  v.setUint32(4, 36 + samples.length * 2, true);
  str(8, "WAVE");
  str(12, "fmt ");
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, 1, true);
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * 2, true);
  v.setUint16(32, 2, true);
  v.setUint16(34, 16, true);
  str(36, "data");
  v.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    v.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return new Blob([buf], { type: "audio/wav" });
}

export interface VoiceCaptureHandle {
  stop: () => Promise<Blob>;
  cancel: () => void;
}

const abortErr = () => new DOMException("Aborted", "AbortError");

export async function startVoiceCapture(opts: {
  signal: AbortSignal;
  onLevel: (level: number) => void;
  maxDurationMs: number;
  onAutoStop: () => void;
}): Promise<VoiceCaptureHandle> {
  if (opts.signal.aborted) throw abortErr();
  const stream = await navigator.mediaDevices.getUserMedia({
    audio: { echoCancellation: true, noiseSuppression: true },
  });
  // Stop tracks immediately if cancelled while waiting for permission prompt.
  if (opts.signal.aborted) {
    for (const t of stream.getTracks()) t.stop();
    throw abortErr();
  }

  let ctx: AudioContext | null = null;
  let recorder: MediaRecorder;
  let analyser: AnalyserNode;
  let bins: Uint8Array<ArrayBuffer>;
  const chunks: Blob[] = [];
  let raf = 0;
  let lastTick = 0;
  let tracksStopped = false;
  let ctxClosed = false;
  let maxTimer = 0;

  const stopTracks = () => {
    if (tracksStopped) return;
    tracksStopped = true;
    if (maxTimer) { window.clearTimeout(maxTimer); maxTimer = 0; }
    if (raf) { cancelAnimationFrame(raf); raf = 0; }
    for (const t of stream.getTracks()) t.stop();
  };
  const closeCtx = () => {
    if (ctxClosed || !ctx) return;
    ctxClosed = true;
    void ctx.close().catch(() => {});
  };
  const onAbort = () => {
    stopTracks();
    if (recorder && recorder.state !== "inactive") recorder.stop();
    closeCtx();
  };
  const cleanupAll = () => {
    opts.signal.removeEventListener("abort", onAbort);
    stopTracks();
    closeCtx();
  };

  try {
    ctx = new AudioContext();
    const src = ctx.createMediaStreamSource(stream);
    analyser = ctx.createAnalyser();
    analyser.fftSize = 256;
    src.connect(analyser);
    bins = new Uint8Array(analyser.frequencyBinCount);
    recorder = new MediaRecorder(stream);
    recorder.ondataavailable = (e) => {
      if (e.data.size > 0) chunks.push(e.data);
    };
    opts.signal.addEventListener("abort", onAbort, { once: true });
    recorder.start(250);
  } catch (err) {
    cleanupAll();
    throw err;
  }

  if (opts.signal.aborted) {
    onAbort();
    cleanupAll();
    throw abortErr();
  }

  maxTimer = window.setTimeout(opts.onAutoStop, opts.maxDurationMs);
  const tick = (now: number) => {
    if (tracksStopped) return;
    if (now - lastTick >= 65) {
      lastTick = now;
      analyser.getByteTimeDomainData(bins);
      let sum = 0;
      for (let i = 0; i < bins.length; i++) {
        const d = (bins[i] - 128) / 128;
        sum += d * d;
      }
      opts.onLevel(Math.min(1, Math.sqrt(sum / bins.length) * 3.5));
    }
    raf = requestAnimationFrame(tick);
  };
  raf = requestAnimationFrame(tick);

  return {
    cancel() {
      onAbort();
      cleanupAll();
    },
    async stop() {
      try {
        await new Promise<void>((res) => {
          if (recorder.state === "inactive") return res();
          recorder.addEventListener("stop", () => res(), { once: true });
          recorder.stop();
        });
        // Release microphone hardware and animation loop BEFORE decoding/resampling.
        stopTracks();
        if (opts.signal.aborted) throw abortErr();
        const raw = new Blob(chunks, { type: recorder.mimeType || "audio/webm" });
        const decoded = await ctx!.decodeAudioData(await raw.arrayBuffer());
        if (opts.signal.aborted) throw abortErr();
        const targetLen = Math.max(1, Math.round(decoded.duration * TARGET_SAMPLE_RATE));
        const off = new OfflineAudioContext(1, targetLen, TARGET_SAMPLE_RATE);
        const bufSrc = off.createBufferSource();
        bufSrc.buffer = decoded;
        bufSrc.connect(off.destination);
        bufSrc.start(0);
        const rendered = await off.startRendering();
        if (opts.signal.aborted) throw abortErr();
        return encodeWavPcm16(rendered.getChannelData(0), TARGET_SAMPLE_RATE);
      } finally {
        cleanupAll();
      }
    },
  };
}
