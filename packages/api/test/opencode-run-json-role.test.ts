import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { test } from 'node:test';
import { buildChildEnv } from '../src/utils/cli-spawn.js';

test('generic child launches never receive the private OpenCode binding', (t) => {
  const marker = 'CAT_CAFE_OPENCODE_DATA_HOME';
  const previous = process.env[marker];
  t.after(() => {
    if (previous === undefined) delete process.env[marker];
    else process.env[marker] = previous;
  });
  process.env[marker] = resolve('bound-profile');
  const ambient = resolve('ambient-profile');
  const child = buildChildEnv({ [marker]: resolve('overridden-profile'), XDG_DATA_HOME: ambient });

  assert.equal(child[marker], undefined);
  assert.equal(child.XDG_DATA_HOME, ambient);
});
