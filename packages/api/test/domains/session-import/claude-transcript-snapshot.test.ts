import assert from 'node:assert/strict';
import { mkdir, mkdtemp, open, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { type CatConfig, createCatId } from '@cat-cafe/shared';
import {
  prepareClaudeV2LocalImport,
  publishClaudeV2Snapshot,
} from '../../../src/domains/plugin/declared/agent-adapter-native/claude/agent-adapter-claude-v2-import.js';

test('native Claude history import requires the same registered scope for implicit and explicit SDK roles', async () => {
  const cwd = process.cwd();
  const role = { id: createCatId('implicit-claude-import'), clientId: 'anthropic', carrier: 'sdk' } as CatConfig;
  const boundary = {
    v: 1,
    clientId: 'anthropic',
    carrier: 'sdk',
    implementationKey: 'plugin:official.agent-claude-code/claude-sdk',
    implementationGeneration: 'fixture',
    accountRef: null,
    workspaceRoot: cwd,
    projectRoot: cwd,
  } as const;
  const binding = {
    hostExecutionBoundary: boundary,
    workspace: { usesDefaultWorkspace: false },
    projectRoot: cwd,
    resolvedAccount: null,
  };
  const metadata = {
    sessionId: '6bc154f6-d6ed-4ad9-9dbe-3a5fc96712ee',
    clientId: 'anthropic',
    firstPrompt: 'Fixture',
    projectPath: cwd,
    lastActivityAt: 0,
    turnCount: 1,
  } as const;

  for (const agentProvider of [
    undefined,
    'plugin:local.agent-claude-code-sdk-candidate/claude-sdk',
    'plugin:official.agent-claude-code/claude-sdk',
  ]) {
    await assert.rejects(
      prepareClaudeV2LocalImport({ ...binding, catConfig: { ...role, agentProvider } }, metadata, () => undefined),
      /Claude import has no admitted execution scope/,
    );
  }
  for (const agentProvider of [null, 'plugin:official.agent-claude-code/claude-code']) {
    assert.equal(
      await prepareClaudeV2LocalImport(
        { ...binding, catConfig: { ...role, agentProvider } },
        metadata,
        () => undefined,
      ),
      boundary,
    );
  }
});

test(
  'Claude import honours a real Windows write handle and atomically preserves both files',
  {
    skip: process.platform !== 'win32',
  },
  async () => {
    const root = await mkdtemp(join(tmpdir(), 'f322-claude-copy-'));
    try {
      const source = join(root, "源文件-只读'.jsonl");
      const targetRoot = join(root, 'private');
      const destination = join(targetRoot, 'session.jsonl');
      const original = '{"synthetic":"old prompt and reply"}\n';
      await mkdir(targetRoot);
      await writeFile(source, original);
      const stillCurrent = async () => {};
      await assert.rejects(publishClaudeV2Snapshot(source, destination, stillCurrent, 'appended'), { code: 'ENOENT' });
      assert.deepEqual(await readdir(targetRoot), [], 'ready history must never be recreated from its older source');
      const writer = await open(source, 'r+');
      try {
        await assert.rejects(publishClaudeV2Snapshot(source, destination, stillCurrent), {
          code: 'SESSION_ACTIVE_WRITER',
        });
        assert.deepEqual(await readdir(targetRoot), []);
      } finally {
        await writer.close();
      }
      await assert.rejects(
        publishClaudeV2Snapshot(source, destination, async () => {
          throw new Error('selected role changed');
        }),
        /selected role changed/,
      );
      assert.deepEqual(await readdir(targetRoot), []);

      await publishClaudeV2Snapshot(source, destination, stillCurrent);
      assert.equal(await readFile(destination, 'utf8'), original);
      await publishClaudeV2Snapshot(source, destination, stillCurrent, 'exact');
      await writeFile(destination, '{"synthetic":"new V2 turn"}\n', { flag: 'a' });
      await assert.rejects(publishClaudeV2Snapshot(source, destination, stillCurrent), { code: 'EEXIST' });
      await assert.rejects(
        publishClaudeV2Snapshot(source, destination, stillCurrent, 'exact'),
        /does not match the authorized snapshot/,
      );
      await publishClaudeV2Snapshot(source, destination, stillCurrent, 'appended');
      assert.equal(await readFile(source, 'utf8'), original);
      assert.equal(await readFile(destination, 'utf8'), original + '{"synthetic":"new V2 turn"}\n');
      await writeFile(destination, original.replace('old', 'new'));
      await assert.rejects(
        publishClaudeV2Snapshot(source, destination, stillCurrent, 'appended'),
        /does not match the authorized snapshot/,
      );
      assert.deepEqual(await readdir(targetRoot), ['session.jsonl']);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
