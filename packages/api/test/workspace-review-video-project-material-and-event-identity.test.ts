import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { type VideoProjectDocumentV1, type VideoProjectReviewTarget } from '@cat-cafe/shared';
import { ArtifactReviewStore } from '../src/domains/collaborative-content/artifact-review/storage/store.js';
import { VideoProjectReviewService } from '../src/domains/collaborative-content/workspace-review/video-project-review-service.js';
import { ProjectContentOwnerService } from '../src/domains/video-studio/content-owner/service.js';
import { VideoProjectAssetIndex } from '../src/domains/video-studio/project/asset-index.js';
import { VideoProjectService } from '../src/domains/video-studio/project/service.js';
import { projectDocumentFixture, projectHumanFixture as realPrincipal } from './helpers/video-project-fixture.js';
import { contentRef, fixture, principal, region } from './workspace-review-video-project.fixture.js';

describe('event-correspondence', () => {
  const targets = [
    { kind: 'project' },
    { kind: 'segment', segmentId: 'shot-1' },
    { kind: 'moment', tick: 50, timebase: { numerator: 1, denominator: 30 }, visualUseId: 'visual-1' },
  ] as const;

  for (const target of targets)
    test(`same-position audio ID swap cannot name unchanged A after unrelated C changes (${target.kind})`, async () => {
      const f = await fixture();
      try {
        const before = f.projects.snapshots.get(1)!;
        const base = before.assets[0]!.versions[0]!;
        before.assets.push({
          id: 'audio',
          name: 'Dialogue',
          kind: 'audio',
          versions: ['a', 'b', 'c'].map((letter) => ({
            ...base,
            id: `audio-${letter}-v1`,
            mediaType: 'audio/mpeg',
            sha256: `sha256:${letter.repeat(64)}`,
            locator: { kind: 'workspace', rootId: 'registered-root', path: `${letter}.mp3` },
          })),
        });
        before.timeline.events = ['a', 'b', 'c'].map((letter) => ({
          id: `event-${letter}`,
          kind: 'audio',
          startTick: 0,
          durationTicks: 100,
          assetVersionRef: `audio-${letter}-v1`,
        }));
        const reviews = f.service();
        const opened = await reviews.prepare({ principal, contentRef, operationId: 'prepare' });
        const marked = await reviews.annotate({
          principal,
          reviewId: opened.review.reviewId,
          expectedRevision: 1,
          operationId: 'mark',
          body: 'Replace audio A',
          target,
        });
        const changed = (await f.projects.load({ principal, contentRef })).document;
        changed.assets[1]!.versions.push({ ...changed.assets[1]!.versions[0]!, id: 'audio-a-v2' });
        changed.assets[1]!.versions.push({
          ...changed.assets[1]!.versions[2]!,
          id: 'audio-c-v2',
          sha256: `sha256:${'d'.repeat(64)}`,
        });
        changed.timeline.events[0]!.id = 'event-b';
        changed.timeline.events[0]!.assetVersionRef = 'audio-a-v2';
        changed.timeline.events[1]!.id = 'event-a';
        changed.timeline.events[2]!.assetVersionRef = 'audio-c-v2';
        const receipt = await f.projects.save(changed, 'swap-with-c-change');
        await assert.rejects(
          reviews.act({
            principal,
            reviewId: opened.review.reviewId,
            expectedRevision: marked.review.revision,
            operationId: 'address',
            action: {
              kind: 'addressed',
              annotationId: marked.review.annotations[0]!.id,
              result: { assetVersionRef: 'audio-a-v2', ownerRevision: receipt.ownerRevision },
            },
          }),
          { code: 'invalid_action' },
        );
      } finally {
        await f.cleanup();
      }
    });
});

