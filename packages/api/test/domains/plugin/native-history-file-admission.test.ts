import assert from 'node:assert/strict';
import { mkdir, mkdtempDisposable, realpath, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { admitNativeHistoryFiles } from '../../../src/domains/plugin/declared/agent-adapter/history/admit-native-history-files.js';

test('native history admits only physical files inside an admitted root', async () => {
  await using fixture = await mkdtempDisposable(join(await realpath(tmpdir()), 'native-history-admission-'));
  const home = join(fixture.path, 'role-home');
  const selected = join(fixture.path, 'selected');
  const unrelated = join(fixture.path, 'unrelated');
  const data = join(selected, 'storage');
  await mkdir(home);
  await mkdir(data, { recursive: true });
  await mkdir(unrelated);
  const relativeFile = join(data, 'relative.db');
  const outside = join(unrelated, 'outside.db');
  await writeFile(relativeFile, 'fixture-history');
  await writeFile(outside, 'fixture-unrelated');
  const linked = join(data, 'linked');
  await symlink(unrelated, linked, process.platform === 'win32' ? 'junction' : 'dir');

  const verify = (value: string) =>
    admitNativeHistoryFiles(
      [
        {
          name: 'PROVIDER_DB',
          relativeTo: {
            default: { directory: '.history', environment: 'PROVIDER_HOME', environmentDirectory: 'storage' },
          },
        },
      ],
      { PROVIDER_HOME: selected },
      () => value,
      home,
    );

  assert.deepEqual(await verify('relative.db'), [['PROVIDER_DB', relativeFile]]);
  assert.deepEqual(await verify(relativeFile), [['PROVIDER_DB', relativeFile]]);
  assert.deepEqual(await verify(outside), [['PROVIDER_DB', null]]);
  assert.deepEqual(await verify('../../unrelated/outside.db'), [['PROVIDER_DB', null]]);
  assert.deepEqual(await verify('linked/outside.db'), [['PROVIDER_DB', null]]);
  assert.deepEqual(await verify(data), [['PROVIDER_DB', null]]);
});
