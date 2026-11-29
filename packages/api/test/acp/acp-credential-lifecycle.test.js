import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { after, test } from 'node:test';
import { fileURLToPath } from 'node:url';

const dir = mkdtempSync(join(tmpdir(), 'acp-credential-lifecycle-'));
process.env.CAT_CAFE_MCP_CREDS_DIR = dir;
const { AcpAgentService } = await import('../../dist/domains/cats/services/agents/providers/acp/AcpAgentService.js');
const { ActiveSessionCache } = await import(
  '../../dist/domains/cats/services/agents/providers/acp/active-session-cache.js'
);
after(() => {
  delete process.env.CAT_CAFE_MCP_CREDS_DIR;
  rmSync(dir, { recursive: true, force: true });
});

const read = (path) => JSON.parse(readFileSync(path, 'utf8'));
const pathFrom = (servers) => servers[0]?.env.find((entry) => entry.name === 'CAT_CAFE_CREDENTIAL_FILE')?.value;
const filesFor = (threadId) => readdirSync(dir).filter((name) => name.startsWith(`${threadId}_`));
async function drain(stream) {
  const messages = [];
  for await (const message of stream) messages.push(message);
  return messages;
}

function fixture(threadId) {
  const cache = new ActiveSessionCache();
  const client = {
    cached: true,
    newSessions: [],
    loads: [],
    prompts: [],
    nextId: `${threadId}-old`,
    getReusableSession(id, cwd, servers) {
      return client.cached ? cache.get(id, cwd, servers, true) : undefined;
    },
    async newSession(cwd, servers) {
      client.newSessions.push(servers);
      if (client.failNew) throw new Error('injected session creation failure');
      return cache.remember({ sessionId: client.nextId }, cwd, servers);
    },
    async loadSession(id, cwd, servers) {
      client.loads.push(servers);
      await client.onLoad?.(servers);
      return cache.remember({ sessionId: id }, cwd, servers);
    },
    async *promptStream(id) {
      client.prompts.push(id);
      if (client.emptyResume && id === `${threadId}-old`) return;
      yield { sessionId: id, update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } } };
    },
    async setSessionConfigOption() {},
    cancelSession() {},
    onCapacity() {},
    offCapacity() {},
    clearRecentCapacitySignal() {},
    recentCapacitySignal: null,
  };
  const poolKey = { projectPath: '/tmp', providerProfile: 'test' };
  const adapter = new AcpAgentService({
    catId: 'kimi',
    pool: {
      async acquire() {
        return { client, poolKey, release() {} };
      },
      rememberSession() {},
    },
    poolKey,
    projectRoot: '/tmp',
    providerName: 'kimi',
    modelName: 'kimi-acp',
    mcpServers: [
      {
        name: 'cat-cafe-collab',
        command: process.execPath,
        args: [fileURLToPath(new URL('../../../mcp-server/dist/collab.js', import.meta.url))],
        env: [],
      },
    ],
  });
  const invoke = (invocationId, options = {}) =>
    drain(
      adapter.invoke('hello', {
        ...options,
        callbackEnv: {
          CAT_CAFE_API_URL: 'http://127.0.0.1:1',
          CAT_CAFE_THREAD_ID: threadId,
          CAT_CAFE_CAT_ID: 'kimi',
          CAT_CAFE_INVOCATION_ID: invocationId,
          CAT_CAFE_CALLBACK_TOKEN: `${invocationId}-token`,
        },
      }),
    );
  return { client, invoke };
}

function failTempWrites(t, prefix) {
  const original = fsPromises.writeFile;
  const mock = t.mock.method(fsPromises, 'writeFile', async (path, ...args) => {
    if (String(path).startsWith(prefix)) throw new Error('injected publication failure');
    return original(path, ...args);
  });
  syncBuiltinESMExports();
  return () => {
    mock.mock.restore();
    syncBuiltinESMExports();
  };
}

test('live cache refresh failure sends no load, replacement session or second prompt', async (t) => {
  const { client, invoke } = fixture('cache-failure');
  await invoke('old');
  const path = pathFrom(client.newSessions[0]);
  const restore = failTempWrites(t, `${path}.`);
  try {
    const messages = await invoke('new', { sessionId: client.nextId });
    assert.equal(client.loads.length, 0);
    assert.equal(client.newSessions.length, 1);
    assert.equal(client.prompts.length, 1);
    assert.equal(read(path).invocationId, 'old');
    assert.ok(messages.some((message) => message.type === 'error'));
  } finally {
    restore();
  }
});

test('wire load sees isolated current credentials while the old process keeps its own file', async () => {
  const { client, invoke } = fixture('wire-success');
  await invoke('old');
  const oldPath = pathFrom(client.newSessions[0]);
  client.cached = false;
  let loadedPath;
  client.onLoad = async (servers) => {
    loadedPath = pathFrom(servers);
    assert.notEqual(loadedPath, oldPath);
    assert.equal(read(loadedPath).invocationId, 'new');
    assert.equal(read(oldPath).invocationId, 'old');
  };
  await invoke('new', { sessionId: client.nextId });
  client.cached = true;
  await invoke('later', { sessionId: client.nextId });
  assert.equal(client.loads.length, 1);
  assert.equal(read(loadedPath).invocationId, 'later');
  assert.equal(read(oldPath).invocationId, 'old');
});

