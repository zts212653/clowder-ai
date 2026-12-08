import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, realpath, rmdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { RECALL_OPPORTUNITY_CATALOG_VERSION } from '@cat-cafe/shared';
import { MemoryCueDrillHandleService } from '../../../dist/domains/memory/cue/MemoryCueDrillHandleService.js';
import { withPluginCallContext } from '../../../dist/domains/plugin/carrier/plugin-call-context.js';
import { createMemoryCueToolsPort } from '../../../dist/domains/plugin/host-surface/memory/cue/memory-cue-tools.js';

const instance = 'fixture-cue-tools-port';
const catId = 'fixture-cue-cat';
const scope = { ownerUserId: 'fixture-cue-owner', threadId: 'fixture-cue-thread', invocationId: 'fixture-cue-turn' };
const at = 10_000;
const coordinates = {
  cueId: 'fixture-cue',
  opportunityId: 'preparation-fixture',
  catalogVersion: RECALL_OPPORTUNITY_CATALOG_VERSION,
  resolverFamily: 'project_knowledge',
  resolverVersion: 1,
  family: 'evidence',
  anchor: 'project-collection:fixture::F199',
  revision: 'fixture-revision',
  scope,
  consumerCatId: catId,
  expiresAt: at + 5 * 60_000,
};

function fixture(overrides = {}) {
  let prepared;
  let presented;
  let drilled = false;
  const reads = [];
  const evidence = [];
  const seed = {
    seedId: 'fixture-seed',
    claim: 'Fixture only',
    sourceKind: 'originated',
    sourceRunId: 'fixture-run',
    sourceRevision: 'fixture-revision',
    authority: 'producing_cat_private_hypothesis',
    allowedUse: 'present_loop_private_intent_or_silence',
  };
  const handles = new MemoryCueDrillHandleService(Buffer.alloc(32, 17), {
    findPreparedCoordinate(_scope, cueId) {
      return prepared?.cueId === cueId ? prepared : null;
    },
    findPresentedCoordinate(_scope, cueId) {
      return presented?.cueId === cueId ? presented : null;
    },
  });
  const port = createMemoryCueToolsPort({
    ...overrides,
    pluginInstanceId: instance,
    assertActivation() {},
    handles,
    episodeStore: {
      hasConsumptionOutcome() {
        return drilled;
      },
    },
    sourceReader: {
      async read(input) {
        reads.push(input);
        return { status: 'ok', payload: input.family === 'owned_seed' ? seed : { canonical: true } };
      },
    },
    applicationEvidence: {
      async hasOwnedSeedIntent(input) {
        evidence.push(input);
        return true;
      },
    },
  });
  const run = (memoryCueTools, task, overrides) =>
    withPluginCallContext(
      instance,
      {
        userId: scope.ownerUserId,
        catId,
        threadId: scope.threadId,
        invocationId: scope.invocationId,
        originTriggerMessageId: 'fixture-source',
        ownerAuthProvenance: 'strict',
        memoryCueTools,
        async assertCurrent() {},
        ...overrides,
      },
      task,
    );
  return {
    port,
    run,
    reads,
    evidence,
    prepare: (coordinate) => {
      prepared = coordinate;
    },
    present: (coordinate) => {
      presented = coordinate;
    },
    recordDrill: () => {
      drilled = true;
    },
    issue: (coordinate) => handles.issue(coordinate),
  };
}

test('preparation signer and explicit drill share the same Host handle and exact canonical coordinate', async () => {
  const f = fixture();
  const prepare = { operation: 'cue.prepare', input: { activity: 'html', query: 'fixture' }, receivedAt: at };
  const handle = await f.run(prepare, async () => {
    assert.equal(f.port.requestReceivedAt(), at);
    assert.throws(() => f.port.issuePreparedHandle({ ...coordinates, consumerCatId: 'foreign-cat' }), /access_denied/);
    assert.throws(() => f.port.issuePreparedHandle({ ...coordinates, expiresAt: at + 42 }), /access_denied/);
    return f.port.issuePreparedHandle(coordinates);
  });
  f.prepare(coordinates);
  const outcome = {
    operation: 'cue.outcome',
    input: { handle, requestId: 'outcome', outcome: 'applied' },
    receivedAt: at,
  };
  await f.run(outcome, async () => {
    assert.throws(() => f.port.verifyCueHandle({ handle, kind: 'prepared' }), /access_denied/);
    assert.deepEqual(f.port.verifyCueHandle({ handle, kind: 'presented' }), {
      ok: false,
      reason: 'presentation_required',
    });
  });
  const drill = {
    operation: 'cue.drill',
    input: { handle, requestId: 'drill', expectedRevision: coordinates.revision },
    receivedAt: at,
  };
  await f.run(drill, async () => {
    await assert.rejects(f.port.readCueSource({ coordinate: coordinates }), /access_denied/);
    assert.throws(() => f.port.verifyCueHandle({ handle: `${handle}x`, kind: 'presented' }), /access_denied/);
    const verified = f.port.verifyCueHandle({ handle, kind: 'prepared' });
    assert.equal(verified.ok, true);
    await assert.rejects(
      f.port.readCueSource({ coordinate: { ...coordinates, anchor: 'foreign-source' } }),
      /access_denied/,
    );
    assert.deepEqual(await f.port.readCueSource({ coordinate: verified.coordinate }), {
      status: 'ok',
      payload: { canonical: true },
    });
  });
  assert.equal(f.reads.length, 1);
  await f.run(
    drill,
    async () => {
      const result = f.port.verifyCueHandle({ handle, kind: 'prepared' });
      assert.equal(result.ok, false);
    },
    { userId: 'foreign-owner' },
  );
});