describe('event-identity-index', () => {
  const targets = [
    { kind: 'project' },
    { kind: 'segment', segmentId: 'C01' },
    { kind: 'moment', tick: 50, timebase: { numerator: 1, denominator: 30 } },
  ] as const;

  async function setup() {
    const root = await mkdtemp(join(tmpdir(), 'f326-real-event-position-'));
    const store = new ArtifactReviewStore(join(root, 'artifact-reviews.sqlite'));
    const assets = new VideoProjectAssetIndex({
      resolveRoot: async (rootId) => ({ root, canonicalWorktreeId: rootId }),
    });
    const doc = structuredClone(projectDocumentFixture);
    const versions = [];
    for (const letter of ['a', 'b', 'c', 'd']) {
      await writeFile(join(root, `${letter}.mp3`), Buffer.from(`encoded-audio-${letter}`));
      const observed = await assets.inspect({ kind: 'workspace', rootId: 'test-root', path: `${letter}.mp3` });
      versions.push({
        id: `audio-${letter}-v1`,
        mediaType: 'audio/mpeg',
        ...observed,
        recordedAt: doc.origin.at,
        origin: doc.origin,
      });
    }
    doc.assets.push({ id: 'audio', name: 'Dialogue', kind: 'audio', versions });
    doc.timeline.events = ['b', 'a', 'c'].map((letter) => ({
      id: `event-${letter}`,
      kind: 'audio',
      startTick: 0,
      durationTicks: 100,
      assetVersionRef: `audio-${letter}-v1`,
    }));
    const owner = new ProjectContentOwnerService({ dataDir: join(root, 'owner') });
    const projects = new VideoProjectService({ owner, ownerUserId: realPrincipal.userId, assets });
    const created = await projects.create({ principal: realPrincipal, operationId: 'create', document: doc });
    const reviews = new VideoProjectReviewService({ store: store.ledgers, projects });
    return {
      root,
      store,
      projects,
      reviews,
      contentRef: created.contentRef,
      async cleanup() {
        store.close();
        await rm(root, { recursive: true, force: true });
      },
    };
  }

  for (const target of targets)
    test(`real owner same-position audio IDs cannot borrow sibling change ${target.kind}`, async () => {
      const f = await setup();
      try {
        const opened = await f.reviews.prepare({
          principal: realPrincipal,
          contentRef: f.contentRef,
          operationId: 'prepare',
        });
        const marked = await f.reviews.annotate({
          principal: realPrincipal,
          reviewId: opened.review.reviewId,
          expectedRevision: 1,
          operationId: 'mark',
          body: 'Replace A',
          target,
        });
        const changed = (await f.projects.load({ principal: realPrincipal, contentRef: f.contentRef })).document;
        const a = changed.assets[0]!.versions.find((v) => v.id === 'audio-a-v1')!;
        changed.assets[0]!.versions.push({ ...a, id: 'audio-a-v2' });
        changed.timeline.events[0]!.id = 'event-a';
        changed.timeline.events[1]!.id = 'event-b';
        changed.timeline.events[1]!.assetVersionRef = 'audio-a-v2';
        changed.timeline.events[2]!.assetVersionRef = 'audio-d-v1';
        const receipt = await f.projects.save({
          principal: realPrincipal,
          contentRef: f.contentRef,
          expectedOwnerRevision: 1,
          operationId: 'swap-plus-c-bytes',
          document: changed,
        });
        await assert.rejects(
          f.reviews.act({
            principal: realPrincipal,
            reviewId: opened.review.reviewId,
            expectedRevision: marked.review.revision,
            operationId: 'address',
            action: {
              kind: 'addressed',
              annotationId: marked.review.annotations[0]!.id,
              result: { assetVersionRef: 'audio-a-v2', ownerRevision: receipt.ownerRevision },
            },
          }),
          { code: 'invalid_action' },
        );
      } finally {
        await f.cleanup();
      }
    });

  for (const operation of ['insert-before', 'insert-after', 'move-before', 'move-after'] as const)
    for (const target of targets)
      for (const branch of ['receipt', 'asset'] as const)
        test(`real owner stable audio ID ${operation} with own bytes ${target.kind} ${branch}`, async () => {
          const f = await setup();
          try {
            const opened = await f.reviews.prepare({
              principal: realPrincipal,
              contentRef: f.contentRef,
              operationId: 'prepare',
            });
            const marked = await f.reviews.annotate({
              principal: realPrincipal,
              reviewId: opened.review.reviewId,
              expectedRevision: 1,
              operationId: 'mark',
              body: 'Replace A',
              target,
            });
            const changed = (await f.projects.load({ principal: realPrincipal, contentRef: f.contentRef })).document;
            const own = changed.timeline.events.find((event) => event.id === 'event-a')!;
            own.assetVersionRef = 'audio-d-v1';
            if (operation === 'insert-before' || operation === 'insert-after') {
              changed.timeline.events.splice(operation === 'insert-before' ? 1 : 2, 0, {
                id: 'new-event',
                kind: 'audio',
                startTick: 0,
                durationTicks: 100,
                assetVersionRef: 'audio-c-v1',
              });
            } else {
              changed.timeline.events =
                operation === 'move-before'
                  ? [own, changed.timeline.events[0]!, changed.timeline.events[2]!]
                  : [changed.timeline.events[0]!, changed.timeline.events[2]!, own];
            }
            const receipt = await f.projects.save({
              principal: realPrincipal,
              contentRef: f.contentRef,
              expectedOwnerRevision: 1,
              operationId: operation,
              document: changed,
            });
            const result =
              branch === 'receipt'
                ? {
                    contentRef: receipt.contentRef,
                    ownerRevision: receipt.ownerRevision,
                    blobDigest: receipt.blobDigest,
                    operationId: receipt.operationId,
                  }
                : { assetVersionRef: 'audio-d-v1', ownerRevision: receipt.ownerRevision };
            await assert.doesNotReject(
              f.reviews.act({
                principal: realPrincipal,
                reviewId: opened.review.reviewId,
                expectedRevision: marked.review.revision,
                operationId: 'address',
                action: { kind: 'addressed', annotationId: marked.review.annotations[0]!.id, result },
              }),
            );
          } finally {
            await f.cleanup();
          }
        });
});

