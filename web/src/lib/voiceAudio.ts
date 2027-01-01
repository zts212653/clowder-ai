export const TARGET_SAMPLE_RATE = 16000;
const MIN_PREVIEW_SECONDS = 0.3;
const CUT_MIN_SECONDS = 6.5;
const CUT_MAX_SECONDS = 8.0;
const CUT_WIN_SECONDS = 0.1;
const WORKLET_CODE = `class P extends AudioWorkletProcessor{process(i){const c=i[0]?.[0];if(c)this.port.postMessage(c.slice());return true}}registerProcessor("clowder-pcm",P);`;

export function encodeWavPcm16(samples: Float32Array, sampleRate = TARGET_SAMPLE_RATE): Blob {
  const buf = new ArrayBuffer(44 + samples.length * 2);
  const v = new DataView(buf);
  const str = (off: number, s: string) => { for (let i = 0; i < s.length; i++) v.setUint8(off + i, s.charCodeAt(i)); };
  str(0, "RIFF"); v.setUint32(4, 36 + samples.length * 2, true); str(8, "WAVE"); str(12, "fmt ");
  v.setUint32(16, 16, true); v.setUint16(20, 1, true); v.setUint16(22, 1, true);
  v.setUint32(24, sampleRate, true); v.setUint32(28, sampleRate * 2, true);
  v.setUint16(32, 2, true); v.setUint16(34, 16, true);
  str(36, "data"); v.setUint32(40, samples.length * 2, true);
  for (let i = 0; i < samples.length; i++) {
    const s = Math.max(-1, Math.min(1, samples[i]));
    v.setInt16(44 + i * 2, s < 0 ? s * 0x8000 : s * 0x7fff, true);
  }
  return new Blob([buf], { type: "audio/wav" });
}

export const silentWav = (seconds = 0.1): Blob =>
  encodeWavPcm16(new Float32Array(Math.max(1, Math.round(seconds * TARGET_SAMPLE_RATE))), TARGET_SAMPLE_RATE);

export function downsampleMono(input: Float32Array, fromRate: number, toRate = TARGET_SAMPLE_RATE): Float32Array {
  if (fromRate === toRate || input.length === 0) return input.slice();
  const ratio = fromRate / toRate;
  const outLen = Math.max(1, Math.round(input.length / ratio));
  const out = new Float32Array(outLen);
  for (let i = 0; i < outLen; i++) {
    const pos = i * ratio;
    const idx = Math.min(input.length - 1, Math.floor(pos));
    const next = Math.min(input.length - 1, idx + 1);
    const frac = pos - idx;
    out[i] = input[idx] + (input[next] - input[idx]) * frac;
  }
  return out;
}

export async function withAbortTimeout<T>(signal: AbortSignal, timeoutMs: number, run: (signal: AbortSignal) => Promise<T>): Promise<T> {
  if (signal.aborted) throw new DOMException("Aborted", "AbortError");
  const ctrl = new AbortController(); let timedOut = false;
  const onAbort = () => ctrl.abort(); signal.addEventListener("abort", onAbort, { once: true });
  const timer = setTimeout(() => { timedOut = true; ctrl.abort(); }, timeoutMs);
  try { return await run(ctrl.signal); }
  catch (e) { if (timedOut && !signal.aborted) throw new DOMException("Timed out", "TimeoutError"); throw e; }
  finally { clearTimeout(timer); signal.removeEventListener("abort", onAbort); }
}

export function findCutIndex(
  samples: Float32Array,
  minSamples = Math.round(CUT_MIN_SECONDS * TARGET_SAMPLE_RATE),
  maxSamples = Math.round(CUT_MAX_SECONDS * TARGET_SAMPLE_RATE),
  winSamples = Math.round(CUT_WIN_SECONDS * TARGET_SAMPLE_RATE),
): number {
  if (samples.length < maxSamples) return 0;
  const step = Math.max(1, Math.floor(winSamples / 2));
  let bestIdx = maxSamples;
  let bestEnergy = Infinity;
  for (let start = minSamples; start + winSamples <= maxSamples; start += step) {
    let e = 0;
    for (let j = start; j < start + winSamples; j++) e += samples[j] * samples[j];
    if (e < bestEnergy) { bestEnergy = e; bestIdx = start + Math.floor(winSamples / 2); }
  }
  return bestIdx;
}

