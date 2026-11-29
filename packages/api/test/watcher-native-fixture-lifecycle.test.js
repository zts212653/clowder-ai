import assert from 'node:assert/strict';
import { access, rm } from 'node:fs/promises';
import { test } from 'node:test';
import { catRegistry } from '@cat-cafe/shared';
import { watcherNativeFixture } from './helpers/watcher-native-fixture.js';
import { watcherWorld } from './helpers/watcher-world.js';

const envKeys = ['CODEX_HOME', 'CAT_CAFE_DATA_DIR'];
const snapshotEnv = () => Object.fromEntries(envKeys.map((key) => [key, process.env[key]]));
function restoreEnv(saved) {
  for (const [key, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
}

// These checks only initialize a local fixture. No provider invocation or model request is made.
test('failed service initialization closes the already listening fixture and restores its resources', async () => {
  const saved = snapshotEnv();
  const failure = new Error('fixture service initialization failed');
  let app;
  let root;
  let cleaned = 0;
  const options = {
    get model() {
      throw failure;
    },
    configure(input) {
      ({ app, root } = input);
      return () => {
        cleaned++;
      };
    },
  };
  try {
    await assert.rejects(watcherNativeFixture(await watcherWorld(), options), (error) => error === failure);
    assert.equal(app.server.listening, false, 'initialization failure must not leave its HTTP listener open');
    assert.equal(cleaned, 1, 'the configured fixture also owns initialization-failure cleanup');
    assert.deepEqual(snapshotEnv(), saved);
    await assert.rejects(access(root), { code: 'ENOENT' });
  } finally {
    await app?.close();
    restoreEnv(saved);
    if (root) await rm(root, { recursive: true, force: true });
  }
});

test('a configuration error before listen still restores the environment and temporary directory', async () => {
  const saved = snapshotEnv();
  const failure = new Error('fixture configuration failed');
  let app;
  let root;
  try {
    await assert.rejects(
      watcherNativeFixture(await watcherWorld(), {
        model: 'gpt-6.1-sol',
        configure(input) {
          ({ app, root } = input);
          throw failure;
        },
      }),
      (error) => error === failure,
    );
    assert.equal(app.server.listening, false);
    assert.deepEqual(snapshotEnv(), saved);
    await assert.rejects(access(root), { code: 'ENOENT' });
  } finally {
    await app?.close();
    restoreEnv(saved);
    if (root) await rm(root, { recursive: true, force: true });
  }
});

test('cleanup errors preserve the initialization error while still releasing the listener, environment and root', async () => {
  const saved = snapshotEnv();
  const failure = new Error('fixture service initialization failed');
  const cleanupFailure = new Error('fixture configured cleanup failed');
  let app;
  let root;
  try {
    await assert.rejects(
      watcherNativeFixture(await watcherWorld(), {
        get model() {
          throw failure;
        },
        configure(input) {
          ({ app, root } = input);
          return () => {
            throw cleanupFailure;
          };
        },
      }),
      (error) =>
        error instanceof AggregateError && error.errors.includes(failure) && error.errors.includes(cleanupFailure),
    );
    assert.equal(app.server.listening, false);
    assert.deepEqual(snapshotEnv(), saved);
    await assert.rejects(access(root), { code: 'ENOENT' });
  } finally {
    await app?.close();
    restoreEnv(saved);
    if (root) await rm(root, { recursive: true, force: true });
  }
});

test('the default native fixture initializes without a legacy cat model and closes normally', async () => {
  const saved = snapshotEnv();
  const entries = catRegistry.getAllIds().map((id) => [id, catRegistry.getOrThrow(id)]);
  const legacyModel = process.env.CAT_CODEX_MODEL;
  catRegistry.reset();
  delete process.env.CAT_CODEX_MODEL;
  let app;
  let root;
  let fixture;
  let cleaned = 0;
  try {
    fixture = await watcherNativeFixture(await watcherWorld(), {
      configure(input) {
        ({ app, root } = input);
        return () => {
          cleaned++;
        };
      },
    });
    assert.equal(app.server.listening, true);
    await fixture.close();
    assert.equal(app.server.listening, false);
    assert.equal(cleaned, 1);
    assert.deepEqual(snapshotEnv(), saved);
    await assert.rejects(access(root), { code: 'ENOENT' });
  } finally {
    await app?.close();
    restoreEnv(saved);
    if (root) await rm(root, { recursive: true, force: true });
    catRegistry.reset();
    for (const [id, entry] of entries) {
      catRegistry.register(
        id,
        entry.config,
        entry.configurationTemplatePath ? { configurationTemplatePath: entry.configurationTemplatePath } : undefined,
      );
    }
    if (legacyModel === undefined) delete process.env.CAT_CODEX_MODEL;
    else process.env.CAT_CODEX_MODEL = legacyModel;
  }
});