describe('event-insertion-index', () => {
  const targets = [
    { kind: 'project' },
    { kind: 'segment', segmentId: 'C01' },
    { kind: 'moment', tick: 50, timebase: { numerator: 1, denominator: 30 } },
  ] as const;

  async function setup() {
    const root = await mkdtemp(join(tmpdir(), 'f326-real-event-position-'));
    const store = new ArtifactReviewStore(join(root, 'artifact-reviews.sqlite'));
    const assets = new VideoProjectAssetIndex({
      resolveRoot: async (rootId) => ({ root, canonicalWorktreeId: rootId }),
    });
    const doc = structuredClone(projectDocumentFixture);
    const versions = [];
    for (const letter of ['a', 'b', 'c', 'd']) {
      await writeFile(join(root, `${letter}.mp3`), Buffer.from(`encoded-audio-${letter}`));
      const observed = await assets.inspect({ kind: 'workspace', rootId: 'test-root', path: `${letter}.mp3` });
      versions.push({
        id: `audio-${letter}-v1`,
        mediaType: 'audio/mpeg',
        ...observed,
        recordedAt: doc.origin.at,
        origin: doc.origin,
      });
    }
    doc.assets.push({ id: 'audio', name: 'Dialogue', kind: 'audio', versions });
    doc.timeline.events = ['b', 'a', 'c'].map((letter) => ({
      id: `event-${letter}`,
      kind: 'audio',
      startTick: 0,
      durationTicks: 100,
      assetVersionRef: `audio-${letter}-v1`,
    }));
    const owner = new ProjectContentOwnerService({ dataDir: join(root, 'owner') });
    const projects = new VideoProjectService({ owner, ownerUserId: realPrincipal.userId, assets });
    const created = await projects.create({ principal: realPrincipal, operationId: 'create', document: doc });
    const reviews = new VideoProjectReviewService({ store: store.ledgers, projects });
    return {
      root,
      store,
      projects,
      reviews,
      contentRef: created.contentRef,
      async cleanup() {
        store.close();
        await rm(root, { recursive: true, force: true });
      },
    };
  }

  for (const target of targets)
    test(`real owner event ID swap cannot borrow unrelated insertion ${target.kind}`, async () => {
      const f = await setup();
      try {
        const opened = await f.reviews.prepare({
          principal: realPrincipal,
          contentRef: f.contentRef,
          operationId: 'prepare',
        });
        const marked = await f.reviews.annotate({
          principal: realPrincipal,
          reviewId: opened.review.reviewId,
          expectedRevision: 1,
          operationId: 'mark',
          body: 'Replace A',
          target,
        });
        const changed = (await f.projects.load({ principal: realPrincipal, contentRef: f.contentRef })).document;
        const a = changed.assets[0]!.versions.find((v) => v.id === 'audio-a-v1')!;
        changed.assets[0]!.versions.push({ ...a, id: 'audio-a-v2' });
        changed.timeline.events[0]!.id = 'event-a';
        changed.timeline.events[1]!.id = 'event-b';
        changed.timeline.events[1]!.assetVersionRef = 'audio-a-v2';
        changed.timeline.events.unshift({
          id: 'new-unrelated-d',
          kind: 'audio',
          startTick: 0,
          durationTicks: 100,
          assetVersionRef: 'audio-d-v1',
        });
        const receipt = await f.projects.save({
          principal: realPrincipal,
          contentRef: f.contentRef,
          expectedOwnerRevision: 1,
          operationId: 'swap-plus-c-bytes',
          document: changed,
        });
        await assert.rejects(
          f.reviews.act({
            principal: realPrincipal,
            reviewId: opened.review.reviewId,
            expectedRevision: marked.review.revision,
            operationId: 'address',
            action: {
              kind: 'addressed',
              annotationId: marked.review.annotations[0]!.id,
              result: { assetVersionRef: 'audio-a-v2', ownerRevision: receipt.ownerRevision },
            },
          }),
          { code: 'invalid_action' },
        );
      } finally {
        await f.cleanup();
      }
    });
});