export class SegmentBuffer {
  private readonly sampleRate: number;
  private readonly minPreviewSamples: number;
  private readonly cutMaxSamples: number;
  private chunks: Float32Array[] = [];
  private total = 0;
  constructor(sampleRate = TARGET_SAMPLE_RATE) {
    this.sampleRate = sampleRate;
    this.minPreviewSamples = Math.round(MIN_PREVIEW_SECONDS * sampleRate);
    this.cutMaxSamples = Math.round(CUT_MAX_SECONDS * sampleRate);
  }
  push(pcm: Float32Array): void { if (pcm.length > 0) { this.chunks.push(pcm); this.total += pcm.length; } }
  private toTarget(pcm: Float32Array): Float32Array { return this.sampleRate === TARGET_SAMPLE_RATE ? pcm : downsampleMono(pcm, this.sampleRate); }
  private merge(): Float32Array {
    if (this.chunks.length === 1) return this.chunks[0];
    const out = new Float32Array(this.total);
    let off = 0;
    for (const c of this.chunks) { out.set(c, off); off += c.length; }
    this.chunks = [out];
    return out;
  }
  snapshot(): Blob | null {
    return this.total < this.minPreviewSamples ? null : encodeWavPcm16(this.toTarget(this.merge()), TARGET_SAMPLE_RATE);
  }
  takeSealed(): Blob | null {
    if (this.total < this.cutMaxSamples) return null;
    const merged = this.merge();
    const normalized = this.toTarget(merged);
    const cut = findCutIndex(normalized);
    if (cut <= 0) return null;
    const rawCut = Math.min(merged.length, Math.max(1, Math.round(cut * this.sampleRate / TARGET_SAMPLE_RATE)));
    const head = normalized.subarray(0, cut);
    const tail = merged.slice(rawCut);
    this.chunks = tail.length > 0 ? [tail] : [];
    this.total = tail.length;
    return encodeWavPcm16(head, TARGET_SAMPLE_RATE);
  }
  flush(): Blob | null {
    if (this.total === 0) return null;
    const wav = encodeWavPcm16(this.toTarget(this.merge()), TARGET_SAMPLE_RATE);
    this.chunks = []; this.total = 0;
    return wav;
  }
}

export interface VoiceCaptureHandle {
  snapshotSegment: () => Blob | null;
  takeSealedSegment: () => Blob | null;
  stop: () => Promise<Blob | null>;
  cancel: () => void;
}

const abortErr = () => new DOMException("Aborted", "AbortError");

export async function startVoiceCapture(opts: {
  signal: AbortSignal; onLevel: (level: number) => void; maxDurationMs: number; onAutoStop: () => void;
}): Promise<VoiceCaptureHandle> {
  if (opts.signal.aborted) throw abortErr();
  const stream = await navigator.mediaDevices.getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true } });
  // Stop tracks immediately if cancelled while waiting for permission prompt.
  if (opts.signal.aborted) { for (const t of stream.getTracks()) t.stop(); throw abortErr(); }

  let ctx: AudioContext | null = null;
  let node: AudioWorkletNode | null = null;
  let gain: GainNode | null = null;
  let seg = new SegmentBuffer();
  let maxTimer = 0, tracksStopped = false, ctxClosed = false;

  const stopTracks = () => {
    if (tracksStopped) return;
    tracksStopped = true;
    if (maxTimer) { window.clearTimeout(maxTimer); maxTimer = 0; }
    if (node) { node.port.onmessage = null; try { node.disconnect(); } catch { /* noop */ } }
    if (gain) { try { gain.disconnect(); } catch { /* noop */ } }
    for (const t of stream.getTracks()) t.stop();
  };
  const closeCtx = () => { if (!ctxClosed && ctx) { ctxClosed = true; void ctx.close().catch(() => {}); } };
  const onAbort = () => { stopTracks(); closeCtx(); };
  const cleanupAll = () => { opts.signal.removeEventListener("abort", onAbort); stopTracks(); closeCtx(); };

  try {
    try { ctx = new AudioContext({ sampleRate: TARGET_SAMPLE_RATE }); } catch { ctx = new AudioContext(); }
    if (ctx.state === "suspended") await ctx.resume();
    if (opts.signal.aborted) throw abortErr();
    const blobUrl = URL.createObjectURL(new Blob([WORKLET_CODE], { type: "application/javascript" }));
    try { await ctx.audioWorklet.addModule(blobUrl); } finally { URL.revokeObjectURL(blobUrl); }
    if (opts.signal.aborted) throw abortErr();
    const src = ctx.createMediaStreamSource(stream);
    node = new AudioWorkletNode(ctx, "clowder-pcm");
    gain = ctx.createGain();
    gain.gain.value = 0;
    seg = new SegmentBuffer(ctx.sampleRate);
    node.port.onmessage = (ev: MessageEvent<Float32Array>) => {
      if (tracksStopped) return;
      seg.push(ev.data);
      let sum = 0;
      for (let i = 0; i < ev.data.length; i++) sum += ev.data[i] * ev.data[i];
      opts.onLevel(Math.min(1, Math.sqrt(sum / Math.max(1, ev.data.length)) * 3.5));
    };
    src.connect(node);
    node.connect(gain);
    gain.connect(ctx.destination);
    opts.signal.addEventListener("abort", onAbort, { once: true });
  } catch (err) { cleanupAll(); throw err; }

  if (opts.signal.aborted) { onAbort(); cleanupAll(); throw abortErr(); }
  maxTimer = window.setTimeout(opts.onAutoStop, opts.maxDurationMs);

  return {
    snapshotSegment: () => seg.snapshot(),
    takeSealedSegment: () => seg.takeSealed(),
    cancel() { onAbort(); cleanupAll(); },
    async stop() {
      try {
        // Release microphone hardware BEFORE returning unsealed tail segment.
        stopTracks();
        if (opts.signal.aborted) throw abortErr();
        return seg.flush();
      } finally { cleanupAll(); }
    },
  };
}
