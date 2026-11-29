import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import {
  frozenWatcherImageOptions,
  verifyWatcherImageLaunch,
} from '../../src/infrastructure/harness-eval/watcher-offline/frozen-images.js';
import {
  restrictWatcherLaunch,
  watcherNativeStateRoot,
} from '../../src/infrastructure/harness-eval/watcher-offline/launch.js';
import { NativeWatcherObservation } from '../../src/infrastructure/harness-eval/watcher-offline/native-observation.js';

test('per-request observation may retain a fresh native journal while all zero-tool restrictions remain', () => {
  const original = { command: 'codex', args: ['exec', '--json', '--sandbox', 'read-only', '--', '-'] };
  const baseline = restrictWatcherLaunch('openai', original);
  const observed = restrictWatcherLaunch('openai', original, undefined, undefined, { recordNativeSession: true });
  assert.deepEqual(
    observed.args,
    baseline.args.filter((arg) => arg !== '--ephemeral'),
  );
  assert.equal(observed.bindExecutionOwner, false);
  assert.ok(observed.args.includes('mcp_servers={}'));
  assert.ok(observed.args.includes('permissions.watcher_offline.network={enabled=false}'));
  assert.throws(
    () =>
      restrictWatcherLaunch('openai', { ...original, args: ['exec', 'resume', '--', '-'] }, undefined, undefined, {
        recordNativeSession: true,
      }),
    /fresh_native_session_required/u,
  );
});

test('the measured journal root comes only from the actual recorded OpenAI launch, without rewriting it', () => {
  const original = {
    command: 'codex',
    args: ['exec', '--json', '--sandbox', 'read-only', '--', '-'],
    env: { CODEX_HOME: '/actual/account/state' },
  };
  const before = structuredClone(original);
  const launch = restrictWatcherLaunch('openai', original, undefined, undefined, { recordNativeSession: true });
  assert.equal(watcherNativeStateRoot('openai', true, launch), '/actual/account/state');
  assert.equal(watcherNativeStateRoot('openai', false, launch), undefined);
  assert.equal(watcherNativeStateRoot('anthropic', true, launch), undefined);
  assert.equal(watcherNativeStateRoot('openai', true, { command: 'codex', args: [] }), undefined);
  assert.deepEqual(original, before);
});

test('native session observation exports only its identifier, not any reasoning text', () => {
  const observed = new NativeWatcherObservation('openai', 'gpt-6.2-sol', () => {});
  observed.observe({ type: 'thread.started', thread_id: 'own-native-session' });
  observed.observe({ type: 'item.completed', item: { type: 'reasoning', text: 'synthetic private reasoning' } });
  const call = observed.finish(5, false);
  assert.equal(call.nativeSessionId, 'own-native-session');
  assert.equal(JSON.stringify(call).includes('synthetic private reasoning'), false);
});

test('an unexpected second native session cannot silently replace the metrics source', () => {
  let cancelled = 0;
  const observed = new NativeWatcherObservation('openai', 'gpt-6.2-sol', () => cancelled++);
  observed.observe({ type: 'thread.started', thread_id: 'first-session' });
  observed.observe({ type: 'thread.started', thread_id: 'unexpected-second-session' });
  assert.equal(observed.finish(5, true).nativeSessionId, 'first-session');
  assert.equal(observed.finish(5, true).error, 'native_session_changed');
  assert.equal(cancelled, 1);
});

test('frozen image bytes reach the existing image options and survive the zero-tool launch profile', () => {
  const directory = mkdtempSync(join(tmpdir(), 'f335-frozen-image-'));
  const bytes = Buffer.from('synthetic image bytes');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const path = join(directory, `${sha256}.png`);
  writeFileSync(path, bytes);
  const images = [{ path, sha256 }];
  try {
    assert.deepEqual(frozenWatcherImageOptions(images), { contentBlocks: [{ type: 'image', url: path }] });
    const original = {
      command: 'codex',
      args: ['exec', '--json', '--image', path, '--sandbox', 'read-only', '--', '-'],
    };
    const launch = restrictWatcherLaunch('openai', original);
    assert.deepEqual(verifyWatcherImageLaunch(launch.args, images), [sha256]);
    assert.throws(() => verifyWatcherImageLaunch(['exec', '--', '-'], images), /frozen_image_launch_mismatch/u);
    writeFileSync(path, 'tampered');
    assert.throws(() => frozenWatcherImageOptions(images), /frozen_image_digest_mismatch/u);
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});
