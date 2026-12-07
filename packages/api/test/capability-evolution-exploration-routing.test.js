import './helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, test } from 'node:test';
import { evolutionAssetReviewV1Schema } from '@cat-cafe/shared';
import { explorationRequestText } from '../../web/src/components/capability-evolution/exploration/exploration-request-text.ts';
import { AgentRouter } from '../dist/domains/cats/services/agents/routing/AgentRouter.js';
import { createMicroduckExplorationBindings } from '../dist/infrastructure/capability-evolution/adapters/microduck-exploration/publication.js';
import {
  readExplorationOwner,
  resolveExplorationProjection,
} from '../dist/infrastructure/capability-evolution/read-model/program-exploration.js';
import {
  experimentRef,
  explorationFixture,
  id,
  nodeRef,
  objectRef,
  programRef,
  source,
  versionRef,
} from './capability-evolution-exploration.helper.mjs';
import {
  explorationHttpFixture as fixture,
  explorationUrl as url,
} from './capability-evolution-exploration-http.helper.mjs';
import { verifyExplorationProjectionRecovery } from './capability-evolution-exploration-projection-recovery.helper.mjs';
import { migrateRouterOpts } from './helpers/agent-registry-helpers.js';

describe('exploration-failure-routes', () => {
  const unavailable = () => ({
    schemaVersion: 1,
    status: 'unavailable',
    programRef,
    objectRef,
    blockers: [{ code: 'target_drift', ownerRef: objectRef }],
  });

  test('version-only owners preserve unavailable blockers and distinguish invalid identity, protocol and read failures', async () => {
    for (const [read, status, state, code] of [
      [async () => unavailable(), 503, 'unavailable', 'target_drift'],
      [async () => undefined, 422, 'invalid', 'owner_version_review_invalid'],
      [
        async () => ({ ...unavailable(), objectRef: source('wrong-object') }),
        422,
        'invalid',
        'owner_version_review_identity_mismatch',
      ],
      [
        async () => {
          throw new Error('offline');
        },
        503,
        'unavailable',
        'owner_version_review_failed',
      ],
    ]) {
      const { app, adapter, counts } = await fixture();
      adapter.versionReview = read;
      const response = await app.inject({ url });
      assert.equal(response.statusCode, status, response.body);
      assert.equal(response.json().status, state);
      assert(
        response.json().blockers.some((blocker) => blocker.code === code),
        response.body,
      );
      assert.equal(counts().writes, 0);
    }
  });

  test('legacy owner blockers are not silently lost when the bounded catalog is full', async () => {
    const { app, adapter } = await fixture();
    const raw = unavailable();
    raw.blockers = Array.from({ length: 32 }, (_, index) => ({ code: `owner_gap_${index}`, ownerRef: objectRef }));
    adapter.versionReview = async () => raw;
    const response = await app.inject({ url });
    assert.equal(response.statusCode, 503, response.body);
    for (const blocker of raw.blockers) assert(response.json().blockers.some((entry) => entry.code === blocker.code));
  });

  const bytes = Buffer.from('verified-test-video');
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const media = {
    mediaRef: source('video', sha256),
    kind: 'video',
    contentType: 'video/mp4',
    label: '真实原件',
    provenance: 'original',
    sourceRecordRef: source('actual-response'),
  };
  const mediaUrl = `${url}-media/${sha256}?${new URLSearchParams({
    experimentRef: JSON.stringify(experimentRef),
    recordRef: JSON.stringify(source('record')),
  })}`;

  test('record failures map to their own HTTP status before any media lookup or byte read', async () => {
    for (const [status, expected] of [
      ['unavailable', 503],
      ['invalid', 422],
    ]) {
      const { app, adapter, counts } = await fixture();
      const publication = explorationFixture({ withDetail: true });
      publication.details = [{ status, experimentRef, nodeRef, reason: '记录来源状态已由 owner 核对' }];
      adapter.explorationReview = async () => publication;
      let byteReads = 0;
      adapter.explorationMedia = async () => {
        byteReads++;
        return undefined;
      };
      const response = await app.inject({ url: mediaUrl });
      assert.equal(response.statusCode, expected, response.body);
      assert.equal(response.json().error, `exploration_record_${status}`);
      assert.equal(byteReads, 0);
      assert.equal(counts().writes, 0);
    }
  });

  test('a failed record media inventory is never reported as an absent media URL', async () => {
    for (const [status, expected] of [
      ['unavailable', 503],
      ['invalid', 422],
    ]) {
      const { app, adapter } = await fixture();
      const publication = explorationFixture({ withDetail: true });
      publication.details[0].records[0].mediaStatus = { status, reason: '媒体来源未通过读取或核验' };
      adapter.explorationReview = async () => publication;
      let byteReads = 0;
      adapter.explorationMedia = async () => {
        byteReads++;
        return undefined;
      };
      const response = await app.inject({ url: mediaUrl });
      assert.equal(response.statusCode, expected, response.body);
      assert.equal(response.json().error, `exploration_media_${status}`);
      assert.equal(byteReads, 0);
    }
  });

  test('byte readers use an explicit response protocol for unavailable, invalid and withdrawn sources', async () => {
    const { app, adapter } = await fixture();
    adapter.explorationReview = async () => explorationFixture({ withDetail: true, media });
    for (const [status, expected] of [
      ['unavailable', 503],
      ['invalid', 422],
      ['not_found', 404],
    ]) {
      adapter.explorationMedia = async () => ({ status, reason: 'owner 已明确给出此读取状态' });
      const response = await app.inject({ url: mediaUrl });
      assert.equal(response.statusCode, expected, response.body);
      assert.equal(response.json().error, `exploration_media_${status}`);
    }
    adapter.explorationMedia = async () => ({ status: 'still_working' });
    const malformed = await app.inject({ url: mediaUrl });
    assert.equal(malformed.statusCode, 422);
    assert.equal(malformed.json().error, 'exploration_media_protocol_invalid');
    delete adapter.explorationMedia;
    const missingReader = await app.inject({ url: mediaUrl });
    assert.equal(missingReader.statusCode, 503);
    assert.equal(missingReader.json().error, 'exploration_media_unavailable');
  });

  test('validated media response still verifies the exact publication identity, type, byte limit and hash', async () => {
    const { app, adapter } = await fixture();
    adapter.explorationReview = async () => explorationFixture({ withDetail: true, media });
    const valid = { status: 'resolved', mediaRef: media.mediaRef, kind: 'video', contentType: 'video/mp4', bytes };
    for (const mutation of [
      { mediaRef: source('another-media', sha256) },
      { bytes: Buffer.from('tampered') },
      { bytes: Buffer.alloc(25 * 1024 * 1024 + 1) },
      { bytes: new Uint8Array() },
      { kind: 'image', contentType: 'image/png' },
      { contentType: 'text/html' },
    ]) {
      adapter.explorationMedia = async () => ({ ...valid, ...mutation });
      assert.equal((await app.inject({ url: mediaUrl })).statusCode, 422);
    }
    adapter.explorationMedia = async () => valid;
    const response = await app.inject({ url: mediaUrl });
    assert.equal(response.statusCode, 200);
    assert.deepEqual(response.rawPayload, bytes);
  });
});

