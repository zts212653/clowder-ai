import './helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { describe, it, test } from 'node:test';
import { MessageStore } from '../dist/domains/cats/services/stores/ports/MessageStore.js';
import { ThreadStore } from '../dist/domains/cats/services/stores/ports/ThreadStore.js';
import { resolveAuthorizedExplorationProgram } from '../dist/infrastructure/capability-evolution/read-model/program-exploration-access.js';
import { readPublishedExplorationMedia } from '../dist/infrastructure/capability-evolution/read-model/program-exploration-media.js';
import { readPreparationEvidence } from '../dist/infrastructure/capability-evolution/read-model/program-preparation-evidence.js';
import {
  experimentRef,
  explorationFixture,
  id,
  objectRef,
  source,
} from './capability-evolution-exploration.helper.mjs';
import { objectBody } from './helpers/capability-evolution-preparation-bodies.js';
import { adaptMessageStore } from './helpers/message-from-fixtures.js';

describe('preparation-message', () => {
  const PROGRAM_ID = 'evolution-program:0123456789abcdef0123456789abcdef';
  const source = { ownerFeatureId: 'F117', ownerStateRef: 'message:source', version: 'v1' };

  function draft() {
    return {
      schemaVersion: 1,
      programId: PROGRAM_ID,
      section: 'object_map',
      title: 'PM capability candidates',
      authorCatId: 'codex-sol',
      dependsOn: [],
      body: {
        kind: 'object_map',
        goalStatement: '让 PM Agent 专业地推进项目，只在必要时请人介入',
        summary: 'Candidates are investigation directions, not write authority.',
        items: [
          {
            itemId: 'environment',
            label: 'Environment',
            scope: 'Current project environment',
            why: 'Separate environment failure from PM behavior.',
            modifiability: {
              state: 'not_modifiable_this_round',
              reason: 'The paired comparison freezes this environment.',
              basisRefs: [source],
            },
            sourceRefs: [source],
            nextAction: 'Keep it fixed while testing another primary variable.',
          },
        ],
        unknowns: ['No customer system is connected.'],
        nextAction: 'Inspect candidate owners and current versions.',
      },
    };
  }

  describe('F117 protected F311 preparation submission carrier', () => {
    it('derives one canonical revision independent of object key order and changes on content edits', async () => {
      const { deriveEvolutionPreparationSubmissionRevision } = await import(
        '../dist/domains/cats/services/stores/ports/MessageStore.js'
      );
      const first = draft();
      const reordered = {
        body: first.body,
        dependsOn: first.dependsOn,
        authorCatId: first.authorCatId,
        title: first.title,
        section: first.section,
        programId: first.programId,
        schemaVersion: first.schemaVersion,
      };
      assert.equal(
        deriveEvolutionPreparationSubmissionRevision(first),
        deriveEvolutionPreparationSubmissionRevision(reordered),
      );
      assert.notEqual(
        deriveEvolutionPreparationSubmissionRevision(first),
        deriveEvolutionPreparationSubmissionRevision({ ...first, title: 'Changed title' }),
      );
    });

    it('keeps the authoritative carrier immutable across generic host and stream extra patches', async () => {
      const { MessageStore, deriveEvolutionPreparationSubmissionRevision } = await import(
        '../dist/domains/cats/services/stores/ports/MessageStore.js'
      );
      const store = adaptMessageStore(new MessageStore());
      const payload = draft();
      const submission = { ...payload, revision: deriveEvolutionPreparationSubmissionRevision(payload) };
      const stored = store.append({
        userId: 'operator',
        threadId: 'thread-preparation',
        catId: 'codex-sol',
        content: '已提交 PM capability candidates 准备修订。',
        mentions: [],
        origin: 'callback',
        timestamp: 1,
        extra: { evolutionPreparationSubmissionV1: submission },
      });

      store.updateExtra(stored.id, {
        evolutionPreparationSubmissionV1: { ...submission, title: 'malicious generic patch' },
        tracing: { traceId: 'trace', spanId: 'span' },
      });
      store.augmentStreamMetadata(stored.id, {
        extra: { evolutionPreparationSubmissionV1: { ...submission, title: 'malicious stream patch' } },
      });
      const reread = store.getById(stored.id);
      assert.deepEqual(reread?.extra?.evolutionPreparationSubmissionV1, submission);
      assert.deepEqual(reread?.extra?.tracing, { traceId: 'trace', spanId: 'span' });
    });

    it('rejects a preparation carrier whose authenticated cat author does not match', async () => {
      const { MessageStore, deriveEvolutionPreparationSubmissionRevision } = await import(
        '../dist/domains/cats/services/stores/ports/MessageStore.js'
      );
      const payload = draft();
      const submission = { ...payload, revision: deriveEvolutionPreparationSubmissionRevision(payload) };
      assert.throws(() =>
        adaptMessageStore(new MessageStore()).append({
          userId: 'operator',
          threadId: 'thread-preparation',
          catId: 'codex-terra',
          content: 'spoof',
          mentions: [],
          timestamp: 1,
          extra: { evolutionPreparationSubmissionV1: submission },
        }),
      );
    });
  });
});

