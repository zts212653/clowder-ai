import assert from 'node:assert/strict';
import { mkdtemp, realpath, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { catRegistry, createCatId } from '@cat-cafe/shared';
import { loadResolvedCatConfig, toAllCatConfigs } from '../dist/config/cat-config-loader.js';
import { SessionManager } from '../dist/domains/cats/services/session/SessionManager.js';
import { isHomeSession, watcherSessionChainKey } from '../dist/domains/cats/services/session/session-scope.js';
import { SessionChainStore } from '../dist/domains/cats/services/stores/ports/SessionChainStore.js';
import { watcherProviderLaunch } from '../dist/domains/concierge/watcher/watcher-authority.js';
import { watcherNativePort } from '../dist/domains/concierge/watcher/watcher-native-run.js';

const identity = { userId: 'owner', threadId: 'thread', catId: 'codex61-sol' };

test('watcher sequence allocation and retention do not consume home chain ordinals', async () => {
  const sessions = new SessionChainStore();
  const home = await sessions.create(identity);
  const watcher = await sessions.create({
    ...identity,
    sessionPurpose: 'watcher',
    chainKey: watcherSessionChainKey('owner', 'codex61-sol', 'thread'),
  });
  const nextHome = await sessions.create(identity);
  assert.equal(home.seq, 0);
  assert.equal(watcher.seq, 0);
  assert.equal(nextHome.seq, 1);
  // Eviction must recognize the purpose-specific active index too.
  assert.equal(sessions.evictOne(), true);
  assert.ok(await sessions.get(watcher.id));
  assert.ok(await sessions.get(nextHome.id));
  assert.equal(await sessions.get(home.id), null);
});

test('watching does not replace the work member context epoch or make its next resume cold', async () => {
  const { ContextEpochOwner } = await import('../dist/domains/cats/services/session/context/ContextEpochOwner.js');
  const { InMemoryContextEpochStore } = await import('../dist/domains/cats/services/stores/ports/ContextEpochStore.js');
  const epochs = new ContextEpochOwner(new InMemoryContextEpochStore());
  const work = await epochs.resolve({
    ...identity,
    disposition: {
      state: 'fresh',
      reason: 'no_prior_session',
      runtimeSessionId: 'work-native',
      evidenceRef: 'work-start',
    },
  });
  await epochs.confirmColdConsumed({ ...identity, contextEpoch: work.contextEpoch });
  await epochs.resolve({
    ...identity,
    sessionPurpose: 'watcher',
    disposition: {
      state: 'fresh',
      reason: 'no_prior_session',
      runtimeSessionId: 'watcher-native',
      evidenceRef: 'watcher-start',
    },
  });
  const next = await epochs.resolve({
    ...identity,
    disposition: {
      state: 'resumed',
      reason: 'resume_confirmed',
      runtimeSessionId: 'work-native',
      evidenceRef: 'work-resume',
    },
  });
  assert.equal(next.contextMode, 'hot');
  assert.equal(next.boundRuntimeSessionId, 'work-native');
  assert.equal(next.contextEpoch, work.contextEpoch);
});

test('one member retains separate native resume pointers for work and watcher roles', async () => {
  const manager = new SessionManager();
  await manager.store('owner', 'codex61-sol', 'thread', 'work-native');
  await manager.store('owner', 'codex61-sol', 'thread', 'watcher-native', 'watcher');
  assert.equal(await manager.get('owner', 'codex61-sol', 'thread'), 'work-native');
  assert.equal(await manager.get('owner', 'codex61-sol', 'thread', 'watcher'), 'watcher-native');
  await manager.delete('owner', 'codex61-sol', 'thread', 'watcher');
  assert.equal(await manager.get('owner', 'codex61-sol', 'thread'), 'work-native');
});

test('the approved App Server watcher freezes the owner default workspace without rewriting the source', async () => {
  const sandbox = await mkdtemp(join(tmpdir(), 'codex-watcher-default-'));
  const workspace = await realpath(sandbox);
  const previous = process.env.CAT_CAFE_WORKSPACE_ROOT;
  process.env.CAT_CAFE_WORKSPACE_ROOT = workspace;
  const source = { threadId: 'owned-thread', userId: 'owner' };
  const row = { id: source.threadId, createdBy: 'owner', projectPath: 'default' };
  const threads = { get: async () => row };
  const signal = new AbortController().signal;
  const catId = createCatId('watcher-default-fixture');
  const templatePath = fileURLToPath(new URL('../../../cat-template.json', import.meta.url));
  const role = toAllCatConfigs(loadResolvedCatConfig(templatePath, { persistMigrations: false })).codex;
  catRegistry.register(catId, { ...role, id: catId });
  try {
    const old = await watcherProviderLaunch(threads, catId, source, {}, signal);
    assert.equal(old.workspace.workingDirectory, undefined);
    const approved = await watcherProviderLaunch(threads, catId, source, {}, signal, {
      requiresAppServerWorkspace: true,
    });
    assert.equal(approved.workspace.workingDirectory, workspace);
    assert.equal(approved.workspace.usesDefaultWorkspace, true);
    assert.equal(approved.binding.executionPreferences.model, role.defaultModel);
    assert.equal(row.projectPath, 'default');
    await assert.rejects(
      watcherProviderLaunch(threads, catId, { ...source, userId: 'other' }, {}, signal, {
        requiresAppServerWorkspace: true,
      }),
      /requires a thread projectPath/,
    );
  } finally {
    if (previous === undefined) delete process.env.CAT_CAFE_WORKSPACE_ROOT;
    else process.env.CAT_CAFE_WORKSPACE_ROOT = previous;
    await rmdir(sandbox);
  }
});

test('the plugin binds the native watcher before beforeTurn and cannot replace it or touch the work chain', async () => {
  const sessions = new SessionChainStore();
  const work = await sessions.getOrCreateActive({ ...identity, cliSessionId: 'work-native' });
  const watcher = await sessions.getOrCreateActive({
    ...identity,
    sessionPurpose: 'watcher',
    chainKey: watcherSessionChainKey('owner', 'codex61-sol', 'thread'),
  });
  let writes = 0;
  const originalBind = sessions.bindCliSessionIdIfUnbound.bind(sessions);
  sessions.bindCliSessionIdIfUnbound = (...args) => {
    writes++;
    return originalBind(...args);
  };
  const run = { session: watcher, state: { afterSequence: 8 } };
  const port = watcherNativePort({
    owners: { sessions },
    run,
    bridge: { tools: [] },
    surface: { config: {} },
    signal: new AbortController().signal,
    recovery: false,
  });
  const bounds = { threadId: 'watcher-native', client: { request: async () => assert.fail('unexpected native read') } };
  await assert.rejects(port.beforeTurn(bounds), /watcher_native_binding_mismatch/);
  await port.bindNative(bounds.threadId);
  await port.bindNative(bounds.threadId);
  assert.equal(await port.beforeTurn(bounds), true);
  await assert.rejects(port.bindNative('different-native'), /watcher_native_binding_mismatch/);
  assert.equal(writes, 1);
  assert.equal((await sessions.get(watcher.id)).cliSessionId, bounds.threadId);
  assert.equal((await sessions.get(work.id)).cliSessionId, 'work-native');
  assert.equal(run.state.afterSequence, 8);
});

test('creating and resuming a watcher never replaces or seals the work home chain', async () => {
  const sessions = new SessionChainStore();
  const home = await sessions.create({ ...identity, cliSessionId: 'work-native' });
  const watcher = await sessions.getOrCreateActive({
    ...identity,
    sessionPurpose: 'watcher',
    cliSessionId: 'watcher-native',
    chainKey: watcherSessionChainKey('owner', 'codex61-sol', 'thread'),
  });
  assert.notEqual(watcher.id, home.id);
  assert.equal(isHomeSession(watcher), false);
  assert.equal((await sessions.getActive('codex61-sol', 'thread', 'owner')).id, home.id);
  assert.equal((await sessions.get(home.id)).status, 'active');
  await sessions.update(watcher.id, { status: 'active' });
  assert.equal((await sessions.getActive('codex61-sol', 'thread', 'owner')).id, home.id);
  assert.equal(
    (await sessions.getOrCreateActive({ ...identity, sessionPurpose: 'watcher', chainKey: watcher.chainKey })).id,
    watcher.id,
  );
});
