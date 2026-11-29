import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { test } from 'node:test';
import {
  LookAtMediaError,
  mediaTypeOf,
  normalizeModel,
  UPLOAD_LIMIT_BYTES,
} from '../../../scripts/lib/look-at-media.mjs';
import { SECRET_PAYLOAD_MAX_BYTES } from '../../../scripts/lib/secret-payload-files.mjs';
import { ask, BUCKET, cloud, DAY, fixture, MiB, PROJECT } from './helpers/look-at-media-fake-cloud.js';

// One-shot media review (F325, 11-24): the file goes to the account media bucket once and the model reads it
// by gs:// address; the caller gets text back and never holds the media in its own conversation.
// Bucket policy: look-at-media-bucket.test.js; sound track timeline: look-at-media-audio-timeline.test.js.

test('a first question uploads the raw file once and the model reads it by gs:// address', async () => {
  const f = fixture();
  try {
    const c = cloud();
    const clip = f.file('take-1.mp4');
    const result = await ask(c, f, { files: [clip], resolution: 'high', fps: 2 });
    assert.equal(result.answer, 'Two frames flicker at 0:03.');
    assert.equal(result.model, 'gemini-4-hydrogen');
    assert.equal(c.state.uploads.length, 1);
    const [upload] = c.state.uploads;
    assert.match(upload.name, /^media-[0-9a-f]{64}\.mp4$/u);
    assert.deepEqual(upload.request.bodyFile, { path: basename(clip), contentType: 'video/mp4' });
    assert.equal(upload.options.fileRoot, dirname(clip));
    assert.match(upload.request.path, /&ifGenerationMatch=0$/u);
    const [question] = c.state.asks;
    assert.equal(
      question.path,
      `/v1/projects/${PROJECT}/locations/global/publishers/google/models/gemini-4-hydrogen:generateContent`,
    );
    assert.deepEqual(question.body.contents[0].parts, [
      { fileData: { fileUri: `gs://${BUCKET}/${upload.name}`, mimeType: 'video/mp4' }, videoMetadata: { fps: 2 } },
      { text: 'Any visual defects?' },
    ]);
    assert.deepEqual(question.body.generationConfig, { mediaResolution: 'MEDIA_RESOLUTION_HIGH' });
    // No request carries media bytes as JSON: the only body with bytes is the raw upload.
    for (const { request } of c.state.sent)
      assert.equal(JSON.stringify(request.body ?? {}).includes('inlineData'), false);
    assert.deepEqual(result.warnings, []);
  } finally {
    f.dispose();
  }
});

test('the same content is reused while fresh and rewritten before the 7-day deletion', async () => {
  const f = fixture();
  try {
    const c = cloud();
    await ask(c, f, { files: [f.file('a.mp4')] });
    const renamed = f.file('same-bytes.mp4');
    const second = await ask(c, f, { files: [renamed] });
    assert.equal(c.state.uploads.length, 1, 'same bytes, no second upload');
    assert.equal(second.files[0].reused, true);
    c.clock.now += 6.5 * DAY;
    const third = await ask(c, f, { files: [renamed] });
    assert.equal(c.state.uploads.length, 2);
    assert.equal(third.files[0].reused, false);
    assert.doesNotMatch(c.state.uploads[1].request.path, /ifGenerationMatch/u, 'an existing object is overwritten');
    // Several files in one question keep their order, each with its own type.
    await ask(c, f, { files: [f.file('ref.png', 512, 3), f.file('take.m4a', 512, 4), f.file('notes.pdf', 512, 5)] });
    const types = c.state.asks
      .at(-1)
      .body.contents[0].parts.slice(0, 3)
      .map((part) => part.fileData.mimeType);
    assert.deepEqual(types, ['image/png', 'audio/m4a', 'application/pdf']);
  } finally {
    f.dispose();
  }
});

