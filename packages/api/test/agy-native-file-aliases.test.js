import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { decideAgyNativeHookPayload } from '../../../scripts/agy-native-effect-guard.mjs';

const options = { selfHost: () => ({ confidence: 'none' }) };

function guard(name, args, extra = {}) {
  return decideAgyNativeHookPayload({ toolCall: { name, args }, workspacePaths: ['/tmp'] }, { ...options, ...extra });
}

for (const [name, args] of [
  ['read_file', { Path: '/tmp/ordinary.txt' }],
  ['write_file', { Path: '/tmp/ordinary.txt', Content: 'ordinary' }],
  ['edit_file', { Path: '/tmp/ordinary.txt', Target: 'a', Replacement: 'b' }],
]) {
  test(`AGY 1.5 ${name} accepts ordinary local operations`, () => {
    assert.equal(guard(name, args).decision, 'allow');
  });
}

test('modern reads remain available to read-only invocations; writes and unknown tools do not', () => {
  assert.equal(guard('read_file', { Path: '/tmp/file' }, { readOnly: true }).decision, 'allow');
  for (const name of ['write_file', 'edit_file', 'future_native_tool'])
    assert.equal(guard(name, { Path: '/tmp/file', Content: 'x' }, { readOnly: true }).decision, 'deny');
});

for (const name of ['write_file', 'edit_file']) {
  test(`${name} protects the real Path even if a legacy target field points elsewhere`, () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), 'f325-files15-control-')));
    try {
      const profile = join(root, 'profile');
      mkdirSync(join(profile, '.gemini/config'), { recursive: true });
      const Path = join(profile, '.gemini/config/hooks.json');
      assert.equal(
        guard(
          name,
          { Path, TargetFile: join(root, 'ordinary.txt'), Content: 'x', Target: 'a', Replacement: 'b' },
          { profileHome: profile },
        ).decision,
        'deny',
      );
      assert.equal(
        guard(name, {
          Path: join(root, 'cat-cafe-runtime/packages/api/src/index.ts'),
          TargetFile: join(root, 'ordinary.txt'),
        }).decision,
        'deny',
      );
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
  test(`${name} requires its own valid Path, never a legacy-field fallback`, () => {
    for (const Path of [undefined, '', false, ['file']])
      assert.equal(guard(name, { Path, TargetFile: '/tmp/ordinary.txt', Content: 'x' }).decision, 'deny');
  });
}

test('legacy file names keep their existing behavior', () => {
  for (const [name, args] of [
    ['view_file', { AbsolutePath: '/tmp/ordinary.txt' }],
    ['write_to_file', { TargetFile: '/tmp/ordinary.txt', CodeContent: 'x' }],
    ['replace_file_content', { TargetFile: '/tmp/ordinary.txt', TargetContent: 'x', ReplacementContent: 'y' }],
  ]) {
    assert.equal(guard(name, args).decision, 'allow');
  }
});
