import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import Fastify from 'fastify';
import { resolveMemoryDataLocations } from '../../dist/config/memory-data-locations.js';
import { createMemoryApprovalAdapter } from '../../dist/domains/approval-hub/adapters/memory-approval-adapter.js';
import { MessageStore } from '../../dist/domains/cats/services/stores/ports/MessageStore.js';
import { TaskStore } from '../../dist/domains/cats/services/stores/ports/TaskStore.js';
import { ThreadStore } from '../../dist/domains/cats/services/stores/ports/ThreadStore.js';
import { BUNDLED_PACKAGE_ARCHIVES } from '../../dist/domains/plugin/bundled-package-index.js';
import { BUNDLED_FEATURE_DEFINITIONS } from '../../dist/domains/plugin/bundled-plugin-definitions.js';
import { LifecycleHookRegistry } from '../../dist/domains/plugin/declared/lifecycle/declared-lifecycle-hooks.js';
import { MemoryPluginHost } from '../../dist/domains/plugin/host-surface/memory/memory-plugin-host.js';
import {
  createDormantPluginRuntimeComposition,
  createPluginManagerRuntimeComposition,
} from '../../dist/domains/plugin/index.js';
import { prepareHostInitialPlugins } from '../../dist/domains/plugin/manager/initial-plugin-installation.js';
import { entityMemoryOwnerRoutes } from '../../dist/routes/entity-memory-owner.js';

const MEMORY_PLUGIN_ID = 'official.memory';
const OWNER = 'memory-bundled-fixture-owner';
const CAT_ID = 'opus';
const FEATURES = ['F221', 'F231', 'F260', 'F276', 'F321'];

function unwrap(result, label) {
  assert.equal(
    result.status,
    'returned',
    result.status === 'failed'
      ? `${label} failed with effect ${result.effect}: ${result.error?.message ?? result.error}`
      : `${label} did not return a value`,
  );
  const value = result.value;
  assert.ok(value && typeof value === 'object', `${label} returned no object`);
  assert.equal(value.statusCode, undefined, `${label} returned ${value.statusCode}: ${value.error}`);
  assert.notEqual(typeof value.status, 'number', `${label} returned ${value.status}: ${value.error}`);
  return value;
}

/** Install and activate the real bundled archive through the production startup path. */
async function activateBundledMemory(t) {
  const root = await mkdtemp(join(tmpdir(), 'memory-bundled-projection-'));
  const evidenceDbPath = join(root, 'evidence.sqlite');
  const dataDir = join(root, 'data');
  const memoryData = {
    ...resolveMemoryDataLocations({ sqlitePath: evidenceDbPath, dataDir }),
    // Keep every Memory/Event/Global database inside this disposable fixture.
    eventDbPath: join(root, 'event-memory.sqlite'),
    globalDbPath: join(root, 'global-knowledge.sqlite'),
    tasteProjectRoot: root,
    tasteOwnerUserId: OWNER,
    diaryOwnerUserId: OWNER,
  };
  const messageStore = new MessageStore();
  const threadStore = new ThreadStore();
  const taskStore = new TaskStore();
  const cats = {
    getAllCatIds: () => [CAT_ID],
    getCatDisplayName: () => 'Opus',
    getCatAliases: () => [],
    isCatAvailable: () => true,
    getRegisteredServices: () => new Map([[CAT_ID, {}]]),
  };
  const members = {
    listCats: () => [{ catId: CAT_ID, displayName: 'Opus', defaultModel: 'fixture-model' }],
    isCatAvailable: () => true,
    publicAvatar: async () => undefined,
  };
  const provider = new MemoryPluginHost();
  const failures = [];
  const runtime = createDormantPluginRuntimeComposition({
    projectRoot: root,
    messageStore,
    threadStore,
    members,
    threadProjections: { messageStore, cats },
    threadOwnerUserId: OWNER,
    taskStore,
    taskRunner: {
      registerPostStart() {},
      unregister() {
        return true;
      },
    },
    lifecycleHooks: new LifecycleHookRegistry(),
    memory: { provider, evidenceDbPath, legacyLibraryWritersRetired: true, data: memoryData },
  });
  t.after(async () => {
    await runtime.shutdown('memory-bundled-projection-test');
    await rm(root, { recursive: true, force: true });
  });

  const definition = BUNDLED_FEATURE_DEFINITIONS.find(({ manifest }) => manifest.pluginId === MEMORY_PLUGIN_ID);
  assert.ok(definition, 'the built distribution must contain the official.memory definition');
  const archive = BUNDLED_PACKAGE_ARCHIVES[MEMORY_PLUGIN_ID];
  assert.ok(archive, 'the built distribution must contain the official.memory archive');
  const catalogEntry = {
    catalogId: archive.catalogId,
    pluginId: archive.pluginId,
    packageName: definition.producer.packageName,
    version: archive.version,
    packageDigest: archive.packageDigest,
    distribution: 'bundled',
    bundledFormat: 'archive',
    archiveUrl: archive.archiveUrl,
  };
  const catalog = { snapshot: async () => ({ entries: [], status: 'fresh', checkedAt: 1 }) };
  const managerRuntime = createPluginManagerRuntimeComposition({
    runtime,
    catalogProvider: catalog,
    catalogManifests: [definition.manifest],
    threads: threadStore,
  });
  const prepared = await prepareHostInitialPlugins({
    hostListening: Promise.resolve(),
    signal: new AbortController().signal,
    runtime,
    managerRuntime,
    catalog,
    bundledDefaults: [catalogEntry],
    loadSelection: async () => ({ schemaVersion: 1, plugins: [{ pluginId: MEMORY_PLUGIN_ID, enabled: true }] }),
    onFailure: (pluginId, error) => failures.push({ pluginId, error }),
  });
  // The shipped startup order: install, recover restart state, drain that recovery, then
  // activate the initial plugins.
  await runtime.recoverAfterRestart();
  await runtime.lifecycle.drainRestartRecovery();
  await prepared.activate();

  assert.deepEqual(
    failures.map(({ pluginId, error }) => `${pluginId}: ${error?.message ?? error}`),
    [],
    'the real bundled package must install and activate without Host failures',
  );
  assert.equal(provider.isReady(), true, 'the real bundled package must reach the Memory ready state');
  assert.equal(
    provider.canReadApprovals(),
    true,
    'the bundled official.memory package must advertise approvals.read through the Host ports',
  );
  return { provider, messageStore, threadStore };
}

