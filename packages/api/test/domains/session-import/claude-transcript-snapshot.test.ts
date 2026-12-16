import assert from 'node:assert/strict';
import { mkdir, mkdtemp, open, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { type CatConfig, createCatId } from '@cat-cafe/shared';
import {
  captureDeclaredHistoryFile,
  nativeHistoryImportIssue,
  prepareDeclaredHistoryImport,
  publishAgentHistorySnapshot,
} from '../../../src/domains/plugin/declared/agent-adapter/history/declared-history-snapshot.js';

test('Windows native history reports the declared account and MCP requirements before creating a thread', () => {
  const policy = { home: { directory: 'fixture' }, accountType: 'api_key', requiresMcpDisabled: true } as const;
  const managed = { configurationSource: 'managed_account', mcpSupport: false } as const;
  const native = { configurationSource: 'native_tool', mcpSupport: true } as const;
  assert.match(nativeHistoryImportIssue(policy, native, undefined) ?? '', /API Key.*MCP/);
  assert.match(nativeHistoryImportIssue(policy, managed, 'oauth') ?? '', /API Key/);
  assert.match(nativeHistoryImportIssue(policy, { ...managed, mcpSupport: true }, 'api_key') ?? '', /MCP/);
  assert.equal(nativeHistoryImportIssue(policy, managed, 'api_key'), undefined);
  assert.equal(
    nativeHistoryImportIssue({ home: policy.home, accountType: 'oauth' }, { ...managed, mcpSupport: true }, 'oauth'),
    undefined,
  );
});

test('a staged native history file requires the same admitted member and managed account', async (t) => {
  const cwd = await mkdtemp(join(tmpdir(), 'native-history-binding-'));
  const environment = 'AGENT_FIXTURE_HISTORY_ROOT';
  const previous = process.env[environment];
  process.env[environment] = cwd;
  t.after(async () => {
    if (previous === undefined) delete process.env[environment];
    else process.env[environment] = previous;
    await rm(cwd, { recursive: true, force: true });
  });
  const role = { id: createCatId('history-import'), clientId: 'anthropic', carrier: 'sdk' } as CatConfig;
  const boundary = {
    v: 1,
    clientId: 'anthropic',
    carrier: 'sdk',
    implementationKey: 'plugin:catalog.history/adapter',
    implementationGeneration: 'fixture',
    accountRef: null,
    workspaceRoot: cwd,
    projectRoot: cwd,
  } as const;
  const binding = {
    catConfig: role,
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
  await writeFile(join(cwd, 'session.jsonl'), '{"fixture":true}\n');
  const source = await captureDeclaredHistoryFile(
    metadata,
    'session.jsonl',
    {
      id: 'adapter',
      clientId: 'anthropic',
      carriers: ['sdk'],
      operations: ['describe', 'detect', 'openSession', 'startTurn', 'cancel', 'release', 'inspectLocalSession'],
      nativeHistorySnapshot: { home: { directory: 'fixture', overrideEnv: environment }, accountType: 'api_key' },
      legacyAccountProfiles: { api_key: { directory: 'fixture', key: ['role', 'durableSession'] } },
    },
    boundary.implementationKey,
    role.id,
    async () => {},
  );
  assert.equal(await prepareDeclaredHistoryImport(binding, metadata, () => undefined), boundary);
  await assert.rejects(
    prepareDeclaredHistoryImport(binding, source, () => undefined),
    /no admitted execution scope/,
  );
});

test(
  'Native history import honours a real Windows write handle and atomically preserves both files',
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
      await assert.rejects(publishAgentHistorySnapshot(source, destination, stillCurrent, 'appended'), {
        code: 'ENOENT',
      });
      assert.deepEqual(await readdir(targetRoot), [], 'ready history must never be recreated from its older source');
      const writer = await open(source, 'r+');
      try {
        await assert.rejects(publishAgentHistorySnapshot(source, destination, stillCurrent), {
          code: 'SESSION_ACTIVE_WRITER',
        });
        assert.deepEqual(await readdir(targetRoot), []);
      } finally {
        await writer.close();
      }
      await assert.rejects(
        publishAgentHistorySnapshot(source, destination, async () => {
          throw new Error('selected role changed');
        }),
        /selected role changed/,
      );
      assert.deepEqual(await readdir(targetRoot), []);

      await publishAgentHistorySnapshot(source, destination, stillCurrent);
      assert.equal(await readFile(destination, 'utf8'), original);
      await publishAgentHistorySnapshot(source, destination, stillCurrent, 'exact');
      await writeFile(destination, '{"synthetic":"new V2 turn"}\n', { flag: 'a' });
      await assert.rejects(publishAgentHistorySnapshot(source, destination, stillCurrent), { code: 'EEXIST' });
      await assert.rejects(
        publishAgentHistorySnapshot(source, destination, stillCurrent, 'exact'),
        /does not match the authorized snapshot/,
      );
      await publishAgentHistorySnapshot(source, destination, stillCurrent, 'appended');
      assert.equal(await readFile(source, 'utf8'), original);
      assert.equal(await readFile(destination, 'utf8'), original + '{"synthetic":"new V2 turn"}\n');
      await writeFile(destination, original.replace('old', 'new'));
      await assert.rejects(
        publishAgentHistorySnapshot(source, destination, stillCurrent, 'appended'),
        /does not match the authorized snapshot/,
      );
      assert.deepEqual(await readdir(targetRoot), ['session.jsonl']);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
