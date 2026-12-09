import assert from 'node:assert/strict';
import { mkdir, realpath, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { test } from 'node:test';
import { agentAdapterDeclaration } from '@clowder-ai/agent-contract';
import { setupBundledKimiMember } from '../../helpers/bundled-kimi-member-fixture.js';

const nativeId = (suffix) => `session_60027e6e-69d2-4732-a5a5-${String(suffix).padStart(12, '0')}`;

test('the paired Kimi archive lists scoped native history through its verified declaration', async (t) => {
  const { service, projectRoot } = await setupBundledKimiMember(t);
  const physicalRoot = await realpath(projectRoot);
  const home = join(physicalRoot, 'fixture-native-home');
  const cwd = join(physicalRoot, 'workspace');
  const foreign = join(physicalRoot, 'foreign');
  const previous = process.env.KIMI_CODE_HOME;
  process.env.KIMI_CODE_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.KIMI_CODE_HOME;
    else process.env.KIMI_CODE_HOME = previous;
  });
  const parent = join(home, 'sessions');
  await Promise.all([parent, cwd, foreign].map((path) => mkdir(path, { recursive: true })));
  const rows = [];

  async function session(suffix, options = {}) {
    const id = nativeId(suffix);
    const directory = join(options.location ?? parent, id);
    const wireDir = join(directory, 'agents', 'main');
    await mkdir(wireDir, { recursive: true });
    await writeFile(
      join(directory, 'state.json'),
      JSON.stringify({
        id,
        cwd: options.cwd ?? cwd,
        updatedAt: options.updatedAt ?? suffix,
        archived: options.archived ?? false,
        lastPrompt: 'Recent question',
      }),
    );
    const wire = [
      { type: 'turn.prompt', input: null },
      { type: 'turn.prompt', input: [{ type: 'text', text: 1234 }] },
      { type: 'assistant.message', input: [{ type: 'text', text: 'private assistant response' }] },
      {
        type: 'turn.prompt',
        input: [
          { type: 'text', text: 'Initial question' },
          { type: 'image', text: 'private attachment bytes' },
          { type: 'text', text: 'Authorization: Bearer unmistakable-private-token' },
        ],
      },
    ]
      .map((item) => JSON.stringify(item))
      .join('\n');
    const preamble = JSON.stringify({ type: 'assistant.message', padding: 'x'.repeat(1024) }) + '\n';
    const overlong = 'x'.repeat(300 * 1024) + '\n';
    await writeFile(join(wireDir, 'wire.jsonl'), preamble.repeat(300) + overlong + wire + '\n' + overlong);
    rows.push({ sessionId: id, sessionDir: directory, workDir: options.indexWorkspace ?? cwd });
    return { id, directory };
  }

  const own = await session(1);
  const recent = await session(2);
  const archived = await session(3, { archived: true });
  const wrongState = await session(4, { cwd: foreign });
  const wrongIndex = await session(5, { indexWorkspace: foreign });
  const outOfScope = await session(6, { location: foreign });
  const escaped = join(parent, outOfScope.id);
  await symlink(outOfScope.directory, escaped, 'junction');
  // The most recent index entry for this ID names a link under the otherwise permitted session root.
  rows.push({ sessionId: outOfScope.id, sessionDir: escaped, workDir: cwd });
  const unrelated = JSON.stringify({ workDir: foreign, padding: 'x'.repeat(1024) }) + '\n';
  await writeFile(
    join(home, 'session_index.jsonl'),
    unrelated.repeat(4400) + rows.map((row) => JSON.stringify(row)).join('\n') + '\n{partial',
  );

  assert.equal(typeof service.listLocalSessions, 'function');
  assert.equal(typeof service.inspectLocalSession, 'function');
  const scope = { cwd, invocationId: 'declared-history', timeoutMs: 4_000 };
  const listed = await service.listLocalSessions({ ...scope, limit: 1 });
  assert.equal(listed.limited, true);
  assert.equal(listed.sessions.length, 1);
  assert.equal(listed.sessions[0].sessionId, recent.id);
  assert.match(listed.sessions[0].firstPrompt, /^Initial question\nAuthorization: Bearer \[TOKEN_REDACTED\]$/);
  const detail = await service.inspectLocalSession({ ...scope, sessionId: own.id });
  assert.equal(detail.projectPath, cwd);
  assert.equal(detail.clientId, 'kimi');
  assert.equal(detail.recentPrompt, 'Recent question');
  assert.equal(detail.turnCount, null);
  for (const { id } of [archived, wrongState, wrongIndex, outOfScope]) {
    await assert.rejects(service.inspectLocalSession({ ...scope, sessionId: id }), /unavailable/);
  }
  await assert.rejects(
    service.listLocalSessions({ ...scope, limit: 1, account: { syntheticNative: false } }),
    /unavailable/,
  );
});

