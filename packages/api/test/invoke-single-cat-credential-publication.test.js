import './helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import fsPromises from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import Fastify from 'fastify';
import { CallbackAuthTurnExecutionLifecycle } from '../dist/domains/cats/services/agents/invocation/CallbackAuthTurnExecutionLifecycle.js';
import { InvocationRegistry } from '../dist/domains/cats/services/agents/invocation/InvocationRegistry.js';
import { invokeSingleCat } from '../dist/domains/cats/services/agents/invocation/invoke-single-cat.js';
import { writeSessionCredentialFile } from '../dist/domains/cats/services/agents/providers/session-credential-file.js';
import { InMemoryTurnExecutionStore } from '../dist/domains/cats/services/stores/memory/InMemoryTurnExecutionStore.js';
import { registerCallbackAuthHook } from '../dist/routes/callback-auth-prehandler.js';

test(
  'a stopped MCP cannot use credentials committed by an in-flight rename before provider teardown',
  { timeout: 15_000 },
  async (t) => {
    const directory = mkdtempSync(join(tmpdir(), 'callback-publication-'));
    const path = join(directory, 'old-mcp.json');
    writeFileSync(path, JSON.stringify({ invocationId: 'prior-turn', callbackToken: 'synthetic-old' }), {
      mode: 0o600,
    });
    const canonical = new InMemoryTurnExecutionStore();
    const registry = new InvocationRegistry({ turnExecutionStore: canonical });
    const lifecycle = new CallbackAuthTurnExecutionLifecycle(canonical, registry);
    const app = Fastify();
    registerCallbackAuthHook(app, registry);
    let callbacks = 0;
    app.get('/api/callbacks/probe', async () => {
      callbacks++;
      return { ok: true };
    });
    const url = await app.listen({ host: '127.0.0.1', port: 0 });
    const controller = new AbortController();
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    const renamed = Promise.withResolvers();
    const finish = Promise.withResolvers();
    const originalRename = fsPromises.rename;
    const rename = t.mock.method(fsPromises, 'rename', async (source, destination) => {
      if (destination !== path) return originalRename(source, destination);
      started.resolve();
      await release.promise;
      await originalRename(source, destination);
      renamed.resolve();
      await finish.promise;
    });
    syncBuiltinESMExports();
    let callbackEnv;
    let committed;
    const service = {
      cancellationMode: 'drain',
      async *invoke(_prompt, options) {
        callbackEnv = options.callbackEnv;
        committed = await writeSessionCredentialFile(callbackEnv, path, options.signal);
        options.signal.throwIfAborted();
        yield { type: 'done', catId: 'codex', timestamp: Date.now() };
      },
    };
    const pending = Array.fromAsync(
      invokeSingleCat(
        {
          registry,
          turnExecutionStore: lifecycle,
          apiUrl: url,
          threadStore: null,
          sessionManager: {
            get: async () => undefined,
            getOrCreate: async () => ({}),
            store: async () => {},
            delete: async () => {},
            resolveWorkingDirectory: () => directory,
          },
        },
        {
          catId: 'codex',
          service,
          prompt: 'resume the retained MCP',
          userId: 'user-1',
          threadId: 'credential-publication-stop',
          isLastCat: true,
          signal: controller.signal,
        },
      ),
    );
    const probe = async (credential) => {
      const response = await fetch(`${url}/api/callbacks/probe`, {
        headers: {
          'x-invocation-id': credential.invocationId,
          'x-callback-token': credential.callbackToken,
        },
      });
      await response.arrayBuffer();
      return response.status;
    };
    try {
      await started.promise;
      const current = {
        invocationId: callbackEnv.CAT_CAFE_INVOCATION_ID,
        callbackToken: callbackEnv.CAT_CAFE_CALLBACK_TOKEN,
      };
      assert.equal(await probe(current), 200, 'the current invocation was admitted before stop');
      controller.abort('user_cancel');
      assert.equal((await canonical.get(current.invocationId)).status, 'running', 'teardown remains pending');
      assert.equal(await probe(current), 401, 'stop fences callback admission while rename is still pending');
      release.resolve();
      await renamed.promise;
      const fromOldMcp = JSON.parse(readFileSync(path, 'utf8'));
      assert.equal(fromOldMcp.invocationId, current.invocationId, 'the retained MCP can see the committed new file');
      assert.equal((await canonical.get(current.invocationId)).status, 'running');
      assert.equal(await probe(fromOldMcp), 401, 'publishing a stopped token cannot restore its callback authority');
      assert.equal(callbacks, 1, 'only the callback admitted before stop reached the handler');
      finish.resolve();
      await pending;
      assert.equal(committed, true, 'the non-cancellable rename settled successfully');
      assert.equal(
        (await canonical.get(current.invocationId)).status,
        'running',
        'this mock supplies no native teardown proof',
      );
      assert.equal(
        (await registry.peekRecord(current.invocationId)).state,
        'active',
        'do not fabricate a durable terminal',
      );
      assert.deepEqual(await registry.verify(current.invocationId, current.callbackToken), {
        ok: false,
        reason: 'canceled',
      });
    } finally {
      release.resolve();
      finish.resolve();
      await pending;
      rename.mock.restore();
      syncBuiltinESMExports();
      await app.close();
      rmSync(directory, { recursive: true, force: true });
    }
  },
);
