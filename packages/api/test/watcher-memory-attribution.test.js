import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, it } from 'node:test';
import Fastify from 'fastify';
import { writeProfileProvenance } from '../dist/domains/cats/services/profile/writeProfileUpdate.js';
import { InMemoryProfileUpdateProposalStore } from '../dist/domains/cats/services/stores/ports/ProfileUpdateProposalStore.js';
import {
  EXPLICIT_APPROVED_TASTE_TRIGGERS,
  explicitApprovedTasteDrillPayloadSchema,
} from '../dist/domains/memory/cue/ExplicitApprovedTasteTriggerCatalog.js';
import { MemoryCueEpisodeStore } from '../dist/domains/memory/cue/MemoryCueEpisodeStore.js';
import {
  CanonicalTasteMemoryCueSource,
  F315_WORKSPACE_READABILITY_TASTE_BUNDLE_V1,
  tasteTaskBundleAnchor,
} from '../dist/domains/memory/cue/sources/TasteMemoryCueSource.js';
import { matterOpeningDirectory } from '../dist/domains/memory/matters/matter-opening-directory.js';
import {
  rememberOpeningSnapshot,
  restoreOpeningSnapshot,
} from '../dist/domains/memory/matters/matter-opening-snapshot.js';
import { TasteMemoryProjectionWriter } from '../dist/domains/memory/taste/TasteMemoryProjectionWriter.js';
import {
  buildTasteDecisionPassage,
  parseApprovedTasteVignette,
  parseTasteVignette,
} from '../dist/domains/memory/taste/TasteMemoryReader.js';
import { formatVignette } from '../dist/domains/taste/services/writeVignette.js';
import { readProfileMemoryProposals } from '../dist/routes/profile-memory-proposals.js';
import { readProfileMemorySource } from '../dist/routes/profile-memory-source.js';
import { tasteBrowseRoutes } from '../dist/routes/taste-browse.js';
import { headers, matterCallbackFixture, source } from './helpers/matter-callback-fixture.js';

