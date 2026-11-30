import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import {
  resolveTopicPrivateFilesystemPath,
  resolveWorkspaceFilesystemPath,
  WorkspaceSecurityError,
} from '../src/domains/workspace/workspace-security.js';
import { assertTopicDirectoryTarget, isTopicPrivatePath } from '../src/utils/topic-private-path.js';

describe('work topic private path guard', () => {
  let root = '';

  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'wt-private-'));
    await mkdir(join(root, 'topics', 'wtopic_a'), { recursive: true });
    await writeFile(join(root, 'topics', 'wtopic_a', 'note.txt'), 'secret');
    await mkdir(join(root, 'ordinary'), { recursive: true });
    await writeFile(join(root, 'ordinary', 'ok.txt'), 'ok');
  });

  after(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('denies the generic workspace entry point but allows the owner-scoped topic service', async () => {
    const previous = process.env.CAT_CAFE_WORKSPACE_ROOT;
    process.env.CAT_CAFE_WORKSPACE_ROOT = root;
    try {
      await assert.rejects(
        () => resolveWorkspaceFilesystemPath(root, 'topics/wtopic_a/note.txt'),
        (error: unknown) => error instanceof WorkspaceSecurityError && error.code === 'DENIED',
      );
      const ordinary = await resolveWorkspaceFilesystemPath(root, 'ordinary/ok.txt');
      assert.ok(ordinary.endsWith('ok.txt'));

      const topicOwned = await resolveTopicPrivateFilesystemPath(join(root, 'topics', 'wtopic_a'), 'note.txt');
      assert.ok(topicOwned.endsWith('note.txt'));

      assert.equal(await isTopicPrivatePath(join(root, 'topics', 'wtopic_a', 'note.txt')), true);
      assert.equal(await isTopicPrivatePath(join(root, 'ordinary', 'ok.txt')), false);
    } finally {
      if (previous === undefined) delete process.env.CAT_CAFE_WORKSPACE_ROOT;
      else process.env.CAT_CAFE_WORKSPACE_ROOT = previous;
    }
  });

  it('refuses a topic directory target outside the topics root', async () => {
    await assert.rejects(() => assertTopicDirectoryTarget(join(root, 'elsewhere'), root), /topics root/);
  });
});
