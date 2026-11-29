import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { extractAudioTrack } from '../../../scripts/lib/look-at-media.mjs';

// Review P1 (codex61-sol, #7452@1555daa): extracting the sound of a video whose audio starts at 2s produced a
// track that starts at once, while the model was told both share one timeline: every sound moved 2s early,
// which misleads an audio/visual sync review. The extracted track must keep the video's timeline.
const ffmpeg = spawnSync('ffmpeg', ['-version']).status === 0 && spawnSync('ffprobe', ['-version']).status === 0;
const F = (args) => {
  const result = spawnSync('ffmpeg', ['-hide_banner', '-loglevel', 'error', '-y', ...args], { encoding: 'utf8' });
  assert.equal(result.status, 0, result.stderr);
};
const duration = (file) =>
  Number(
    spawnSync('ffprobe', ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', file], {
      encoding: 'utf8',
    }).stdout,
  );
/** Seconds of silence before the first sound in a decoded file. */
const leadingSilence = (file) => {
  const log = spawnSync(
    'ffmpeg',
    ['-hide_banner', '-i', file, '-af', 'silencedetect=noise=-40dB:d=0.2', '-f', 'null', '-'],
    {
      encoding: 'utf8',
    },
  ).stderr;
  const start = /silence_start: ([\d.]+)/u.exec(log);
  return start && Number(start[1]) < 0.05 ? Number(/silence_end: ([\d.]+)/u.exec(log)?.[1] ?? 0) : 0;
};

test(
  'an extracted sound track keeps the video timeline: late audio stays late, early audio is cut to the video',
  { skip: !ffmpeg && 'ffmpeg/ffprobe not installed' },
  async () => {
    const dir = mkdtempSync(join(tmpdir(), 'look-audio-timeline-'));
    try {
      const video = ['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac'];
      const late = join(dir, 'late.mp4');
      F([
        '-f',
        'lavfi',
        '-i',
        'color=c=red:s=320x240:d=4:r=24',
        '-itsoffset',
        '2',
        '-f',
        'lavfi',
        '-i',
        'sine=f=880:d=2',
        '-map',
        '0:v',
        '-map',
        '1:a',
        ...video,
        late,
      ]);
      const lateTrack = await extractAudioTrack(late, dir);
      assert.ok(
        Math.abs(leadingSilence(lateTrack) - 2) < 0.15,
        `sound starts near 2s, got ${leadingSilence(lateTrack)}`,
      );
      assert.ok(Math.abs(duration(lateTrack) - 4) < 0.15, `track spans the 4s video, got ${duration(lateTrack)}`);

      const early = join(dir, 'early.mp4');
      F([
        '-itsoffset',
        '0.5',
        '-f',
        'lavfi',
        '-i',
        'color=c=red:s=320x240:d=3.5:r=24',
        '-f',
        'lavfi',
        '-i',
        'sine=f=880:d=4',
        '-map',
        '0:v',
        '-map',
        '1:a',
        ...video,
        early,
      ]);
      const earlyTrack = await extractAudioTrack(early, dir);
      assert.ok(leadingSilence(earlyTrack) < 0.1, 'sound present from the first video frame');
      assert.ok(
        Math.abs(duration(earlyTrack) - 3.5) < 0.15,
        `sound before the first frame is cut, got ${duration(earlyTrack)}`,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  },
);
