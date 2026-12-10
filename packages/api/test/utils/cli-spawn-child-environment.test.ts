import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildChildEnv, sanitizeChildNodeOptions } from '../../dist/utils/cli-spawn.js';

test('Host permission flags are stripped from child NODE_OPTIONS while other options survive', () => {
  const sanitized = sanitizeChildNodeOptions(
    '--require="C:/uat/isolate-real.cjs" --permission --allow-fs-read=* --allow-child-process --max-old-space-size=4096',
  );
  assert.equal(sanitized, '--require="C:/uat/isolate-real.cjs" --max-old-space-size=4096');
});

test('buildChildEnv never forwards Host permission flags to an external agent CLI', () => {
  const previous = process.env.NODE_OPTIONS;
  process.env.NODE_OPTIONS =
    '--require="C:/uat/isolate-real.cjs" --permission --allow-fs-read=* --allow-addons --allow-worker';
  try {
    const env = buildChildEnv(undefined, { workingDirectory: process.cwd() });
    assert.equal(env.NODE_OPTIONS, '--require="C:/uat/isolate-real.cjs"');
  } finally {
    if (previous === undefined) delete process.env.NODE_OPTIONS;
    else process.env.NODE_OPTIONS = previous;
  }
});

test('an override that only contains Host permission flags removes NODE_OPTIONS entirely', () => {
  const env = buildChildEnv(
    { NODE_OPTIONS: '--permission --allow-inspector' },
    { workingDirectory: process.cwd(), inheritParentEnv: false },
  );
  assert.equal(env.NODE_OPTIONS, undefined);
});
