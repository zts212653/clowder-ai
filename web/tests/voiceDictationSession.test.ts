import assert from "node:assert/strict";
import { describe, it } from "node:test";
import {
  createVoiceSession,
  joinSeg,
  needsSpaceBetween,
  type DictationDeps,
  type DictationRuntime,
} from "../src/components/composer/voiceDictationSession.ts";
import type { VoiceCaptureHandle } from "../src/lib/voiceAudio.ts";

const blob = (s: string) => new Blob([s], { type: "audio/wav" });
const noopCapture = (): VoiceCaptureHandle => ({
  takeSealedSegment: () => null,
  snapshotSegment: () => null,
  stop: async () => null,
  cancel: () => {},
});
const makeRuntime = (over: Partial<DictationRuntime> = {}): DictationRuntime => ({
  L: (zh) => zh,
  onInsertText: () => {},
  onLevel: () => {},
  onRecordingStarted: () => {},
  onState: () => {},
  ...over,
});
const baseDeps = (over: Partial<DictationDeps> = {}): DictationDeps => ({
  status: async () => ({ state: "ready" }),
  prepare: async () => ({ state: "ready" }),
  transcribe: async () => "",
  loadAudio: async () => ({ silentWav: () => blob("silent"), startVoiceCapture: async () => noopCapture() }),
  ...over,
});

describe("voiceDictationSession", () => {
  it("joins ASCII segments with a space and CJK segments directly", () => {
    assert.equal(needsSpaceBetween("hello", "world"), true);
    assert.equal(needsSpaceBetween("你好", "世界"), false);
    assert.equal(joinSeg("hello", "world"), "hello world");
    assert.equal(joinSeg("你好", "world"), "你好world");
  });

  it("shows permission wait strip when status=ready returns immediately and mic prompt hangs, then clears on grant or cancel", async () => {
    let resolveCap!: (h: VoiceCaptureHandle) => void;
    const s1 = createVoiceSession(
      () => makeRuntime(),
      baseDeps({
        startingDelayMs: 10,
        previewDelayMs: 5000,
        loadAudio: async () => ({
          silentWav: () => blob("silent"),
          startVoiceCapture: () => new Promise<VoiceCaptureHandle>((r) => { resolveCap = r; }),
        }),
      }),
    );

    const p1 = s1.start(true);
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(s1.getState().phase, "starting");
    assert.equal(s1.getState().showStarting, true);

    resolveCap(noopCapture());
    await p1;
    assert.equal(s1.getState().phase, "recording");
    assert.equal(s1.getState().showStarting, false);
    s1.cancel();

    // Cancel path while waiting for permission also resets showStarting.
    let resolveCap2!: (h: VoiceCaptureHandle) => void;
    let cancelledLateHandle = false;
    const s2 = createVoiceSession(
      () => makeRuntime(),
      baseDeps({
        startingDelayMs: 10,
        loadAudio: async () => ({
          silentWav: () => blob("silent"),
          startVoiceCapture: () => new Promise<VoiceCaptureHandle>((r) => { resolveCap2 = r; }),
        }),
      }),
    );
    const p2 = s2.start(true);
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(s2.getState().showStarting, true);
    s2.cancel();
    assert.equal(s2.getState().phase, "idle");
    assert.equal(s2.getState().showStarting, false);
    resolveCap2({ ...noopCapture(), cancel: () => { cancelledLateHandle = true; } });
    await p2;
    assert.equal(cancelledLateHandle, true);
  });

  it("enters guide, polls prepare until ready, then returns idle", async () => {
    let polls = 0;
    const s = createVoiceSession(
      () => makeRuntime(),
      baseDeps({
        pollMs: 1,
        status: async () =>
          polls++ === 0
            ? { state: "not_installed", totalBytes: 1024 }
            : polls === 2
              ? { state: "preparing", downloadedBytes: 512, totalBytes: 1024 }
              : { state: "ready" },
        prepare: async () => ({ state: "preparing", downloadedBytes: 100, totalBytes: 1024 }),
      }),
    );

    await s.start(true);
    assert.equal(s.getState().phase, "guide");
    await s.prepare("POST");
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(s.getState().phase, "idle");
    assert.equal(s.getState().status?.state, "ready");
  });

  it("records, commits sealed preview segment, joins tail on finish, and guards cancel/permission errors", async () => {
    let inserted = "";
    let started = false;
    let sealed: Blob | null = blob("sealed");
    const capture: VoiceCaptureHandle = {
      takeSealedSegment: () => { const cur = sealed; sealed = null; return cur; },
      snapshotSegment: () => blob("live"),
      stop: async () => blob("tail"),
      cancel: () => {},
    };
    const s = createVoiceSession(
      () => makeRuntime({ onInsertText: (t) => { inserted = t; }, onRecordingStarted: () => { started = true; } }),
      baseDeps({
        previewDelayMs: 5,
        previewIntervalMs: 50,
        transcribe: async (wav) => {
          const t = await wav.text();
          return t === "sealed" ? "hello" : t === "tail" ? "world" : "";
        },
        loadAudio: async () => ({ silentWav: () => blob("silent"), startVoiceCapture: async () => capture }),
      }),
    );

    await s.start(true);
    assert.equal(started, true);
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(s.getState().committedText, "hello");
    await s.finish();
    assert.equal(inserted, "hello world");
    assert.equal(s.getState().phase, "idle");

    // Cancel during in-flight stop must not insert stale text; NotAllowedError surfaces localized copy.
    let staleInsert = "";
    let resolveStop!: (b: Blob | null) => void;
    const sCancel = createVoiceSession(
      () => makeRuntime({ onInsertText: (t) => { staleInsert = t; } }),
      baseDeps({
        previewDelayMs: 5000,
        transcribe: async () => "stale",
        loadAudio: async () => ({
          silentWav: () => blob("silent"),
          startVoiceCapture: async () => ({ ...noopCapture(), stop: () => new Promise((r) => { resolveStop = r; }) }),
        }),
      }),
    );
    await sCancel.start(true);
    const fin = sCancel.finish();
    sCancel.cancel();
    resolveStop(blob("tail"));
    await fin;
    assert.equal(staleInsert, "");

    const denied = createVoiceSession(
      () => makeRuntime(),
      baseDeps({
        loadAudio: async () => ({
          silentWav: () => blob("silent"),
          startVoiceCapture: async () => {
            const err = new Error("Permission denied");
            err.name = "NotAllowedError";
            throw err;
          },
        }),
      }),
    );
    await denied.start(true);
    assert.equal(denied.getState().phase, "idle");
    assert.match(denied.getState().error, /麦克风权限被拒/);

    const timedOut = createVoiceSession(
      () => makeRuntime(),
      baseDeps({
        previewDelayMs: 5000,
        transcribe: async () => {
          const err = new Error("timed out");
          err.name = "TimeoutError";
          throw err;
        },
        loadAudio: async () => ({
          silentWav: () => blob("silent"),
          startVoiceCapture: async () => ({ ...noopCapture(), stop: async () => blob("tail") }),
        }),
      }),
    );
    await timedOut.start(true);
    await timedOut.finish();
    assert.equal(timedOut.getState().phase, "idle");
    assert.match(timedOut.getState().error, /语音转写超时/);
  });
});