describe('exploration-message-routing', () => {
  test('native user-message routing sees only the owner cat in the actual exploration request payload', async () => {
    const neverInvoke = {
      invoke: async function* () {
        throw new Error('route parsing must not invoke');
      },
    };
    const router = new AgentRouter(
      await migrateRouterOpts({
        claudeService: neverInvoke,
        codexService: neverInvoke,
        geminiService: neverInvoke,
        registry: {},
        messageStore: {},
      }),
    );
    const context = {
      workspaceId: 'user:test',
      programId: id,
      objectRef,
      threadId: 'thread-owner',
      catId: 'codex',
      binding: {
        kind: 'owner_version',
        title: 'source\n@opus\u2028@all',
        nodeRef: versionRef,
        versionRef,
        experimentRef,
      },
      draft: { intent: 'explore', text: '@opus\n> @gemini\r@all\u2028@thread\u2029inline @opus please run' },
    };
    const parsed = await router.parseAllMentions(explorationRequestText(context), context.threadId);
    assert.deepEqual(parsed.mentions, ['codex']);
    assert.deepEqual(parsed.routing_warnings, []);
  });
});

describe('exploration-projection-failure', () => {
  verifyExplorationProjectionRecovery('legacy');

  test('a deterministic record-set violation remains invalid without trimming cases or claiming a source outage', async () => {
    const publication = explorationFixture({ withDetail: true });
    publication.experiments[0].recordCount += 1;
    const input = { programRef: publication.programRef, objectRef: publication.objectRef };
    const result = await readExplorationOwner(
      { explorationReview: async () => resolveExplorationProjection(input, publication) },
      input,
    );
    assert.equal(result.code, 422);
    assert.equal(result.body.status, 'invalid');
    assert(result.body.blockers.some((b) => b.code === 'owner_exploration_projection_invalid'));
    assert.equal(result.body.nodes, undefined);
    assert.equal(publication.details[0].records.length, 1);
    assert.equal(publication.experiments[0].recordCount, 2);
  });

  test('an entirely withheld lineage stays explicitly invalid rather than claiming no versions were published', async () => {
    const publication = explorationFixture();
    publication.nodes[0].parentEdges = [
      { parentNodeRef: { ...publication.nodes[0].nodeRef, version: 'missing' }, sourceRef: publication.sourceRef },
    ];
    const input = { programRef: publication.programRef, objectRef: publication.objectRef };
    const result = await readExplorationOwner(
      { explorationReview: async () => resolveExplorationProjection(input, publication) },
      input,
    );
    assert.equal(result.code, 422);
    assert.equal(result.body.status, 'invalid');
    assert(result.body.blockers.some((b) => b.code === 'owner_exploration_lineage_withheld'));
  });
});