describe('preparation-object-sources', () => {
  test('object source reading preserves exact refs and fences missing, foreign and unsupported evidence', async () => {
    const messageStore = new MessageStore();
    const threadStore = new ThreadStore();
    const thread = await threadStore.create('operator', 'Exact sources', '/repo');
    const message = messageStore.append({
      userId: 'operator',
      threadId: thread.id,
      from: { kind: 'agent', catId: 'codex-astra' },
      content: 'Original method boundary',
      mentions: [],
      timestamp: 1,
    });
    const body = objectBody();
    const source = { ownerFeatureId: 'F117', ownerStateRef: `message:${message.id}` };
    const historical = { ownerFeatureId: 'F311', ownerStateRef: `git:${'a'.repeat(40)}:method/old.md` };
    body.items[0].sourceRefs = [source, historical];
    const before = structuredClone(body);
    const dependencies = { messageStore, threadStore };
    const [read] = await readPreparationEvidence(body, 'operator', dependencies);
    assert.equal(read?.sourceKey, body.items[0].itemId);
    assert.deepEqual(read.refs[0], { ref: source, status: 'available', threadId: thread.id, messageId: message.id });
    assert.deepEqual(read.refs[1], { ref: historical, status: 'unverified' });
    assert.equal(read.status, 'unverified');
    const [foreign] = await readPreparationEvidence(body, 'other-user', dependencies);
    assert.equal(foreign.refs[0].status, 'unavailable');
    assert.equal(foreign.refs[0].threadId, undefined);
    messageStore.softDelete(message.id, 'operator');
    const [missing] = await readPreparationEvidence(body, 'operator', dependencies);
    assert.equal(missing.refs[0].status, 'unavailable');
    assert.equal(missing.refs[0].messageId, undefined);
    assert.deepEqual(body, before);
  });
});

describe('media-owner-port', () => {
  test('the shared F311 media reader preserves exact record/media identity, owner authorization and original bytes', async () => {
    const bytes = Buffer.from('owner-published-original');
    const digest = createHash('sha256').update(bytes).digest('hex');
    const mediaRef = source('media-original', digest);
    const media = {
      mediaRef,
      kind: 'image',
      contentType: 'image/png',
      label: '原实验截图',
      provenance: 'original',
      sourceRecordRef: source('actual-response'),
    };
    const publication = explorationFixture({ withDetail: true, media }),
      before = structuredClone(publication);
    let workspace = 'user:operator',
      lookups = 0,
      mediaReads = 0;
    const deps = {
      service: { get: async () => ({ program: { programId: id, workspaceId: workspace, objectRef, sequence: 3 } }) },
      adapterRegistry: {
        resolve: () => {
          lookups++;
          return {
            status: 'resolved',
            adapter: {
              explorationReview: async () => publication,
              explorationMedia: async (input) => {
                mediaReads++;
                return { status: 'resolved', mediaRef: input.mediaRef, kind: 'image', contentType: 'image/png', bytes };
              },
            },
          };
        },
      },
    };
    await assert.rejects(resolveAuthorizedExplorationProgram(deps, id, 'other'), (error) => error.status === 404);
    assert.equal(lookups, 0);
    const target = { experimentRef, recordRef: source('record'), mediaRef };
    const resolved = await resolveAuthorizedExplorationProgram(deps, id, 'operator');
    const read = await readPublishedExplorationMedia(resolved, target);
    assert.deepEqual(read.bytes, bytes);
    assert.deepEqual(read.media, media);
    await assert.rejects(
      readPublishedExplorationMedia(resolved, { ...target, mediaRef: source('different-original', digest) }),
      (error) => error.status === 404,
    );
    await assert.rejects(
      readPublishedExplorationMedia(resolved, { ...target, recordRef: source('different-record') }),
      (error) => error.status === 404,
    );
    assert.equal(mediaReads, 1, 'same bytes never merge distinct source objects');
    workspace = 'user:other';
    await assert.rejects(resolveAuthorizedExplorationProgram(deps, id, 'operator'), (error) => error.status === 404);
    assert.deepEqual(
      publication,
      before,
      'reading for collaboration cannot change the experiment or its media evidence',
    );
  });
});
