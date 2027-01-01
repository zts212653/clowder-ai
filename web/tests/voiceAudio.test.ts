import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { downsampleMono, encodeWavPcm16, findCutIndex, SegmentBuffer, silentWav, TARGET_SAMPLE_RATE, withAbortTimeout } from "../src/lib/voiceAudio.ts";
import { req, subscribeApiNetworkErrors } from "../src/lib/api/client.ts";

describe("voice request timeout contract", () => {
  it("keeps local timeout and parent cancellation out of global network errors", async () => {
    const oldFetch = globalThis.fetch;
    globalThis.fetch = async (_input, init) => await new Promise<Response>((_resolve, reject) => {
      init?.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
    });
    let networkErrors = 0;
    const unsubscribe = subscribeApiNetworkErrors(() => { networkErrors++; });
    try {
      await assert.rejects(withAbortTimeout(new AbortController().signal, 10, (signal) => req("/timeout", { signal }, "")), { name: "TimeoutError" });
      const parent = new AbortController();
      const cancelled = withAbortTimeout(parent.signal, 1000, (signal) => req("/cancel", { signal }, ""));
      parent.abort();
      await assert.rejects(cancelled, { name: "AbortError" });
      const already = new AbortController(); already.abort();
      await assert.rejects(withAbortTimeout(already.signal, 1000, async () => "never"), { name: "AbortError" });
      assert.equal(networkErrors, 0);
    } finally { unsubscribe(); globalThis.fetch = oldFetch; }
  });
});

describe("encodeWavPcm16", () => {
  it("writes a valid 44-byte RIFF/WAVE 16kHz mono PCM16 header and clamps samples", async () => {
    const samples = new Float32Array([-2, -0.5, 0, 0.5, 2]);
    const blob = encodeWavPcm16(samples, TARGET_SAMPLE_RATE);
    assert.equal(blob.type, "audio/wav");
    assert.equal(blob.size, 44 + samples.length * 2);

    const view = new DataView(await blob.arrayBuffer());
    const ascii = (off: number, len: number) =>
      String.fromCharCode(...new Uint8Array(view.buffer, off, len));

    assert.equal(ascii(0, 4), "RIFF");
    assert.equal(ascii(8, 4), "WAVE");
    assert.equal(ascii(12, 4), "fmt ");
    assert.equal(view.getUint16(20, true), 1); // PCM
    assert.equal(view.getUint16(22, true), 1); // mono
    assert.equal(view.getUint32(24, true), 16000);
    assert.equal(view.getUint16(34, true), 16); // 16-bit
    assert.equal(ascii(36, 4), "data");
    assert.equal(view.getUint32(40, true), samples.length * 2);
    assert.equal(view.getInt16(44, true), -32768);
    assert.equal(view.getInt16(48, true), 0);
    assert.equal(view.getInt16(52, true), 32767);
  });
});

describe("voiceAudio live helpers", () => {
  it("silentWav emits 16kHz zero-sample PCM16 WAV", async () => {
    const wav = silentWav(0.1);
    assert.equal(wav.size, 44 + 1600 * 2);
    const view = new DataView(await wav.arrayBuffer());
    assert.equal(view.getUint32(24, true), 16000);
    assert.equal(view.getInt16(44, true), 0);
  });

  it("downsampleMono resamples 48kHz to 16kHz", () => {
    const out = downsampleMono(new Float32Array(4800).fill(0.25), 48000, 16000);
    assert.equal(out.length, 1600);
    assert.ok(Math.abs(out[800] - 0.25) < 1e-5);
  });

  it("findCutIndex picks quietest 100ms window in [6.5s, 8.0s]", () => {
    const buf = new Float32Array(8 * 16000).fill(0.5);
    buf.fill(0, 7 * 16000, 7.2 * 16000);
    const cut = findCutIndex(buf);
    assert.ok(cut >= 7 * 16000 && cut <= 7.2 * 16000, `cut=${cut}`);
  });

  it("SegmentBuffer gates preview <0.3s and preserves tail on seal/flush", () => {
    const seg = new SegmentBuffer();
    seg.push(new Float32Array(4000));
    assert.equal(seg.snapshot(), null);
    seg.push(new Float32Array(2000));
    assert.equal(seg.snapshot()?.size, 44 + 6000 * 2);
    assert.equal(seg.takeSealed(), null);
    seg.push(new Float32Array(8 * 16000));
    const sealed = seg.takeSealed();
    assert.ok(sealed && sealed.size > 44 + 6.5 * 16000 * 2 && sealed.size <= 44 + 8 * 16000 * 2);
    const tail = seg.flush();
    assert.ok(tail && tail.size > 44);
    assert.equal(seg.flush(), null);
  });

  it("resamples contiguous 128-frame chunks at the merge boundary", async () => {
    for (const rate of [48000, 44100]) {
      const chunks = Array.from({ length: 12 }, (_, n) => {
        const chunk = new Float32Array(128);
        for (let i = 0; i < chunk.length; i++) chunk[i] = (n * 128 + i) / 2000;
        return chunk;
      });
      const all = new Float32Array(chunks.length * 128);
      chunks.forEach((chunk, i) => all.set(chunk, i * 128));
      const seg = new SegmentBuffer(rate);
      chunks.forEach((chunk) => seg.push(chunk));
      const wav = seg.flush();
      assert.ok(wav);
      const expected = downsampleMono(all, rate, TARGET_SAMPLE_RATE);
      assert.equal(wav!.size, 44 + expected.length * 2);
      const view = new DataView(await wav!.arrayBuffer());
      assert.equal(view.getUint32(24, true), TARGET_SAMPLE_RATE);
      for (let i = 0; i < expected.length; i++) {
        const sample = expected[i] < 0 ? expected[i] * 0x8000 : expected[i] * 0x7fff;
        assert.equal(view.getInt16(44 + i * 2, true), Math.trunc(sample));
      }
    }
  });
});
