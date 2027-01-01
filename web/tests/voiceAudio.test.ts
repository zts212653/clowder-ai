import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { encodeWavPcm16, TARGET_SAMPLE_RATE } from "../src/lib/voiceAudio.ts";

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