describe('material-correspondence', () => {
  const targets = [
    { kind: 'project' },
    { kind: 'segment', segmentId: 'shot-1' },
    { kind: 'moment', tick: 50, timebase: { numerator: 1, denominator: 30 } },
    { kind: 'moment', tick: 50, timebase: { numerator: 1, denominator: 30 }, visualUseId: 'visual-1' },
    { kind: 'moment', tick: 50, timebase: { numerator: 1, denominator: 30 }, visualUseId: 'visual-1', region },
    { kind: 'artwork', assetVersionRef: 'image-v1' },
    { kind: 'artwork', assetVersionRef: 'image-v1', visualUseId: 'visual-1' },
  ] as const;

  for (const [index, target] of targets.entries())
    test(`rejects identical named sibling after renamed visual + actual material change target ${index} ${target.kind}`, async () => {
      const f = await fixture();
      try {
        // Test-only authority snapshots. Same production review service and canonical SQLite store.
        f.projects.snapshots.get(1)!.timeline.segments[0]!.visuals.push({
          id: 'visual-sibling',
          assetVersionRef: 'image-v1',
          startTick: 0,
          endTick: 100,
        });
        const reviews = f.service();
        const opened = await reviews.prepare({ principal, contentRef, operationId: 'prepare' });
        const marked = await reviews.annotate({
          principal,
          reviewId: opened.review.reviewId,
          expectedRevision: 1,
          operationId: 'mark',
          body: 'Replace drawing',
          target,
        });
        const changed = (await f.projects.load({ principal, contentRef })).document;
        const original = changed.assets[0]!.versions[0]!;
        changed.assets[0]!.versions.push({ ...original, id: 'equivalent-v2' });
        changed.assets[0]!.versions.push({
          ...original,
          id: 'actually-changed-v2',
          sha256: `sha256:${'b'.repeat(64)}`,
        });
        changed.timeline.segments[0]!.visuals[0]!.assetVersionRef = 'actually-changed-v2';
        changed.timeline.segments[0]!.visuals[1]!.id = 'renamed-sibling';
        changed.timeline.segments[0]!.visuals[1]!.assetVersionRef = 'equivalent-v2';
        const receipt = await f.projects.save(changed, 'mixed-change');
        await assert.rejects(
          reviews.act({
            principal,
            reviewId: opened.review.reviewId,
            expectedRevision: marked.review.revision,
            operationId: 'address',
            action: {
              kind: 'addressed',
              annotationId: marked.review.annotations[0]!.id,
              result: { assetVersionRef: 'equivalent-v2', ownerRevision: receipt.ownerRevision },
            },
          }),
          { code: 'invalid_action' },
        );
      } finally {
        await f.cleanup();
      }
    });

  for (const target of targets.filter((t) => t.kind !== 'artwork'))
    for (const branch of ['receipt', 'asset'] as const)
      test(`IDs alone remain insufficient ${target.kind} ${'region' in target ? 'region' : 'plain'} ${branch}`, async () => {
        const f = await fixture();
        try {
          f.projects.snapshots.get(1)!.timeline.segments[0]!.visuals.push({
            id: 'visual-sibling',
            assetVersionRef: 'image-v1',
            startTick: 0,
            endTick: 100,
          });
          const reviews = f.service();
          const opened = await reviews.prepare({ principal, contentRef, operationId: 'prepare' });
          const marked = await reviews.annotate({
            principal,
            reviewId: opened.review.reviewId,
            expectedRevision: 1,
            operationId: 'mark',
            body: 'Replace drawing',
            target,
          });
          const changed = (await f.projects.load({ principal, contentRef })).document;
          changed.assets[0]!.versions.push({ ...changed.assets[0]!.versions[0]!, id: 'equivalent-v2' });
          changed.timeline.segments[0]!.visuals[1]!.id = 'renamed-sibling';
          changed.timeline.segments[0]!.visuals[1]!.assetVersionRef = 'equivalent-v2';
          const receipt = await f.projects.save(changed, 'identity-only');
          await assert.rejects(
            reviews.act({
              principal,
              reviewId: opened.review.reviewId,
              expectedRevision: marked.review.revision,
              operationId: 'address',
              action: {
                kind: 'addressed',
                annotationId: marked.review.annotations[0]!.id,
                result: branch === 'receipt' ? receipt : { assetVersionRef: 'equivalent-v2', ownerRevision: 2 },
              },
            }),
            { code: 'invalid_action' },
          );
        } finally {
          await f.cleanup();
        }
      });
});