test('Kimi native history matches the selected Windows workspace across path separator spellings', async (t) => {
  const { service, projectRoot } = await setupBundledKimiMember(t);
  const root = await realpath(projectRoot);
  const cwd = join(root, 'workspace');
  const otherCwd = join(root, 'other');
  const home = join(root, 'native-home');
  const id = nativeId(8);
  const directory = join(home, 'sessions', 'wd_workspace', id);
  const wireDirectory = join(directory, 'agents', 'main');
  await Promise.all([mkdir(cwd), mkdir(otherCwd), mkdir(wireDirectory, { recursive: true })]);
  const nativePath = (path) => (process.platform === 'win32' ? path.replaceAll('\\', '/') : path);
  await writeFile(
    join(home, 'session_index.jsonl'),
    JSON.stringify({ sessionId: id, sessionDir: nativePath(directory), workDir: nativePath(cwd) }),
  );
  await writeFile(
    join(directory, 'state.json'),
    JSON.stringify({ id, cwd: nativePath(cwd), updatedAt: 8, archived: false }),
  );
  await writeFile(
    join(wireDirectory, 'wire.jsonl'),
    JSON.stringify({ type: 'turn.prompt', input: [{ type: 'text', text: 'Native Kimi question' }] }),
  );
  const previous = process.env.KIMI_CODE_HOME;
  process.env.KIMI_CODE_HOME = home;
  t.after(() => {
    if (previous === undefined) delete process.env.KIMI_CODE_HOME;
    else process.env.KIMI_CODE_HOME = previous;
  });
  const scope = { cwd, invocationId: 'declared-history-native-path-spelling', timeoutMs: 4_000 };
  const { sessions } = await service.listLocalSessions({ ...scope, limit: 1 });
  assert.deepEqual(
    sessions.map(({ sessionId }) => sessionId),
    [id],
  );
  const detail = await service.inspectLocalSession({ ...scope, sessionId: id });
  assert.equal(detail.projectPath, cwd);
  assert.equal(detail.firstPrompt, 'Native Kimi question');
  assert.deepEqual((await service.listLocalSessions({ ...scope, cwd: otherCwd, limit: 1 })).sessions, []);
});

test('the declarative contract refuses traversal and history projections without an ID pattern', () => {
  const entry = {
    id: 'fixture',
    clientId: 'acp',
    carriers: ['acp'],
    operations: ['describe', 'detect', 'openSession', 'startTurn', 'cancel', 'release', 'listLocalSessions'],
    sessionIdPattern: '^thread_[a-z0-9]{1,24}$',
    localSessionHistory: {
      home: { directory: '.fixture' },
      index: { path: 'index.jsonl', id: 'session', directory: 'folder', workspace: 'root' },
      sessionsDirectory: 'sessions',
      state: { path: 'session.json', id: 'session', workspace: 'cwd', updatedAt: 'updated', archived: 'archived' },
      firstPrompt: {
        path: 'turns.jsonl',
        kind: 'role',
        value: 'user',
        blocks: 'content',
        blockKind: 'type',
        blockValue: 'text',
        text: 'body',
      },
    },
  };
  const parse = (adapter) => agentAdapterDeclaration.safeParse({ protocolVersion: 2, adapters: [adapter] });
  assert.equal(parse(entry).success, true);
  assert.equal(parse({ ...entry, sessionIdPattern: undefined }).success, false);
  assert.equal(
    parse({ ...entry, localSessionHistory: { ...entry.localSessionHistory, sessionsDirectory: '../external' } })
      .success,
    false,
  );
});