test('failed wire load releases its file before fresh fallback and never refreshes the old file', async () => {
  const { client, invoke } = fixture('wire-failure');
  await invoke('old');
  const oldPath = pathFrom(client.newSessions[0]);
  client.cached = false;
  client.nextId = 'wire-failure-new';
  let failedPath;
  client.onLoad = async (servers) => {
    failedPath = pathFrom(servers);
    assert.notEqual(failedPath, oldPath);
    assert.equal(read(failedPath).invocationId, 'new');
    assert.equal(read(oldPath).invocationId, 'old');
    throw new Error('injected load failure');
  };
  const newSession = client.newSession;
  client.newSession = async (...args) => {
    assert.throws(() => readFileSync(failedPath), { code: 'ENOENT' });
    return newSession(...args);
  };
  await invoke('new', { sessionId: 'wire-failure-old' });
  assert.equal(read(oldPath).invocationId, 'old');
  assert.equal(read(pathFrom(client.newSessions[1])).invocationId, 'new');
});

test('wire publication failure starts neither a load nor a fallback', async (t) => {
  const { client, invoke } = fixture('wire-publication-failure');
  await invoke('old');
  const oldPath = pathFrom(client.newSessions[0]);
  client.cached = false;
  const restore = failTempWrites(t, join(dir, 'wire-publication-failure_'));
  try {
    await invoke('new', { sessionId: client.nextId });
    assert.equal(client.loads.length, 0);
    assert.equal(client.newSessions.length, 1);
    assert.equal(client.prompts.length, 1);
    assert.equal(read(oldPath).invocationId, 'old');
  } finally {
    restore();
  }
});

test('stop after fresh publication removes the unbound file', async (t) => {
  const { client, invoke } = fixture('fresh-stop');
  const controller = new AbortController();
  const original = fsPromises.rename;
  const mock = t.mock.method(fsPromises, 'rename', async (...args) => {
    await original(...args);
    controller.abort();
  });
  syncBuiltinESMExports();
  try {
    await invoke('new', { signal: controller.signal });
    assert.equal(client.newSessions.length, 0);
    assert.deepEqual(filesFor('fresh-stop'), []);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});

test('newSession failure releases the prepared file', async () => {
  const { client, invoke } = fixture('fresh-failure');
  client.failNew = true;
  await invoke('new');
  assert.equal(client.prompts.length, 0);
  assert.deepEqual(filesFor('fresh-failure'), []);
});

test('stop during replacement publication removes only the replacement file', async (t) => {
  const { client, invoke } = fixture('replacement-stop');
  await invoke('old');
  const oldPath = pathFrom(client.newSessions[0]);
  client.emptyResume = true;
  client.nextId = 'replacement-stop-new';
  const controller = new AbortController();
  const original = fsPromises.rename;
  const mock = t.mock.method(fsPromises, 'rename', async (source, destination) => {
    await original(source, destination);
    if (destination !== oldPath) controller.abort();
  });
  syncBuiltinESMExports();
  try {
    await invoke('new', { sessionId: 'replacement-stop-old', signal: controller.signal });
    assert.equal(client.newSessions.length, 1);
    assert.equal(read(oldPath).invocationId, 'new');
    assert.deepEqual(filesFor('replacement-stop'), [basename(oldPath)]);
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});

test('stop during ordinary live-cache refresh keeps the previously bound credential', async (t) => {
  const { client, invoke } = fixture('cache-staged-stop');
  await invoke('old');
  const oldPath = pathFrom(client.newSessions[0]);
  const controller = new AbortController();
  const original = fsPromises.writeFile;
  const mock = t.mock.method(fsPromises, 'writeFile', async (target, ...args) => {
    const result = await original(target, ...args);
    if (String(target).startsWith(`${oldPath}.`)) controller.abort();
    return result;
  });
  syncBuiltinESMExports();
  try {
    const events = await invoke('new', { sessionId: client.nextId, signal: controller.signal });
    assert.equal(controller.signal.aborted, true);
    assert.equal(client.loads.length, 0, 'this exercises a validated live cache hit');
    assert.equal(client.prompts.length, 1, 'stop prevents a second prompt');
    assert.ok(events.some((event) => event.type === 'error'));
    assert.equal(read(oldPath).invocationId, 'old', 'stopped publication must preserve the previous credential');
  } finally {
    mock.mock.restore();
    syncBuiltinESMExports();
  }
});

for (const fails of [false, true]) {
  test(`stop during ordinary live cache rename waits for its result; failure=${fails}`, async (t) => {
    const { client, invoke } = fixture(`cache-rename-stop-${fails}`);
    await invoke('old');
    const oldPath = pathFrom(client.newSessions[0]);
    {
      const controller = new AbortController();
      const originalRename = fsPromises.rename;
      const rename = t.mock.method(fsPromises, 'rename', async (source, destination) => {
        if (destination === oldPath) {
          controller.abort();
          await new Promise((resolve) => setImmediate(resolve));
          if (fails) throw new Error('injected in-flight refresh failure');
        }
        return originalRename(source, destination);
      });
      syncBuiltinESMExports();
      try {
        await invoke('new', { sessionId: client.nextId, signal: controller.signal });
        assert.equal(controller.signal.aborted, true);
        assert.equal(client.prompts.length, 1);
        assert.equal(client.loads.length, 0);
        assert.equal(read(oldPath).invocationId, fails ? 'old' : 'new');
        assert.deepEqual(
          readdirSync(dir).filter((name) => name.startsWith(`${basename(oldPath)}.`)),
          [],
        );
      } finally {
        rename.mock.restore();
        syncBuiltinESMExports();
      }
    }
  });
}