describe('material-equivalence', () => {
  type Version = VideoProjectDocumentV1['assets'][number]['versions'][number];
  const targets: VideoProjectReviewTarget[] = [
    { kind: 'project' },
    { kind: 'segment', segmentId: 'shot-1' },
    { kind: 'moment', tick: 50, timebase: { numerator: 1, denominator: 30 }, visualUseId: 'visual-1' },
    { kind: 'moment', tick: 50, timebase: { numerator: 1, denominator: 30 }, visualUseId: 'visual-1', region },
    { kind: 'artwork', assetVersionRef: 'image-v1', visualUseId: 'visual-1' },
  ];
  const bookkeeping: Record<string, Partial<Version>> = {
    'MIME case': { mediaType: 'Image/PNG' },
    'MIME whitespace': { mediaType: '  image/png  ' },
    'undeclared MIME parameters': { mediaType: 'image/png; unrelated=note' },
    'static duration': { durationTicks: 999 },
    'intrinsic dimensions': { width: 320, height: 240 },
    'length descriptor': { byteLength: 99 },
  };

  for (const [metadata, patch] of Object.entries(bookkeeping))
    for (const [targetIndex, target] of targets.entries())
      for (const branch of ['receipt', 'asset'] as const)
        test(`F326 ${target.kind}${'region' in target ? ':region' : ''} rejects ${metadata} as render change (${branch})`, async () => {
          const f = await fixture();
          try {
            const reviews = f.service();
            const opened = await reviews.prepare({ principal, contentRef, operationId: 'prepare' });
            const marked = await reviews.annotate({
              principal,
              reviewId: opened.review.reviewId,
              expectedRevision: 1,
              operationId: 'mark',
              body: 'Change this content',
              target,
            });
            const changed = (await f.projects.load({ principal, contentRef })).document;
            changed.assets[0]!.versions.push({ ...changed.assets[0]!.versions[0]!, ...patch, id: 'equivalent-v2' });
            changed.timeline.segments[0]!.visuals[0]!.assetVersionRef = 'equivalent-v2';
            const receipt = await f.projects.save(changed, `save-${targetIndex}`);
            const result =
              branch === 'receipt'
                ? receipt
                : { assetVersionRef: 'equivalent-v2', ownerRevision: receipt.ownerRevision };
            await assert.rejects(
              reviews.act({
                principal,
                reviewId: opened.review.reviewId,
                expectedRevision: marked.review.revision,
                operationId: 'address',
                action: {
                  kind: 'addressed',
                  annotationId: marked.review.annotations[0]!.id,
                  result,
                },
              }),
              { code: 'invalid_action' },
            );
          } finally {
            await f.cleanup();
          }
        });

  for (const effect of ['bytes', 'orientation'] as const)
    for (const target of targets)
      for (const branch of ['receipt', 'asset'] as const)
        test(`F326 ${target.kind} preserves real ${effect} proof despite equivalent descriptors (${branch})`, async () => {
          const f = await fixture();
          try {
            const reviews = f.service();
            const opened = await reviews.prepare({ principal, contentRef, operationId: 'prepare' });
            const marked = await reviews.annotate({
              principal,
              reviewId: opened.review.reviewId,
              expectedRevision: 1,
              operationId: 'mark',
              body: 'Change this content',
              target,
            });
            const changed = (await f.projects.load({ principal, contentRef })).document;
            changed.assets[0]!.versions.push({
              ...changed.assets[0]!.versions[0]!,
              id: 'changed-v2',
              mediaType: 'Image/PNG; metadata=only',
              durationTicks: 999,
              ...(effect === 'bytes' ? { sha256: `sha256:${'b'.repeat(64)}` as const } : { rotation: 90 as const }),
            });
            changed.timeline.segments[0]!.visuals[0]!.assetVersionRef = 'changed-v2';
            const receipt = await f.projects.save(changed, 'real-change');
            await reviews.act({
              principal,
              reviewId: opened.review.reviewId,
              expectedRevision: marked.review.revision,
              operationId: 'address',
              action: {
                kind: 'addressed',
                annotationId: marked.review.annotations[0]!.id,
                result:
                  branch === 'receipt'
                    ? receipt
                    : { assetVersionRef: 'changed-v2', ownerRevision: receipt.ownerRevision },
              },
            });
          } finally {
            await f.cleanup();
          }
        });
});

