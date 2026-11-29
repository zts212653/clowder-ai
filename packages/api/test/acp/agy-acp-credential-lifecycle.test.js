import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { basename } from 'node:path';
import { afterEach, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { cleanupAgyAcpFixtures, createAgyAcpFixture } from '../helpers/agy-acp-fixture.js';
import { directMcpContract } from '../helpers/direct-mcp-contract.js';

afterEach(cleanupAgyAcpFixtures);
const read = (path) => JSON.parse(readFileSync(path, 'utf8'));
const pathFrom = (servers) => directMcpContract(servers[0]).launchEnv.CAT_CAFE_CREDENTIAL_FILE;
const registration = {
  name: 'cat-cafe-memory',
  command: process.execPath,
  args: [fileURLToPath(new URL('../../../mcp-server/dist/memory.js', import.meta.url))],
  env: [],
};

async function withCredentials(f, run) {
  const previous = process.env.CAT_CAFE_MCP_CREDS_DIR;
  process.env.CAT_CAFE_MCP_CREDS_DIR = f.home;
  const callbackEnv = {
    CAT_CAFE_API_URL: 'http://127.0.0.1:3102',
    CAT_CAFE_THREAD_ID: 'agy-credential-lifecycle',
    CAT_CAFE_CAT_ID: 'gemini-argon',
    CAT_CAFE_INVOCATION_ID: 'first',
    CAT_CAFE_CALLBACK_TOKEN: 'synthetic-first',
  };
  try {
    const first = await Array.fromAsync(f.service.invoke('first', { ...f.options, callbackEnv }));
    assert.equal(
      first.some((event) => event.type === 'error'),
      false,
    );
    const oldPath = pathFrom(f.calls.find(([kind]) => kind === 'new')[2]);
    const binding = first.find((event) => event.nativeSessionBinding).nativeSessionBinding;
    const resume = (invocationId = 'second', extra = {}) =>
      Array.fromAsync(
        f.service.invoke(invocationId, {
          ...f.options,
          sessionId: 'acp-original',
          nativeSessionBinding: binding,
          ...extra,
          callbackEnv: {
            ...callbackEnv,
            CAT_CAFE_INVOCATION_ID: invocationId,
            CAT_CAFE_CALLBACK_TOKEN: `synthetic-${invocationId}`,
          },
        }),
      );
    await run({ oldPath, resume });
  } finally {
    if (previous === undefined) delete process.env.CAT_CAFE_MCP_CREDS_DIR;
    else process.env.CAT_CAFE_MCP_CREDS_DIR = previous;
  }
}

for (const sameHost of [true, false]) {
  test(`AGY failed resume leaves old authority intact; same carrier=${sameHost}`, async () => {
    let oldPath;
    let offeredPath;
    let during;
    const f = createAgyAcpFixture({
      reusedSessionHost: sameHost,
      resumeFails: true,
      mcpServers: [registration],
      onResume: (args) => {
        offeredPath = pathFrom(args[2]);
        during = read(oldPath).invocationId;
      },
    });
    await withCredentials(f, async (context) => {
      oldPath = context.oldPath;
      const events = await context.resume();
      assert.equal(f.calls.filter(([kind]) => kind === 'resume').length, 1);
      assert.equal(f.calls.filter(([kind]) => kind === 'prompt').length, 1);
      assert.ok(events.some((event) => event.type === 'error'));
      assert.deepEqual([during, read(oldPath).invocationId], ['first', 'first']);
      if (sameHost) assert.equal(offeredPath, oldPath);
      else {
        assert.notEqual(offeredPath, oldPath);
        assert.throws(() => readFileSync(offeredPath), { code: 'ENOENT' });
      }
    });
  });
}

test('cold AGY resume uses a new file, then a confirmed owner refreshes only that file', async () => {
  const seen = [];
  const f = createAgyAcpFixture({
    reusedSessionHost: false,
    mcpServers: [registration],
    onResume: (args) => {
      const path = pathFrom(args[2]);
      seen.push({ path, atResume: read(path).invocationId });
    },
  });
  await withCredentials(f, async ({ oldPath, resume }) => {
    const second = await resume();
    assert.equal(
      second.some((event) => event.type === 'error'),
      false,
    );
    const freshPath = seen[0].path;
    assert.notEqual(freshPath, oldPath);
    assert.equal(seen[0].atResume, 'second', 'a cold carrier must receive complete current credentials');
    assert.equal(read(oldPath).invocationId, 'first');
    assert.equal(read(freshPath).invocationId, 'second');
    f.pool.reusedSessionHost = true;
    const third = await resume('third');
    assert.equal(
      third.some((event) => event.type === 'error'),
      false,
    );
    assert.equal(seen[1].path, freshPath);
    assert.equal(seen[1].atResume, 'second', 'confirmed-host rotation waits for acknowledgement');
    assert.equal(read(freshPath).invocationId, 'third');
    assert.equal(read(oldPath).invocationId, 'first');
    assert.equal(f.calls.filter(([kind]) => kind === 'prompt').length, 3);
  });
});

test('stop during AGY confirmed-host resume does not refresh or send a second prompt', async () => {
  const controller = new AbortController();
  const f = createAgyAcpFixture({ mcpServers: [registration], onResume: () => controller.abort() });
  await withCredentials(f, async ({ oldPath, resume }) => {
    await resume('second', { signal: controller.signal });
    assert.equal(f.calls.filter(([kind]) => kind === 'resume').length, 1);
    assert.equal(f.calls.filter(([kind]) => kind === 'prompt').length, 1);
    assert.equal(read(oldPath).invocationId, 'first');
  });
});

test('failed refresh after confirmed AGY resume keeps old bytes and sends no second prompt', async (t) => {
  const f = createAgyAcpFixture({ mcpServers: [registration] });
  await withCredentials(f, async ({ oldPath, resume }) => {
    const original = fsPromises.writeFile;
    const mock = t.mock.method(fsPromises, 'writeFile', async (path, ...args) => {
      if (String(path).startsWith(`${oldPath}.`)) throw new Error('injected AGY publication failure');
      return original(path, ...args);
    });
    syncBuiltinESMExports();
    try {
      const events = await resume();
      assert.equal(f.calls.filter(([kind]) => kind === 'resume').length, 1, 'acknowledge ownership before rotating');
      assert.equal(f.calls.filter(([kind]) => kind === 'prompt').length, 1);
      assert.ok(events.some((event) => event.type === 'error' && /credential refresh failed/.test(event.error)));
      assert.equal(read(oldPath).invocationId, 'first');
    } finally {
      mock.mock.restore();
      syncBuiltinESMExports();
    }
  });
});

test('AGY wrong-session response cannot refresh the original file', async () => {
  const f = createAgyAcpFixture({ mcpServers: [registration], replacement: true });
  await withCredentials(f, async ({ oldPath, resume }) => {
    const events = await resume();
    assert.ok(events.some((event) => event.type === 'error'));
    assert.equal(f.calls.filter(([kind]) => kind === 'prompt').length, 1);
    assert.equal(read(oldPath).invocationId, 'first');
  });
});

test('stop during cold AGY publication removes its new file and preserves the old owner', async (t) => {
  const f = createAgyAcpFixture({ mcpServers: [registration], reusedSessionHost: false });
  await withCredentials(f, async ({ oldPath, resume }) => {
    const controller = new AbortController();
    const original = fsPromises.rename;
    const mock = t.mock.method(fsPromises, 'rename', async (source, destination) => {
      await original(source, destination);
      if (destination !== oldPath) controller.abort();
    });
    syncBuiltinESMExports();
    try {
      await resume('second', { signal: controller.signal });
      assert.equal(f.calls.filter(([kind]) => kind === 'resume').length, 0);
      assert.equal(f.calls.filter(([kind]) => kind === 'prompt').length, 1);
      assert.equal(read(oldPath).invocationId, 'first');
      assert.deepEqual(readdirSync(f.home), [basename(oldPath)]);
    } finally {
      mock.mock.restore();
      syncBuiltinESMExports();
    }
  });
});

test("AGY profiles with coincident provider session ids cannot refresh each other's MCP file", async () => {
  const firstProfile = createAgyAcpFixture({ mcpServers: [registration] });
  const secondProfile = createAgyAcpFixture({ mcpServers: [registration] });
  await withCredentials(firstProfile, async (first) => {
    await withCredentials(secondProfile, async (second) => {
      assert.notEqual(first.oldPath, second.oldPath);
      const events = await first.resume();
      assert.equal(
        events.some((event) => event.type === 'error'),
        false,
      );
      assert.equal(read(first.oldPath).invocationId, 'second', 'only the resumed profile receives this turn');
      assert.equal(read(second.oldPath).invocationId, 'first', 'the other profile must retain its own authority');
    });
  });
});

test('stop during confirmed-host refresh keeps old file and sends no second prompt', async (t) => {
  const f = createAgyAcpFixture({ mcpServers: [registration], reusedSessionHost: true });
  await withCredentials(f, async ({ oldPath, resume }) => {
    const controller = new AbortController();
    const original = fsPromises.writeFile;
    const mock = t.mock.method(fsPromises, 'writeFile', async (target, ...args) => {
      const result = await original(target, ...args);
      if (String(target).startsWith(`${oldPath}.`)) controller.abort();
      return result;
    });
    syncBuiltinESMExports();
    try {
      const events = await resume('second', { signal: controller.signal });
      assert.equal(controller.signal.aborted, true, 'stop fired inside credential publication');
      assert.equal(f.calls.filter(([kind]) => kind === 'resume').length, 1, 'same-host resume acknowledged');
      assert.equal(f.calls.filter(([kind]) => kind === 'prompt').length, 1, 'stopped turn sends no second prompt');
      assert.ok(
        events.some((event) => event.type === 'error'),
        'stop ends the turn',
      );
      assert.equal(read(oldPath).invocationId, 'first', 'stop must retain the prior session credential');
    } finally {
      mock.mock.restore();
      syncBuiltinESMExports();
    }
  });
});

for (const fails of [false, true]) {
  test(`stop during confirmed AGY host rename waits for its result; failure=${fails}`, async (t) => {
    const f = createAgyAcpFixture({ mcpServers: [registration], reusedSessionHost: true });
    await withCredentials(f, async ({ oldPath, resume }) => {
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
        await resume('second', { signal: controller.signal });
        assert.equal(controller.signal.aborted, true);
        assert.equal(f.calls.filter(([kind]) => kind === 'prompt').length, 1);
        assert.equal(read(oldPath).invocationId, fails ? 'first' : 'second');
        assert.deepEqual(
          readdirSync(f.home).filter((name) => name.startsWith(`${basename(oldPath)}.`)),
          [],
        );
      } finally {
        rename.mock.restore();
        syncBuiltinESMExports();
      }
    });
  });
}