describe('Watcher memory attribution — Taste', () => {
  const baseProposal = (over = {}) => ({
    id: 'proposal_watcher_taste_1',
    userId: 'owner',
    catId: 'codex62-sol',
    sourceRole: 'watcher',
    threadId: 'thread-1',
    sourceMessageId: 'msg-1',
    scene: 'You 讨论品味署名与功劳记录',
    quote: '记忆系统里得知道是守望猫记的，也得知道是谁披着皮记的',
    takeaway: '守望猫落库的记忆要同时保留守望角色和披皮猫身份',
    tags: ['守望猫', '记忆署名'],
    dimension: 'system-philosophy',
    privacy: 'public',
    status: 'approved',
    createdAt: Date.parse('2026-11-20T16:18:00Z'),
    ...over,
  });

  it('writes sourceRole: watcher alongside catId in vignette frontmatter and reads it back without breaking legacy vignettes', () => {
    const watcherContent = formatVignette(baseProposal());
    assert.match(watcherContent, /^catId: codex62-sol$/m);
    assert.match(watcherContent, /^sourceRole: watcher$/m);

    const parsedWatcher = parseApprovedTasteVignette(watcherContent, 'public');
    assert.ok(parsedWatcher);
    assert.equal(parsedWatcher.catId, 'codex62-sol');
    assert.equal(parsedWatcher.sourceRole, 'watcher');
    const watcherPassage = buildTasteDecisionPassage(parsedWatcher);
    assert.match(watcherPassage, /^Cat: watcher$/m);
    assert.doesNotMatch(watcherPassage, /codex62-sol/);

    const ordinaryContent = formatVignette(baseProposal({ sourceRole: undefined }));
    assert.doesNotMatch(ordinaryContent, /sourceRole:/);
    const parsedOrdinary = parseApprovedTasteVignette(ordinaryContent, 'public');
    assert.ok(parsedOrdinary);
    assert.equal(parsedOrdinary.catId, 'codex62-sol');
    assert.equal(parsedOrdinary.sourceRole, undefined);

    const invalidContent = watcherContent.replace('sourceRole: watcher', 'sourceRole: impostor');
    assert.equal(parseTasteVignette(invalidContent, 'public', false), null);
  });

  it('preserves sourceRole: watcher when editing a taste vignette via TasteMemoryProjectionWriter', async () => {
    const root = mkdtempSync(join(tmpdir(), 'watcher-taste-edit-'));
    try {
      mkdirSync(join(root, 'private/taste'), { recursive: true });
      const relPath = 'private/taste/watcher-sample.md';
      const initial = formatVignette(baseProposal({ privacy: 'sensitive' }));
      writeFileSync(join(root, relPath), initial, 'utf8');
      const writer = new TasteMemoryProjectionWriter({
        canonicalRoot: () => root,
        gitCheckoutRoot: () => root,
        approvalLockKey: () => 'unused',
      });
      const current = await writer.readCurrent(relPath);
      assert.ok(current);
      assert.equal(current.payload.sourceRole, 'watcher');
      await writer.apply({
        ownerUserId: 'owner',
        sourcePath: relPath,
        command: {
          action: 'correct',
          expectedRevision: current.revision,
          requestId: 'req-edit-1',
          patch: { takeaway: '更新后的做法假设' },
        },
        recordTargetRevision: () => {},
      });
      const updated = await writer.readCurrent(relPath);
      assert.ok(updated);
      assert.equal(updated.payload.takeaway, '更新后的做法假设');
      assert.equal(updated.payload.catId, 'codex62-sol');
      assert.equal(updated.payload.sourceRole, 'watcher');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('exposes sourceRole on /api/memory/taste browse and detail, including fallback from approved watcher proposal', async () => {
    const root = mkdtempSync(join(tmpdir(), 'watcher-taste-browse-'));
    const app = Fastify();
    try {
      mkdirSync(join(root, 'docs/taste/vignettes'), { recursive: true });
      const withFieldPath = 'docs/taste/vignettes/with-field.md';
      const legacyPath = 'docs/taste/vignettes/legacy-watcher.md';
      writeFileSync(join(root, withFieldPath), formatVignette(baseProposal({ id: 'prop-with-field' })), 'utf8');
      writeFileSync(
        join(root, legacyPath),
        formatVignette(baseProposal({ id: 'prop-legacy-watcher', sourceRole: undefined })),
        'utf8',
      );
      const proposals = new Map([
        [
          'prop-with-field',
          {
            id: 'prop-with-field',
            userId: 'owner',
            catId: 'codex62-sol',
            sourceRole: 'watcher',
            status: 'approved',
            vignettePath: withFieldPath,
            threadId: 'thread-1',
            sourceMessageId: 'msg-1',
            createdAt: 100,
            approvedAt: 200,
            quote: 'q',
          },
        ],
        [
          'prop-legacy-watcher',
          {
            id: 'prop-legacy-watcher',
            userId: 'owner',
            catId: 'codex62-sol',
            sourceRole: 'watcher',
            status: 'approved',
            vignettePath: legacyPath,
            threadId: 'thread-1',
            sourceMessageId: 'msg-1',
            createdAt: 100,
            approvedAt: 200,
            quote: 'q',
          },
        ],
      ]);
      app.addHook('preHandler', async (request) => {
        request.sessionUserId = 'owner';
      });
      await app.register(tasteBrowseRoutes, {
        ownerUserId: 'owner',
        tasteRepository: { canonicalRoot: () => root, approvalLockKey: () => 'unused' },
        readObservatory: async () => ({ entries: [], coverage: { totalUnverified: 0 }, dimensionHints: null }),
        proposalStore: { get: async (id) => proposals.get(id) ?? null },
        threadStore: { get: async () => null, list: async () => [] },
        messageStore: { getById: async () => null },
      });
      await app.ready();

      const browse = await app.inject({ method: 'GET', url: '/api/memory/taste' });
      assert.equal(browse.statusCode, 200);
      const entries = browse.json().entries;
      assert.equal(entries.length, 2);
      for (const item of entries) {
        assert.equal(item.catId, 'codex62-sol');
        assert.equal(item.sourceRole, 'watcher');
        const detail = await app.inject({
          method: 'GET',
          url: `/api/memory/taste/${item.id}?revision=${encodeURIComponent(item.revision)}`,
        });
        assert.equal(detail.statusCode, 200);
        assert.equal(detail.json().sourceRole, 'watcher');
      }
    } finally {
      await app.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('masks watcher catId on all three TasteMemoryCueSource.read paths for cat audience (including private/taste) while preserving owner audience', async () => {
    const repoRoot = mkdtempSync(join(tmpdir(), 'watcher-taste-cue-'));
    try {
      mkdirSync(join(repoRoot, 'docs/taste/vignettes'), { recursive: true });
      mkdirSync(join(repoRoot, 'private/taste'), { recursive: true });

      // 1) Dimension snapshot: one private/taste watcher vignette + one public watcher vignette
      writeFileSync(
        join(repoRoot, 'private/taste/cognitive-honesty-watcher-priv01.md'),
        formatVignette(
          baseProposal({
            id: 'proposal_watcher_priv01',
            dimension: 'cognitive-honesty',
            privacy: 'sensitive',
            tags: ['诚实边界'],
            takeaway: '私密品味也要对工作猫匿名',
          }),
        ),
        'utf8',
      );
      writeFileSync(
        join(repoRoot, 'docs/taste/vignettes/cognitive-honesty-watcher-pub01.md'),
        formatVignette(
          baseProposal({
            id: 'proposal_watcher_pub01',
            dimension: 'cognitive-honesty',
            privacy: 'public',
            tags: ['诚实边界'],
            takeaway: '公开品味 cue 结构化读口也要对工作猫匿名',
          }),
        ),
        'utf8',
      );

      // 2) Task bundle: populate the bundle's four files with a watcher vignette at the first slot
      for (const [idx, relPath] of F315_WORKSPACE_READABILITY_TASTE_BUNDLE_V1.sourcePaths.entries()) {
        writeFileSync(
          join(repoRoot, relPath),
          formatVignette(
            baseProposal({
              id: `proposal_bundle_${idx}`,
              dimension: 'visual-quality',
              privacy: 'public',
              sourceRole: idx === 0 ? 'watcher' : undefined,
              catId: idx === 0 ? 'codex62-sol' : 'opus55',
              tags: ['用户视角'],
            }),
          ),
          'utf8',
        );
      }

      // 3) Explicit approved trigger (ELI5)
      const eli5Trigger = EXPLICIT_APPROVED_TASTE_TRIGGERS[0];
      writeFileSync(
        join(repoRoot, eli5Trigger.sourcePath),
        formatVignette(
          baseProposal({
            id: 'proposal_watcher_eli5',
            dimension: 'visual-quality',
            privacy: 'public',
            tags: [...eli5Trigger.requiredTags],
            takeaway: '抽象概念用 ELI5 分层图解',
          }),
        ),
        'utf8',
      );

      const repository = {
        canonicalRoot: () => repoRoot,
        approvalLockKey: () => join(repoRoot, 'docs/taste/index.md'),
      };
      const cueSource = new CanonicalTasteMemoryCueSource(repository, 'owner');

      const dimResolved = await cueSource.resolve({
        ownerUserId: 'owner',
        stage: 'review',
        selectedSkill: 'request-review',
        featureId: 'F335',
      });
      assert.ok(dimResolved, 'expected dimension snapshot resolution');

      const bundleResolved = await cueSource.resolveTaskBundle({
        ownerUserId: 'owner',
        stage: 'review',
        selectedSkill: 'request-review',
        featureId: 'F315',
      });
      assert.ok(bundleResolved, 'expected task bundle resolution');
      const watcherBundleSource = bundleResolved.sources[0];

      const explicitResolved = await cueSource.resolveExplicit({
        ownerUserId: 'owner',
        triggerKey: 'ELI5',
      });
      assert.ok(explicitResolved, 'expected explicit ELI5 resolution');

      const tasteReadCases = [
        [
          'taste-dimensions(private+public)',
          {
            ownerUserId: 'owner',
            anchor: `taste-dimensions:${dimResolved.dimensions.join(',')}`,
            expectedRevision: dimResolved.revision,
          },
        ],
        [
          'taste-task-bundle',
          {
            ownerUserId: 'owner',
            anchor: tasteTaskBundleAnchor(bundleResolved.bundleId, watcherBundleSource.sourcePath),
            expectedRevision: watcherBundleSource.revision,
          },
        ],
        [
          'taste-explicit-approved',
          {
            ownerUserId: 'owner',
            anchor: `taste-vignette:${explicitResolved.sourcePath}`,
            expectedRevision: explicitResolved.revision,
          },
        ],
      ];

      const leaked = [];
      for (const [label, req] of tasteReadCases) {
        // Default audience is fail-closed cat
        const catRes = await cueSource.read(req);
        assert.equal(catRes.status, 'ok', `expected ok for cat read of ${label}`);
        if (/codex62-sol/.test(JSON.stringify(catRes))) leaked.push(label);
        if (label === 'taste-explicit-approved') {
          assert.doesNotThrow(() => explicitApprovedTasteDrillPayloadSchema.parse(catRes.payload));
        }
        // Explicit owner audience keeps full watcher attribution
        const ownerRes = await cueSource.read({ ...req, audience: 'owner' });
        assert.equal(ownerRes.status, 'ok', `expected ok for owner read of ${label}`);
        assert.match(JSON.stringify(ownerRes), /codex62-sol/, `owner read of ${label} should preserve watcher catId`);
      }
      assert.deepEqual(leaked, [], `cat-facing TasteMemoryCueSource.read leaked watcher catId: ${leaked.join(', ')}`);
    } finally {
      rmSync(repoRoot, { recursive: true, force: true });
    }
  });
});

describe('Watcher memory attribution — Profile', () => {
  let profileDir;
  beforeEach(() => {
    profileDir = mkdtempSync(join(tmpdir(), 'watcher-profile-attr-'));
  });
  afterEach(() => rmSync(profileDir, { recursive: true, force: true }));

  it('writes sourceRole: watcher in provenance, preserves it in proposal views, and surfaces recorder identity on profile sources', async () => {
    const store = new InMemoryProfileUpdateProposalStore();
    const watcherProposal = await store.create({
      proposalId: 'prop_watcher_corpus',
      sourceThreadId: 'thread-p1',
      sourceInvocationId: 'inv-1',
      sourceCatId: 'codex62-sol',
      sourceRole: 'watcher',
      targetLayer: 'corpus',
      targetPath: 'corpus/shared-facts.md',
      beforeContent: 'old',
      baseContentHash: 'a'.repeat(64),
      afterContent: 'new',
      rationale: '守望猫补充事实',
      signalProvenance: { kind: 'cvo-instructed', sourceThreadId: 'thread-p1', sourceMessageId: 'msg-p1' },
      createdBy: 'owner',
    });
    const { provenancePath } = writeProfileProvenance(watcherProposal, profileDir);
    const provenanceText = readFileSync(provenancePath, 'utf8');
    assert.match(provenanceText, /^- cat: codex62-sol$/m);
    assert.match(provenanceText, /^- sourceRole: watcher$/m);

    // Also simulate a legacy provenance file written before sourceRole was persisted to disk,
    // backed by an approved watcher proposal in the store.
    const legacyProposal = await store.create({
      proposalId: 'prop_legacy_watcher_corpus',
      sourceThreadId: 'thread-p1',
      sourceInvocationId: 'inv-2',
      sourceCatId: 'codex62-sol',
      sourceRole: 'watcher',
      targetLayer: 'corpus',
      targetPath: 'corpus/shared-facts.md',
      beforeContent: 'old',
      baseContentHash: 'b'.repeat(64),
      afterContent: 'new2',
      rationale: '已落地的守望猫事实',
      signalProvenance: { kind: 'cvo-instructed', sourceThreadId: 'thread-p1', sourceMessageId: 'msg-p2' },
      createdBy: 'owner',
    });
    const legacyProvPath = join(profileDir, 'provenance', 'prop_legacy_watcher_corpus-codex62-sol-corpus.md');
    writeFileSync(
      legacyProvPath,
      [
        `# Provenance: profile-update ${legacyProposal.proposalId}`,
        '',
        '- cat: codex62-sol',
        '- layer: corpus',
        '- target: corpus/shared-facts.md',
        '- thread: thread-p1',
        '- rationale: 已落地的守望猫事实',
        '- signalKind: cvo-instructed',
        '- signalSourceThread: thread-p1',
        '- signalSourceMessage: msg-p2',
        '',
      ].join('\n'),
      'utf8',
    );

    const proposalViews = await readProfileMemoryProposals('owner', { targetPath: 'corpus/shared-facts.md' }, store);
    assert.equal(proposalViews.length, 2);
    assert.ok(proposalViews.every((view) => view.sourceCatId === 'codex62-sol' && view.sourceRole === 'watcher'));

    const sourceResponse = await readProfileMemorySource(
      {
        id: 'corpus',
        type: 'profile',
        layer: 'corpus',
        relationshipKey: null,
        uri: 'cat-cafe-profile://corpus/current',
        title: '共同画像',
        status: 'active',
        revision: `sha256:${'a'.repeat(64)}`,
        content: 'new',
        profileDir,
        targetPath: 'corpus/shared-facts.md',
      },
      'owner',
      {
        proposalStore: store,
        threadStore: {
          get: async (id) => (id === 'thread-p1' ? { id, createdBy: 'owner', title: '画像讨论' } : null),
          list: async () => [],
        },
        messageStore: {
          getById: async (id) =>
            id === 'msg-p1' || id === 'msg-p2'
              ? {
                  id,
                  threadId: 'thread-p1',
                  userId: 'owner',
                  content: '原话',
                  timestamp: id === 'msg-p1' ? 1000 : 2000,
                  from: { kind: 'user', userId: 'owner' },
                }
              : null,
        },
      },
    );
    assert.equal(sourceResponse.status, 'ready');
    assert.equal(sourceResponse.sources.length, 2);
    for (const item of sourceResponse.sources) {
      assert.equal(item.recorderCatId, 'codex62-sol');
      assert.equal(item.recorderSourceRole, 'watcher');
    }
  });
});

describe('Watcher memory attribution — Matter', () => {
  let app, evidenceStore, matterMemoryService, threadA, original, correction, credentials;
  beforeEach(async () => {
    ({ app, evidenceStore, matterMemoryService, threadA, original, correction, credentials } =
      await matterCallbackFixture());
    credentials.set('call-watcher', {
      threadId: threadA.id,
      catId: 'codex62-sol',
      toolExecutionPolicy: {
        mode: 'watcher_panel',
        allowedCallbackRoutes: ['POST /api/callbacks/remember', 'POST /api/callbacks/memory-matters/write'],
      },
    });
  });
  afterEach(async () => {
    await app.close();
    await evidenceStore.close();
  });

  it('persists watcher sourceRole alongside catId on matter description, entry summary, write snapshot, and opening directory', async () => {
    const created = await app.inject({
      method: 'POST',
      url: '/api/callbacks/memory-matters/write',
      headers: headers('call-watcher'),
      payload: {
        operation: 'create',
        requestId: 'watcher-create-1',
        title: '守望猫记下的决定',
        description: '守望猫整理的背景说明',
        summary: '守望猫记下的第一条归纳',
        sources: [source(original)],
      },
    });
    assert.equal(created.statusCode, 201, created.body);
    const { matter: createdMatter, writeRef } = created.json();

    const pageRes = await app.inject({
      method: 'GET',
      url: `/api/memory/matters/${createdMatter.matterId}`,
      headers: { 'x-test-owner-session': 'owner-a' },
    });
    assert.equal(pageRes.statusCode, 200);
    const page = pageRes.json();
    assert.deepEqual(page.matter.descriptionAuthor, { kind: 'agent', catId: 'codex62-sol' });
    assert.equal(page.matter.descriptionAuthorRole, 'watcher');
    assert.equal(page.entries.length, 1);
    assert.deepEqual(page.entries[0].summaryAuthor, { kind: 'agent', catId: 'codex62-sol' });
    assert.equal(page.entries[0].summaryAuthorRole, 'watcher');

    // Catalog also carries descriptionAuthorRole
    const catalogRes = await app.inject({
      method: 'GET',
      url: '/api/memory/matters',
      headers: { 'x-test-owner-session': 'owner-a' },
    });
    assert.equal(catalogRes.statusCode, 200);
    assert.equal(catalogRes.json().items[0].descriptionAuthorRole, 'watcher');

    // Write receipt snapshot preserves writerRole and descriptionChange.authorRole
    const receiptRes = await app.inject({
      method: 'GET',
      url: `/api/memory/matters/${createdMatter.matterId}/write-receipt?actorKey=${encodeURIComponent(writeRef.actorKey)}&requestId=${encodeURIComponent(writeRef.requestId)}`,
      headers: { 'x-test-owner-session': 'owner-a' },
    });
    assert.equal(receiptRes.statusCode, 200);
    const receipt = receiptRes.json();
    assert.deepEqual(receipt.writer, { kind: 'agent', catId: 'codex62-sol' });
    assert.equal(receipt.writerRole, 'watcher');
    assert.equal(receipt.descriptionChange.authorRole, 'watcher');
    assert.equal(receipt.entries[0].summaryAuthorRole, 'watcher');

    // Cat reads (/api/callbacks/memory-matters* and opening directory) stay anonymous per #7287 boundary
    const catCatalogRes = await app.inject({
      method: 'GET',
      url: '/api/callbacks/memory-matters',
      headers: headers('call-a'),
    });
    assert.equal(catCatalogRes.statusCode, 200);
    assert.deepEqual(catCatalogRes.json().items[0].descriptionAuthor, { kind: 'system', service: 'watcher-panel' });
    assert.equal(catCatalogRes.json().items[0].descriptionAuthorRole, 'watcher');
    assert.doesNotMatch(catCatalogRes.body, /codex62-sol/);

    const catPageRes = await app.inject({
      method: 'GET',
      url: `/api/callbacks/memory-matters/${createdMatter.matterId}`,
      headers: headers('call-a'),
    });
    assert.equal(catPageRes.statusCode, 200);
    assert.deepEqual(catPageRes.json().matter.descriptionAuthor, { kind: 'system', service: 'watcher-panel' });
    assert.deepEqual(catPageRes.json().entries[0].summaryAuthor, { kind: 'system', service: 'watcher-panel' });
    assert.equal(catPageRes.json().entries[0].summaryAuthorRole, 'watcher');
    assert.doesNotMatch(catPageRes.body, /codex62-sol/);

    // Opening directory reflects watcher role without leaking the underlying catId to cats
    const openingText = await matterOpeningDirectory(
      {
        catalog: async () => ({
          items: [
            {
              ...page.matter,
              entryCount: 1,
              hasThreadSource: true,
            },
          ],
        }),
      },
      'owner-a',
      'codex-astra',
      threadA.id,
    );
    assert.match(openingText, /"descriptionAuthorRole":"watcher"/);
    assert.match(openingText, /作者：守望猫/);
    assert.doesNotMatch(openingText, /codex62-sol/);

    // Ordinary cat editing description clears watcher role; ordinary cat appending entry has no watcher role
    const edited = await app.inject({
      method: 'POST',
      url: '/api/callbacks/memory-matters/write',
      headers: headers('call-a'),
      payload: {
        operation: 'edit',
        requestId: 'ordinary-edit-1',
        matterId: createdMatter.matterId,
        expectedRevision: 1,
        title: '守望猫记下的决定',
        description: '普通猫更新了说明',
      },
    });
    assert.equal(edited.statusCode, 200);
    const appended = await app.inject({
      method: 'POST',
      url: '/api/callbacks/memory-matters/write',
      headers: headers('call-a'),
      payload: {
        operation: 'append',
        requestId: 'ordinary-append-1',
        matterId: createdMatter.matterId,
        expectedRevision: 2,
        summary: '普通猫补充的条目',
        sources: [source(correction)],
      },
    });
    assert.equal(appended.statusCode, 200);

    const updatedPage = (
      await app.inject({
        method: 'GET',
        url: `/api/memory/matters/${createdMatter.matterId}`,
        headers: { 'x-test-owner-session': 'owner-a' },
      })
    ).json();
    assert.deepEqual(updatedPage.matter.descriptionAuthor, { kind: 'agent', catId: 'codex-astra' });
    assert.equal(updatedPage.matter.descriptionAuthorRole, undefined);
    const watcherEntry = updatedPage.entries.find((e) => e.summary === '守望猫记下的第一条归纳');
    const ordinaryEntry = updatedPage.entries.find((e) => e.summary === '普通猫补充的条目');
    assert.equal(watcherEntry.summaryAuthorRole, 'watcher');
    assert.equal(ordinaryEntry.summaryAuthorRole, undefined);
  });

  it('masks underlying watcher catId across every cat-facing MatterMemoryService entry while preserving owner write receipts', async () => {
    const watcherActor = {
      userId: 'owner-a',
      viewer: { type: 'cat', catId: 'codex62-sol' },
      sourceRole: 'watcher',
      invocation: { threadId: threadA.id, triggerMessageId: original.id },
    };
    const catActor = {
      userId: 'owner-a',
      viewer: { type: 'cat', catId: 'codex-astra' },
      invocation: { threadId: threadA.id, triggerMessageId: correction.id },
    };
    const ownerActor = { userId: 'owner-a', viewer: { type: 'user' } };

    // Watcher creates a matter with description + 2 entries so we can test both correct and retire_entry
    const created = await matterMemoryService.write(watcherActor, {
      operation: 'create',
      requestId: 'table-watcher-create',
      title: '守望猫全出口匿名测试',
      description: '守望猫写的页说明',
      summary: '守望猫写的第一条归纳',
      sources: [source(original)],
    });
    const matterId = created.matter.matterId;
    const appendedWatcher = await matterMemoryService.write(watcherActor, {
      operation: 'append',
      requestId: 'table-watcher-append',
      matterId,
      expectedRevision: created.matter.revision,
      summary: '守望猫写的第二条归纳',
      sources: [source(correction)],
    });
    const ownerPage = await matterMemoryService.read(ownerActor, matterId);
    assert.equal(ownerPage.entries.length, 2);
    const [firstEntry, secondEntry] = ownerPage.entries;

    // Trigger readForInvocation so MemoryCueEpisodeStore records real readDetails for readReceipt
    const readScope = {
      ownerUserId: 'owner-a',
      threadId: threadA.id,
      invocationId: 'call-a',
    };
    const readForInvocationPage = await matterMemoryService.readForInvocation(readScope, 'codex-astra', matterId);
    const episodes = new MemoryCueEpisodeStore(evidenceStore.getDb()).listByInvocation('owner-a', threadA.id, 'call-a');
    const matterEpisode = episodes.find((episode) => episode.readDetails?.matterId === matterId);
    assert.ok(matterEpisode?.readDetails, 'expected recorded matter readDetails');

    const catCatalog = await matterMemoryService.catalog(catActor, { threadId: threadA.id });
    rememberOpeningSnapshot(matterMemoryService, catActor, threadA.id, catCatalog);

    // Table of all cat-facing read & discovery entries — assert full JSON never contains codex62-sol
    const catReadEntries = [
      ['project', async () => matterMemoryService.project(catActor, matterId)],
      ['catalog', async () => catCatalog],
      ['read', async () => matterMemoryService.read(catActor, matterId)],
      ['readForInvocation', async () => readForInvocationPage],
      [
        'readReceipt',
        async () => {
          const receipt = await matterMemoryService.readReceipt(
            'owner-a',
            'codex-astra',
            matterEpisode.readDetails,
            true,
          );
          assert.equal(receipt.status, 'current');
          return receipt;
        },
      ],
      [
        'discoverySource',
        async () => {
          const ds = matterMemoryService.discoverySource(catActor, { threadId: threadA.id });
          const { candidates } = await ds.read({ limit: 12 });
          const projected = [];
          for (const candidate of candidates) {
            const admitted = await ds.project(candidate);
            if (!admitted) continue;
            projected.push({ item: admitted.item, page: ds.admittedPage(admitted, catActor) });
          }
          assert.ok(projected.length > 0, 'expected discoverySource to admit watcher matter');
          return projected;
        },
      ],
      [
        'restoreOpeningSnapshot',
        async () => {
          const restored = await restoreOpeningSnapshot(
            matterMemoryService,
            catActor,
            threadA.id,
            new AbortController().signal,
          );
          assert.ok(restored && restored.catalog.items.length > 0, 'expected restored opening snapshot');
          return restored;
        },
      ],
      ['writeSnapshot(cat)', async () => matterMemoryService.writeSnapshot(catActor, matterId, created.writeRef)],
    ];

    const leaked = [];
    for (const [label, run] of catReadEntries) {
      const payload = await run();
      const serialized = JSON.stringify(payload);
      if (/codex62-sol/.test(serialized)) leaked.push(label);
    }
    assert.deepEqual(leaked, [], `cat-facing entries leaked watcher catId: ${leaked.join(', ')}`);

    // Owner-authenticated recall inspection route (/api/threads/.../memory-cues/:cueId/matter)
    // still revalidates consumerCatId permissions/revisions, but returns real watcher attribution for You.
    const ownerRecallRes = await app.inject({
      method: 'GET',
      url: `/api/threads/${encodeURIComponent(threadA.id)}/invocations/call-a/memory-cues/${encodeURIComponent(matterEpisode.cueId)}/matter?catId=codex-astra`,
      headers: { 'x-test-owner-session': 'owner-a' },
    });
    assert.equal(ownerRecallRes.statusCode, 200, ownerRecallRes.body);
    const ownerRecall = ownerRecallRes.json();
    assert.equal(ownerRecall.status, 'current');
    assert.deepEqual(ownerRecall.page.matter.descriptionAuthor, { kind: 'agent', catId: 'codex62-sol' });
    assert.equal(ownerRecall.page.matter.descriptionAuthorRole, 'watcher');
    assert.deepEqual(ownerRecall.page.entries[0].summaryAuthor, { kind: 'agent', catId: 'codex62-sol' });
    assert.equal(ownerRecall.page.entries[0].summaryAuthorRole, 'watcher');

    // Cat-facing write mutations on watcher matter & entries:
    // 1) returned receipts must never leak codex62-sol
    // 2) owner writeSnapshot MUST still preserve watcher attribution on previousEntries / retired entries
    const catCorrect = await matterMemoryService.write(catActor, {
      operation: 'correct',
      requestId: 'table-cat-correct',
      matterId,
      expectedRevision: appendedWatcher.matter.revision,
      entryId: firstEntry.entryId,
      summary: '普通猫更正后的归纳',
      source: source(original),
    });
    assert.doesNotMatch(JSON.stringify(catCorrect), /codex62-sol/, 'write(correct) receipt leaked watcher catId');

    const ownerCorrectSnapshot = await matterMemoryService.writeSnapshot(ownerActor, matterId, catCorrect.writeRef);
    assert.deepEqual(ownerCorrectSnapshot.previousEntries?.[0]?.summaryAuthor, {
      kind: 'agent',
      catId: 'codex62-sol',
    });
    assert.equal(ownerCorrectSnapshot.previousEntries?.[0]?.summaryAuthorRole, 'watcher');
    const catCorrectSnapshot = await matterMemoryService.writeSnapshot(catActor, matterId, catCorrect.writeRef);
    assert.doesNotMatch(JSON.stringify(catCorrectSnapshot), /codex62-sol/);

    const catRetireEntry = await matterMemoryService.write(catActor, {
      operation: 'retire_entry',
      requestId: 'table-cat-retire-entry',
      matterId,
      expectedRevision: catCorrect.matter.revision,
      entryId: secondEntry.entryId,
    });
    assert.doesNotMatch(
      JSON.stringify(catRetireEntry),
      /codex62-sol/,
      'write(retire_entry) receipt leaked watcher catId',
    );

    const ownerRetireEntrySnapshot = await matterMemoryService.writeSnapshot(
      ownerActor,
      matterId,
      catRetireEntry.writeRef,
    );
    assert.deepEqual(ownerRetireEntrySnapshot.entries?.[0]?.summaryAuthor, {
      kind: 'agent',
      catId: 'codex62-sol',
    });
    assert.equal(ownerRetireEntrySnapshot.entries?.[0]?.summaryAuthorRole, 'watcher');
    const catRetireEntrySnapshot = await matterMemoryService.writeSnapshot(catActor, matterId, catRetireEntry.writeRef);
    assert.doesNotMatch(JSON.stringify(catRetireEntrySnapshot), /codex62-sol/);

    // Also cover edit (title-only, description still watcher) & retire
    const catEditTitle = await matterMemoryService.write(catActor, {
      operation: 'edit',
      requestId: 'table-cat-edit-title',
      matterId,
      expectedRevision: catRetireEntry.matter.revision,
      title: '守望猫全出口匿名测试（改标题）',
      description: '守望猫写的页说明',
    });
    assert.doesNotMatch(JSON.stringify(catEditTitle), /codex62-sol/);

    const catRetire = await matterMemoryService.write(catActor, {
      operation: 'retire',
      requestId: 'table-cat-retire',
      matterId,
      expectedRevision: catEditTitle.matter.revision,
    });
    assert.doesNotMatch(JSON.stringify(catRetire), /codex62-sol/);
  });
});