// Measured 11-25: Gemini 4 bills no AUDIO for a video's own track and still describes a sound; the same track
// as an audio file is heard. So its sound goes as the next file, and a missing sound is reported, not trusted.
test('for Gemini 4 a video sound track goes as its own file; sound that never arrived is reported', async () => {
  const f = fixture();
  try {
    const c = cloud({ heard: ['VIDEO', 'AUDIO', 'TEXT'] });
    const clip = f.file('take.mp4');
    const extracted = [];
    const sound = {
      hasAudio: async (path) => path === clip,
      extractAudio: async (path, dir) => {
        extracted.push(path);
        const out = join(dir, 'take-audio.mp3');
        writeFileSync(out, Buffer.alloc(900, 2));
        return out;
      },
    };
    const result = await ask(c, f, { files: [clip], ...sound });
    assert.deepEqual(extracted, [clip]);
    const parts = c.state.asks[0].body.contents[0].parts;
    assert.deepEqual(
      parts.map((part) => part.fileData?.mimeType ?? part.text),
      [
        'video/mp4',
        'audio/mp3',
        "File 2 is the sound track of file 1 on the video's own timeline: 0:00 in it is the video's first frame.",
        'Any visual defects?',
      ],
    );
    assert.deepEqual(result.warnings, []);
    // A model that hears a video's own track gets the video alone.
    const flash = cloud({ heard: ['VIDEO', 'AUDIO', 'TEXT'] });
    await ask(flash, f, { files: [clip], ...sound, model: 'gemini-3.5-flash' });
    assert.deepEqual(
      flash.state.asks[0].body.contents[0].parts.map((part) => part.fileData?.mimeType ?? 'text'),
      ['video/mp4', 'text'],
    );
    // If no AUDIO tokens were billed for a video with sound, the answer about sound is flagged.
    const deaf = cloud({ heard: ['VIDEO', 'TEXT'] });
    const unheard = await ask(deaf, f, { files: [clip], ...sound, model: 'gemini-3.5-flash' });
    assert.match(unheard.warnings.join(' '), /did not receive the sound/u);
  } finally {
    f.dispose();
  }
});

// Review P1 (codex61-sol, #7452@06ac037): the real per-file cap is the shared reader's 64MiB, not 120MiB.
test('a video over the shared 64MiB file cap is shrunk to a 720p copy first; other large files are refused', async () => {
  const f = fixture();
  try {
    assert.equal(UPLOAD_LIMIT_BYTES, SECRET_PAYLOAD_MAX_BYTES);
    const c = cloud();
    const big = f.sparse('long.mov', 65 * MiB);
    const shrunk = [];
    const transcode = async (input, dir) => {
      shrunk.push(input);
      const out = join(dir, 'long-720p.mp4');
      writeFileSync(out, Buffer.alloc(4096, 9));
      return out;
    };
    const result = await ask(c, f, { files: [big], transcode });
    assert.deepEqual(shrunk, [big]);
    assert.equal(result.files[0].shrunk, true);
    assert.equal(c.state.uploads[0].request.bodyFile.contentType, 'video/mp4');
    await ask(c, f, { files: [f.sparse('at-cap.mp4', SECRET_PAYLOAD_MAX_BYTES)], transcode });
    assert.equal(shrunk.length, 1, 'a file at the cap goes as it is');
    await assert.rejects(ask(c, f, { files: [f.sparse('scan.pdf', 65 * MiB)] }), /shrink it first/u);
    const stillBig = async () => f.sparse('still.mp4', 65 * MiB);
    await assert.rejects(ask(c, f, { files: [big], transcode: stillBig }), /still too large/u);
  } finally {
    f.dispose();
  }
});

test('usage mistakes, provider errors and empty answers are reported without guessing', async () => {
  const f = fixture();
  try {
    const c = cloud();
    const clip = f.file('a.mp4');
    const usage = [
      { files: [f.file('notes.mkv')] },
      { files: [f.file('take.aiff')] },
      { files: [clip], question: '  ' },
      { files: [] },
      { files: Array.from({ length: 11 }, () => clip) },
      { files: [clip], model: 'Gemini 4!' },
    ];
    for (const extra of usage)
      await assert.rejects(ask(c, f, extra), (error) => error instanceof LookAtMediaError && error.code === 'usage');
    assert.equal(c.state.uploads.length, 0);
    assert.equal(normalizeModel('gemini-4-argon-medium'), 'gemini-4-argon');
    assert.equal(mediaTypeOf('x.aac').type, 'audio/x-aac');

    const failing = (result) => async (request, options) =>
      request.path.endsWith(':generateContent') ? result : c.send(request, options);
    const http = {
      status: 'http_error',
      httpStatus: 400,
      json: { error: { message: 'Unsupported MIME type' } },
      callId: 'x1',
    };
    await assert.rejects(ask({ ...c, send: failing(http) }, f, { files: [clip] }), /HTTP 400: Unsupported MIME type/u);
    const unconfirmed = { status: 'unconfirmed', httpStatus: null, json: null, callId: 'x2' };
    await assert.rejects(ask({ ...c, send: failing(unconfirmed) }, f, { files: [clip] }), /unconfirmed \(callId x2\)/u);
    const empty = {
      status: 'completed',
      httpStatus: 200,
      json: { candidates: [{ finishReason: 'SAFETY', content: { parts: [] } }] },
      callId: 'x3',
    };
    await assert.rejects(ask({ ...c, send: failing(empty) }, f, { files: [clip] }), /no text \(SAFETY\)/u);
  } finally {
    f.dispose();
  }
});
