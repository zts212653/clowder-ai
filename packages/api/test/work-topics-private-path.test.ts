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
import { buildTree } from '../src/routes/workspace.js';
import {
  assertTopicDirectoryTarget,
  effectiveWorkspaceRoot,
  isTopicPrivatePath,
  isTopicPrivatePathLexical,
  resolveTopicPrivateRoots,
} from '../src/utils/topic-private-path.js';

describe('work topic private path guard', () => {
  let root = '';

  before(async () => {
    root = await mkdtemp(join(tmpdir(), 'wt-private-'));
    await mkdir(join(root, 'topics', 'wtopic_a'), { recursive: true });
    await writeFile(join(root, 'topics', 'wtopic_a', 'note.txt'), 'secret');
    // A pre-existing ordinary directory under 	opics/ keeps normal workspace access.
    await mkdir(join(root, 'topics', 'legacy-project'), { recursive: true });
    await writeFile(join(root, 'topics', 'legacy-project', 'readme.txt'), 'legacy');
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
      const legacy = await resolveWorkspaceFilesystemPath(root, 'topics/legacy-project/readme.txt');
      assert.ok(legacy.endsWith('readme.txt'));
      assert.equal(await isTopicPrivatePath(join(root, 'topics', 'legacy-project', 'readme.txt')), false);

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

  it('protects the fallback workspace root when CAT_CAFE_WORKSPACE_ROOT is unset', async () => {
    const previous = process.env.CAT_CAFE_WORKSPACE_ROOT;
    delete process.env.CAT_CAFE_WORKSPACE_ROOT;
    try {
      const effective = effectiveWorkspaceRoot();
      const roots = resolveTopicPrivateRoots();
      // The topic service falls back to the same monorepo root for lazy creation,
      // so the generic guard must protect exactly that subtree.
      assert.equal(roots.length, 1);
      assert.equal(roots[0], join(effective, 'topics'));
      assert.equal(isTopicPrivatePathLexical(join(effective, 'topics', 'wtopic_x', 'note.txt')), true);
      await assert.rejects(
        () => resolveWorkspaceFilesystemPath(effective, 'topics/wtopic_x/note.txt'),
        (error: unknown) => error instanceof WorkspaceSecurityError && error.code === 'DENIED',
      );
    } finally {
      if (previous === undefined) delete process.env.CAT_CAFE_WORKSPACE_ROOT;
      else process.env.CAT_CAFE_WORKSPACE_ROOT = previous;
    }
  });

  it('never lists the topic subtree in the workspace tree', async () => {
    const previous = process.env.CAT_CAFE_WORKSPACE_ROOT;
    await mkdir(join(root, 'topics', 'wtopic_a', 'nested'), { recursive: true });
    await writeFile(join(root, 'visible.txt'), 'ok');
    process.env.CAT_CAFE_WORKSPACE_ROOT = root;
    try {
      const tree = await buildTree(root, root, 0, 3);
      const names = tree.map((node) => node.name);
      assert.equal(names.includes('visible.txt'), true);
      assert.equal(names.includes('ordinary'), true);
      // 	opics/ itself is ordinary; only real topic directories are hidden.
      const topics = tree.find((node) => node.name === 'topics');
      assert.ok(topics);
      const children = (topics?.children ?? []).map((node) => node.name);
      assert.equal(children.includes('wtopic_a'), false);
      assert.equal(children.includes('legacy-project'), true);
    } finally {
      if (previous === undefined) delete process.env.CAT_CAFE_WORKSPACE_ROOT;
      else process.env.CAT_CAFE_WORKSPACE_ROOT = previous;
    }
  });
});
