import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { test } from 'node:test';
import {
  inspectAcpLocalSession,
  readAcpLocalSessions,
} from '../../dist/domains/cats/services/session/import/AcpLocalSessionReader.js';
import { confirmProviderRetired } from '../../dist/domains/plugin/declared/agent-adapter-native/agent-adapter-platform-process.js';

test('ACP session inspection matches the requested ID and authorized workspace across pages', async (t) => {
  const cwd = resolve('selected-workspace');
  const observed = [];
  const client = {
    async listNativeSessions({ cwd: requested, cursor }, signal) {
      assert.equal(requested, cwd);
      assert.equal(signal, t.signal);
      observed.push(cursor);
      return cursor
        ? { sessions: [{ sessionId: 'expected-id', cwd, title: 'provider metadata' }] }
        : {
            sessions: [{ sessionId: 'expected-id', cwd: resolve('other-workspace') }],
            nextCursor: 'second-page',
          };
    },
  };
  for (const clientId of ['google', 'acp']) {
    const metadata = await inspectAcpLocalSession(client, cwd, clientId, 'expected-id', t.signal);
    assert.deepEqual(metadata, {
      clientId,
      sessionId: 'expected-id',
      projectPath: cwd,
      firstPrompt: '',
      turnCount: null,
      lastActivityAt: 0,
    });
  }
  assert.deepEqual(observed, [undefined, 'second-page', undefined, 'second-page']);
  await assert.rejects(inspectAcpLocalSession(client, cwd, 'acp', 'missing-id', t.signal), /session is unavailable/);
});

test(
  'Windows ACP inventory matches only the rooted drive spelling of its authorized workspace',
  {
    skip: process.platform !== 'win32',
  },
  async (t) => {
    const cwd = resolve('selected AGY workspace');
    const rootedDrive = '/' + cwd.replaceAll('\\', '/');
    const client = {
      async listNativeSessions() {
        return {
          sessions: [
            { sessionId: 'foreign-id', cwd: rootedDrive + '-other' },
            { sessionId: 'traversal-id', cwd: rootedDrive + '/foreign/..' },
            { sessionId: 'uri-id', cwd: 'file://' + rootedDrive },
            { sessionId: 'expected-id', cwd: rootedDrive },
            { sessionId: 'normalizable-id', cwd: rootedDrive + '/./' },
          ],
        };
      },
    };
    const listing = await readAcpLocalSessions(client, cwd, 10, t.signal);
    assert.deepEqual(
      listing.sessions.map(({ sessionId, projectPath }) => [sessionId, projectPath]),
      [
        ['expected-id', cwd],
        ['normalizable-id', cwd],
      ],
    );
    for (const foreign of ['foreign-id', 'traversal-id', 'uri-id']) {
      await assert.rejects(inspectAcpLocalSession(client, cwd, 'google', foreign, t.signal), /session is unavailable/);
    }
    const inspected = await inspectAcpLocalSession(client, cwd, 'google', 'expected-id', t.signal);
    assert.equal(inspected.clientId, 'google');
    assert.equal(inspected.projectPath, cwd);
  },
);

test('provider retirement succeeds only after the process owner reports absent', async () => {
  const evidence = ['present', 'absent'];
  await confirmProviderRetired(
    {
      async close() {
        return { verdict: evidence.shift() };
      },
    },
    'fixture',
    2_000,
  );
  assert.deepEqual(evidence, []);
});

test('provider retirement fails closed when process owner evidence is unavailable', async () => {
  await assert.rejects(
    confirmProviderRetired({ close: () => new Promise(() => {}) }, 'fixture', 5),
    /provider Job exit is unconfirmed/,
  );
});

test('provider retirement times out while polling without leaving a rejection or another poll', async () => {
  let closeAttempts = 0;
  await assert.rejects(
    confirmProviderRetired({ close: async () => (++closeAttempts, { verdict: 'present' }) }, 'fixture', 5),
    /provider Job exit is unconfirmed/,
  );
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(closeAttempts, 1);
});