describe('material-index', () => {
  for (const metadata of ['mime-case', 'image-duration'] as const)
    for (const resultKind of ['receipt', 'asset'] as const)
      test(`real F138/F063 path rejects ${metadata}-only spatial proof (${resultKind})`, async () => {
        const root = await mkdtemp(join(tmpdir(), 'f326-real-mime-proof-'));
        const store = new ArtifactReviewStore(join(root, 'artifact-reviews.sqlite'));
        try {
          const file = join(root, 'same.png');
          await writeFile(file, Buffer.from('same-rendered-bytes'));
          const assets = new VideoProjectAssetIndex({
            resolveRoot: async (rootId) => ({ root, canonicalWorktreeId: rootId }),
          });
          const observed = await assets.inspect({ kind: 'workspace', rootId: 'test-root', path: 'same.png' });
          const document = structuredClone(projectDocumentFixture);
          document.assets.push({
            id: 'art',
            name: 'Artwork',
            kind: 'image',
            versions: [
              {
                id: 'image-v1',
                mediaType: 'image/png',
                ...observed,
                recordedAt: document.origin.at,
                origin: document.origin,
              },
            ],
          });
          document.timeline.segments[0]!.visuals.push({
            id: 'visual-1',
            assetVersionRef: 'image-v1',
            startTick: 0,
            endTick: 120,
          });
          const owner = new ProjectContentOwnerService({ dataDir: join(root, 'owner') });
          const projects = new VideoProjectService({ owner, ownerUserId: realPrincipal.userId, assets });
          const created = await projects.create({ principal: realPrincipal, operationId: 'create', document });
          const reviews = new VideoProjectReviewService({ store: store.ledgers, projects });
          const opened = await reviews.prepare({
            principal: realPrincipal,
            contentRef: created.contentRef,
            operationId: 'prepare',
          });
          const marked = await reviews.annotate({
            principal: realPrincipal,
            reviewId: opened.review.reviewId,
            expectedRevision: opened.review.revision,
            operationId: 'mark',
            body: 'Fix these pixels',
            target: {
              kind: 'moment',
              tick: 50,
              timebase: { numerator: 1, denominator: 30 },
              visualUseId: 'visual-1',
              region: {
                coordinateSpace: 'display-pixels',
                width: 1920,
                height: 1080,
                rotation: 0,
                bbox: { x: 0, y: 0, width: 10, height: 10 },
              },
            },
          });
          const changed = (await projects.load({ principal: realPrincipal, contentRef: created.contentRef })).document;
          changed.assets[0]!.versions.push({
            ...changed.assets[0]!.versions[0]!,
            id: 'image-v2',
            ...(metadata === 'mime-case' ? { mediaType: 'Image/PNG' } : { durationTicks: 999 }),
          });
          changed.timeline.segments[0]!.visuals[0]!.assetVersionRef = 'image-v2';
          const receipt = await projects.save({
            principal: realPrincipal,
            contentRef: created.contentRef,
            expectedOwnerRevision: 1,
            operationId: 'case-only',
            document: changed,
          });
          const result =
            resultKind === 'receipt'
              ? {
                  contentRef: receipt.contentRef,
                  ownerRevision: receipt.ownerRevision,
                  blobDigest: receipt.blobDigest,
                  operationId: receipt.operationId,
                }
              : { assetVersionRef: 'image-v2', ownerRevision: receipt.ownerRevision };
          await assert.rejects(
            reviews.act({
              principal: realPrincipal,
              reviewId: opened.review.reviewId,
              expectedRevision: marked.review.revision,
              operationId: 'address',
              action: { kind: 'addressed', annotationId: marked.review.annotations[0]!.id, result },
            }),
            { code: 'invalid_action' },
          );
        } finally {
          store.close();
          await rm(root, { recursive: true, force: true });
        }
      });
});