test('late outcomes read only a previously drilled source and bind application evidence to its private seed', async () => {
  const f = fixture();
  const cue = {
    ...coordinates,
    family: 'owned_seed',
    resolverFamily: 'cat_owned_seed',
    opportunityId: 'fixture-presented',
    anchor: 'owned-seed:fixture-cue-cat:fixture-seed',
    expiresAt: at,
  };
  const handle = f.issue(cue);
  f.present(cue);
  await f.run(
    { operation: 'cue.outcome', input: { handle, requestId: 'late', outcome: 'applied' }, receivedAt: at },
    async () => {
      assert.deepEqual(f.port.verifyCueHandle({ handle, kind: 'presented' }), {
        ok: false,
        reason: 'expired',
        coordinate: cue,
      });
      await assert.rejects(f.port.readCueSource({ coordinate: cue }), /access_denied/);
      f.recordDrill();
      assert.equal((await f.port.readCueSource({ coordinate: cue })).status, 'ok');
      assert.equal(
        await f.port.hasCueApplicationEvidence({
          coordinate: cue,
          evidence: { kind: 'owned_seed_intent', seedId: 'other' },
        }),
        false,
      );
      assert.equal(
        await f.port.hasCueApplicationEvidence({
          coordinate: cue,
          evidence: { kind: 'owned_seed_intent', seedId: 'fixture-seed' },
        }),
        true,
      );
    },
  );
  assert.deepEqual(f.evidence, [
    { ownerUserId: scope.ownerUserId, catId, invocationId: scope.invocationId, seedId: 'fixture-seed' },
  ]);
});

test('document drill cannot widen the authorized window or bypass the client revision', async () => {
  const f = fixture();
  const document = { ...coordinates, opportunityId: 'fixture-presented', anchor: 'F199' };
  const handle = f.issue(document);
  const selector = { window: { offset: 55 }, expectedRevision: document.revision };
  const request = {
    operation: 'cue.drill',
    input: { handle, requestId: 'document-window', ...selector },
    receivedAt: at,
  };
  f.present(document);
  await f.run(request, async () => {
    assert.equal(f.port.verifyCueHandle({ handle, kind: 'presented' }).ok, true);
    await assert.rejects(f.port.readCueSource({ coordinate: document, window: { offset: 56 } }), /access_denied/);
    assert.deepEqual(await f.port.readCueSource({ coordinate: document, window: selector.window }), {
      status: 'ok',
      payload: { canonical: true },
    });
  });
  await f.run({ ...request, input: { ...request.input, expectedRevision: 'stale' } }, async () => {
    assert.equal(f.port.verifyCueHandle({ handle, kind: 'presented' }).ok, true);
    await assert.rejects(f.port.readCueSource({ coordinate: document, window: selector.window }), /access_denied/);
  });
  assert.deepEqual(
    f.reads.map((read) => read.window),
    [selector.window],
  );
});

test('a prepared project handle can read only its current mounted collection generation', async (t) => {
  const directory = await mkdtemp(join(tmpdir(), 'fixture-preparation-project-'));
  const docs = join(directory, 'docs');
  await mkdir(docs);
  t.after(async () => {
    await rmdir(docs);
    await rmdir(directory);
  });
  const projectRoot = await realpath(directory);
  const docsRoot = await realpath(docs);
  const collectionId = 'project:cat-cafe';
  const documentAnchor = 'F199';
  const manifest = {
    id: collectionId,
    kind: 'project',
    status: 'active',
    sensitivity: 'private',
    ownerUserId: scope.ownerUserId,
    root: docsRoot,
    updatedAt: '2026-11-26T10:20:00.000Z',
  };
  const digest = createHash('sha256')
    .update(
      JSON.stringify([
        collectionId,
        projectRoot,
        docsRoot,
        manifest.ownerUserId,
        manifest.sensitivity,
        manifest.status,
        manifest.updatedAt,
      ]),
    )
    .digest('hex');
  const anchor =
    'project-collection:' +
    Buffer.from(JSON.stringify({ collectionId, anchor: documentAnchor, binding: digest })).toString('base64url');
  const coordinate = { ...coordinates, anchor };
  const reads = [];
  const f = fixture({
    preparationProject: {
      homeProjectPath: projectRoot,
      homeDocsRoot: docsRoot,
      catalog: {
        get(id) {
          return id === collectionId ? manifest : undefined;
        },
      },
      async currentScope() {
        return { projectPath: projectRoot };
      },
      readMountedGeneration(id) {
        reads.push(id);
        return 'g1';
      },
    },
  });
  const handle = f.issue(coordinate);
  f.prepare(coordinate);
  const drill = { operation: 'cue.drill', input: { handle, requestId: 'project-generation' }, receivedAt: at };
  await f.run(drill, async () => {
    assert.equal(await f.port.readPreparationProjectGeneration({ collectionId }), null);
    assert.equal(f.port.verifyCueHandle({ handle, kind: 'prepared' }).ok, true);
    assert.equal(await f.port.readPreparationProjectGeneration({ collectionId: 'project:other' }), null);
    assert.equal(await f.port.readPreparationProjectGeneration({ collectionId }), 'g1');
    manifest.ownerUserId = 'foreign-owner';
    assert.equal(await f.port.readPreparationProjectGeneration({ collectionId }), null);
    manifest.ownerUserId = scope.ownerUserId;
    manifest.updatedAt = '2026-11-27T10:20:00.000Z';
    assert.equal(await f.port.readPreparationProjectGeneration({ collectionId }), null);
  });
  assert.deepEqual(reads, [collectionId]);
});