test('the real bundled official.memory reads all five pending sources and settles one F260 entity', async (t) => {
  const { provider, messageStore, threadStore } = await activateBundledMemory(t);
  const thread = await threadStore.create(OWNER, 'Memory approval projection fixture');
  await threadStore.addParticipants(thread.id, [CAT_ID]);
  const sourceMessage = await messageStore.append({
    from: { kind: 'user', userId: OWNER },
    userId: OWNER,
    threadId: thread.id,
    content: 'Fixture source: the owner is an engineer and prefers the real bundled memory behavior.',
    mentions: [],
    timestamp: 1_700_000_000_000,
    visibility: 'public',
  });

  let invocation = 0;
  const caller = (catId, overrides = {}) => ({
    catId,
    userId: OWNER,
    threadId: thread.id,
    invocationId: `memory-bundled-${catId}-${++invocation}`,
    originTriggerMessageId: sourceMessage.id,
    ownerDisplayName: 'Fixture Owner',
    invocationLatest: true,
    assertCurrent: async () => {},
    ...overrides,
  });
  const catCaller = (overrides = {}) => caller(CAT_ID, overrides);
  const userCaller = (overrides = {}) => caller('user', overrides);
  const attempt = (operation, input, actor) => provider.attempt({ operation, input }, actor);

  // All five real adapters read the freshly activated, owner-scoped stores before any write.
  const adapters = Object.fromEntries(
    FEATURES.map((featureId) => [featureId, createMemoryApprovalAdapter(featureId, provider)]),
  );
  for (const featureId of FEATURES) {
    assert.equal(adapters[featureId].featureId, featureId);
    assert.deepEqual(await adapters[featureId].listPending(OWNER), [], `${featureId} must start empty`);
  }

  const entityId = 'concept:memory-bundled-fixture';
  const entity = unwrap(
    await attempt(
      'entity.propose',
      {
        entityId,
        entityType: 'concept',
        canonicalName: 'Memory Bundled Fixture',
        aliases: ['Synthetic alias'],
        stance: 'endorsed',
        visibilityScope: 'workspace',
        provenance: [{ source: 'conversation', anchor: 'anchor' }],
        rationale: 'Synthetic fixture entity for approval projection coverage',
        clientRequestId: 'memory-bundled-entity-0001',
      },
      catCaller(),
    ),
    'entity.propose',
  );
  assert.equal(entity.status, 'pending');
  assert.equal(entity.entityId, entityId);
  assert.ok(entity.proposalId);

  const entityAdapter = adapters.F260;
  const card = (await entityAdapter.listPending(OWNER)).find((candidate) => candidate.proposalId === entity.proposalId);
  assert.ok(card, 'the pending projection must contain the real entity proposal');
  assert.equal(card.sourceFeatureId, 'F260');
  assert.equal(card.status, 'pending');
  assert.equal(card.navigation.state, 'anchored');
  assert.equal(card.navigation.originRef.kind, 'message');
  assert.equal(card.navigation.originRef.threadId, thread.id);
  assert.equal(card.navigation.originRef.messageId, sourceMessage.id);
  assert.equal(card.navigation.approvalCardRef.threadId, thread.id);
  const approvalCard = await messageStore.getById(card.navigation.approvalCardRef.messageId);
  assert.equal(approvalCard?.threadId, thread.id, 'the anchored approval card must be a real stored message');

  // The other four producers must not project the F260 write as their own pending item.
  for (const featureId of FEATURES.filter((candidate) => candidate !== 'F260')) {
    assert.deepEqual(await adapters[featureId].listPending(OWNER), [], `${featureId} must not project F260`);
  }

  // A cat actor is not owner authority for the local approval projection. The package refuses
  // with approval_owner_access_denied before any owner-scoped record is read.
  const unauthorized = await attempt('approvals.read', { kind: 'pending', featureId: 'F260' }, catCaller());
  assert.equal(unauthorized.status, 'failed');
  assert.equal(unauthorized.effect, 'unknown');
  assert.equal(unauthorized.error?.message, 'approval_owner_access_denied');

  const decidedAt = Date.now();
  const approved = unwrap(
    await attempt(
      'entity.proposal.decide',
      { action: 'approve', proposalId: entity.proposalId, decidedAt },
      userCaller({ ownerAuthProvenance: 'strict', invocationId: 'memory-bundled-entity-approve' }),
    ),
    'entity.proposal.decide',
  );
  assert.deepEqual(approved, { proposalId: entity.proposalId, status: 'approved', entityId });

  const entities = unwrap(await attempt('entity.list', {}, userCaller()), 'entity.list');
  const stored = entities.find((candidate) => candidate.entityId === entityId);
  assert.ok(stored, 'approved entity must be readable through entity.list');
  assert.equal(stored.status, 'active');

  const app = Fastify();
  t.after(() => app.close());
  app.addHook('onRequest', (request, _reply, done) => {
    if (request.headers['x-fixture-owner']) request.sessionUserId = request.headers['x-fixture-owner'];
    done();
  });
  await app.register(entityMemoryOwnerRoutes, {
    ownerUserId: OWNER,
    provider,
    proposalStore: { listByTarget: async () => [] },
    sourceReaders: {},
  });
  await app.ready();
  const list = await app.inject({ url: '/api/memory/entities', headers: { 'x-fixture-owner': OWNER } });
  assert.equal(list.statusCode, 200);
  assert.equal(list.json().readStatus, 'ready');
  const listed = list.json().entries.find((candidate) => candidate.id === entityId);
  assert.ok(listed, 'the Host entity route must show the same owner-visible entity');
  assert.equal(listed.status, 'active');
  const wrongOwner = await app.inject({ url: '/api/memory/entities', headers: { 'x-fixture-owner': 'other-owner' } });
  assert.equal(wrongOwner.statusCode, 403);

  const settled = await entityAdapter.listSettled(OWNER, { limit: 10 });
  const settledEntity = settled.find((candidate) => candidate.proposalId === entity.proposalId);
  assert.ok(settledEntity, 'approved entity must appear in the settled projection');
  assert.equal(settledEntity.status, 'approved');
  assert.equal(settledEntity.sourceFeatureId, 'F260');

  const decision = await entityAdapter.readDecision(OWNER, entity.proposalId);
  assert.equal(decision.state, 'decided');
  assert.equal(decision.item.proposalId, entity.proposalId);
  assert.equal(decision.item.status, 'approved');
  assert.equal(
    (await entityAdapter.listPending(OWNER)).some((candidate) => candidate.proposalId === entity.proposalId),
    false,
    'settled entities must leave the pending projection',
  );

  const page = await entityAdapter.listSettledPage(OWNER, { limit: 10 });
  assert.ok(Array.isArray(page.records));
  assert.ok(page.records.some((candidate) => candidate.proposalId === entity.proposalId));
  assert.equal(typeof page.hasMore, 'boolean');
});

test('the real Memory approval projection is a retryable 503 before activation', async () => {
  const provider = new MemoryPluginHost();
  const adapter = createMemoryApprovalAdapter('F260', provider);
  await assert.rejects(
    () => adapter.listPending(OWNER),
    (error) => {
      assert.equal(error.statusCode, 503);
      assert.equal(error.code, 'APPROVAL_HISTORY_PREPARING');
      assert.equal(error.retryable, true);
      return true;
    },
  );
  assert.equal(provider.isReady(), false);
  assert.equal(provider.canReadApprovals(), false);
});