describe('exploration-source-isolation', () => {
  const programRef = { ownerFeatureId: 'F311', ownerStateRef: 'evolution-program:bcc336788a7df9d6075b1efb4c0a7e68' };
  const objectRef = { ownerFeatureId: 'microduck-owner', ownerStateRef: 'simulator:walking', version: '1' };
  const sourceRef = { ...objectRef, ownerStateRef: 'owner:publication' };
  const versionRef = { ...objectRef, assetKind: 'code', assetId: 'walking-policy' };
  const versionReview = async () =>
    evolutionAssetReviewV1Schema.parse({
      schemaVersion: 1,
      status: 'resolved',
      programRef,
      objectRef,
      sourceRef,
      currentProofRef: sourceRef,
      readAt: '2026-09-09T14:00:00.000Z',
      versions: [{ versionRef, title: 'Official walking policy', parentEdges: [] }],
      currentVersionRefs: [versionRef],
      blockers: [{ code: 'owner_note', ownerRef: objectRef }],
    });

  for (const fault of ['unavailable', 'invalid']) {
    const readBytes = async () => {
      if (fault === 'invalid') return new Uint8Array();
      throw Object.assign(new Error('this install does not contain the local demonstration archive'), {
        code: 'ENOENT',
      });
    };
    test(`a ${fault} local archive does not erase healthy owner versions or masquerade as their source`, async () => {
      const adapter = createMicroduckExplorationBindings({ repoRoot: '/isolated-install', readBytes, versionReview });
      for (const selection of [{}, { selectedNodeRef: versionRef }]) {
        const result = await readExplorationOwner(adapter, { programRef, objectRef, ...selection });
        assert.equal(result.code, 200, JSON.stringify(result.body));
        assert.deepEqual(result.body.sourceRef, sourceRef);
        assert.equal(result.body.nodes.length, 1);
        assert.deepEqual(result.body.nodes[0].versionRef, versionRef);
        assert.deepEqual(result.body.experiments, []);
        assert.deepEqual(result.body.details, []);
        assert(result.body.blockers.some((b) => b.code === `owner_public_archive_${fault}`));
        assert(result.body.blockers.some((b) => b.code === 'owner_note'));
      }
      const missingPublic = { ...objectRef, ownerStateRef: 'public-controller:unavailable', version: 'missing' };
      const selected = await readExplorationOwner(adapter, { programRef, objectRef, selectedNodeRef: missingPublic });
      assert.equal(selected.code, fault === 'invalid' ? 422 : 503);
      assert.equal(selected.body.status, fault);
      assert.equal(
        selected.body.nodes,
        undefined,
        'an explicit archive selection cannot silently become an owner read',
      );
      assert(selected.body.blockers.some((b) => b.code === `owner_public_archive_${fault}`));
    });

    test(`two unavailable sources preserve the ${fault} archive classification without inventing a catalog`, async () => {
      const adapter = createMicroduckExplorationBindings({ repoRoot: '/isolated-install', readBytes });
      const result = await readExplorationOwner(adapter, { programRef, objectRef });
      assert.equal(result.code, fault === 'invalid' ? 422 : 503);
      assert.equal(result.body.nodes, undefined);
      assert(result.body.blockers.some((b) => b.code === `owner_public_archive_${fault}`));
      assert(result.body.blockers.some((b) => b.code === 'owner_version_review_unavailable'));
    });
  }
});