describe('material-use-identity', () => {
  const targets = [
    { kind: 'project' },
    { kind: 'segment', segmentId: 'shot-1' },
    { kind: 'moment', tick: 50, timebase: { numerator: 1, denominator: 30 } },
    { kind: 'moment', tick: 50, timebase: { numerator: 1, denominator: 30 }, visualUseId: 'visual-1' },
    { kind: 'moment', tick: 50, timebase: { numerator: 1, denominator: 30 }, visualUseId: 'visual-1', region },
  ] as const;

  for (const [index, target] of targets.entries())
    test(`existing-key swap cannot name equivalent image after unrelated text change ${index} ${target.kind}`, async () => {
      const f = await fixture();
      try {
        const before = f.projects.snapshots.get(1)!;
        const first = before.assets[0]!.versions[0]!;
        before.assets[0]!.versions.push({ ...first, id: 'different-v1', sha256: `sha256:${'c'.repeat(64)}` });
        before.timeline.segments[0]!.visuals.push({
          id: 'visual-sibling',
          assetVersionRef: 'different-v1',
          startTick: 0,
          endTick: 100,
        });
        before.timeline.segments[0]!.visuals.push({
          id: 'visual-third',
          assetVersionRef: 'image-v1',
          startTick: 0,
          endTick: 100,
        });
        const reviews = f.service();
        const opened = await reviews.prepare({ principal, contentRef, operationId: 'prepare' });
        const marked = await reviews.annotate({
          principal,
          reviewId: opened.review.reviewId,
          expectedRevision: 1,
          operationId: 'mark',
          body: 'Replace drawing',
          target,
        });
        const changed = (await f.projects.load({ principal, contentRef })).document;
        changed.assets[0]!.versions.push({ ...first, id: 'equivalent-v2' });
        changed.assets[0]!.versions.push({ ...first, id: 'actually-changed-v2', sha256: `sha256:${'b'.repeat(64)}` });
        changed.timeline.segments[0]!.visuals[0]!.id = 'visual-sibling';
        changed.timeline.segments[0]!.visuals[0]!.assetVersionRef = 'equivalent-v2';
        changed.timeline.segments[0]!.visuals[1]!.id = 'visual-1';
        changed.timeline.segments[0]!.visuals[2]!.assetVersionRef = 'actually-changed-v2';
        const receipt = await f.projects.save(changed, 'swap-plus-real');
        await assert.rejects(
          reviews.act({
            principal,
            reviewId: opened.review.reviewId,
            expectedRevision: marked.review.revision,
            operationId: 'address',
            action: {
              kind: 'addressed',
              annotationId: marked.review.annotations[0]!.id,
              result: { assetVersionRef: 'equivalent-v2', ownerRevision: receipt.ownerRevision },
            },
          }),
          { code: 'invalid_action' },
        );
      } finally {
        await f.cleanup();
      }
    });

  for (const [index, target] of targets.entries())
    test(`event rename cannot name equivalent audio after unrelated picture change ${index} ${target.kind}`, async () => {
      const f = await fixture();
      try {
        const before = f.projects.snapshots.get(1)!;
        const first = before.assets[0]!.versions[0]!;
        before.assets.push({
          id: 'audio',
          name: 'Dialogue',
          kind: 'audio',
          versions: [
            {
              ...first,
              id: 'audio-v1',
              mediaType: 'audio/mpeg',
              sha256: `sha256:${'c'.repeat(64)}`,
              locator: { kind: 'workspace', rootId: 'registered-root', path: 'one.mp3' },
            },
          ],
        });
        before.timeline.events.push({
          id: 'audio-event',
          kind: 'audio',
          startTick: 0,
          durationTicks: 100,
          assetVersionRef: 'audio-v1',
        });
        const reviews = f.service();
        const opened = await reviews.prepare({ principal, contentRef, operationId: 'prepare' });
        const marked = await reviews.annotate({
          principal,
          reviewId: opened.review.reviewId,
          expectedRevision: 1,
          operationId: 'mark',
          body: 'Replace dialogue',
          target,
        });
        const changed = (await f.projects.load({ principal, contentRef })).document;
        changed.assets[1]!.versions.push({ ...changed.assets[1]!.versions[0]!, id: 'equivalent-audio-v2' });
        changed.assets[0]!.versions.push({ ...first, id: 'actually-changed-v2', sha256: `sha256:${'b'.repeat(64)}` });
        changed.timeline.segments[0]!.visuals[0]!.assetVersionRef = 'actually-changed-v2';
        changed.timeline.events[0]!.id = 'renamed-audio-event';
        changed.timeline.events[0]!.assetVersionRef = 'equivalent-audio-v2';
        const receipt = await f.projects.save(changed, 'event-plus-real');
        await assert.rejects(
          reviews.act({
            principal,
            reviewId: opened.review.reviewId,
            expectedRevision: marked.review.revision,
            operationId: 'address',
            action: {
              kind: 'addressed',
              annotationId: marked.review.annotations[0]!.id,
              result: { assetVersionRef: 'equivalent-audio-v2', ownerRevision: receipt.ownerRevision },
            },
          }),
          { code: 'invalid_action' },
        );
      } finally {
        await f.cleanup();
      }
    });
});
