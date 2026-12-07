import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import { ArtifactReviewStore } from '../src/domains/collaborative-content/artifact-review/storage/store.js';
import { VideoProjectReviewService } from '../src/domains/collaborative-content/workspace-review/video-project-review-service.js';
import { ProjectContentOwnerService } from '../src/domains/video-studio/content-owner/service.js';
import { VideoProjectAssetIndex } from '../src/domains/video-studio/project/asset-index.js';
import { VideoProjectService } from '../src/domains/video-studio/project/service.js';
import { projectDocumentFixture, projectHumanFixture as realPrincipal } from './helpers/video-project-fixture.js';
import { contentRef, fixture, principal } from './workspace-review-video-project.fixture.js';

describe('artwork-identity', () => {
  for (const hint of [false, true])
    for (const branch of ['receipt', 'asset'] as const)
      test(`artwork ${hint ? 'hinted' : 'unhinted'} ${branch} cannot claim swapped IDs with unchanged applied inputs`, async () => {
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
          const reviews = f.service();
          const opened = await reviews.prepare({ principal, contentRef, operationId: 'prepare' });
          const marked = await reviews.annotate({
            principal,
            reviewId: opened.review.reviewId,
            expectedRevision: 1,
            operationId: 'mark',
            body: 'Replace drawing',
            target: { kind: 'artwork', assetVersionRef: 'image-v1', ...(hint ? { visualUseId: 'visual-1' } : {}) },
          });
          const changed = (await f.projects.load({ principal, contentRef })).document;
          changed.timeline.segments[0]!.visuals[0]!.id = 'visual-sibling';
          changed.timeline.segments[0]!.visuals[1]!.id = 'visual-1';
          const receipt = await f.projects.save(changed, 'identity-swap');
          await assert.rejects(
            reviews.act({
              principal,
              reviewId: opened.review.reviewId,
              expectedRevision: marked.review.revision,
              operationId: 'address',
              action: {
                kind: 'addressed',
                annotationId: marked.review.annotations[0]!.id,
                result: branch === 'receipt' ? receipt : { assetVersionRef: 'different-v1', ownerRevision: 2 },
              },
            }),
            { code: 'invalid_action' },
          );
        } finally {
          await f.cleanup();
        }
      });
});

describe('artwork-index', () => {
  for (const hint of [false, true])
    for (const branch of ['receipt', 'asset'] as const)
      test(`real owner artwork ${hint ? 'hinted' : 'unhinted'} ${branch} rejects ID-swap-only proof`, async () => {
        const root = await mkdtemp(join(tmpdir(), 'f326-real-artwork-swap-'));
        const store = new ArtifactReviewStore(join(root, 'artifact-reviews.sqlite'));
        try {
          await writeFile(join(root, 'a.png'), Buffer.from('encoded-artwork-a'));
          await writeFile(join(root, 'b.png'), Buffer.from('encoded-artwork-b'));
          const assets = new VideoProjectAssetIndex({
            resolveRoot: async (rootId) => ({ root, canonicalWorktreeId: rootId }),
          });
          const a = await assets.inspect({ kind: 'workspace', rootId: 'test-root', path: 'a.png' });
          const b = await assets.inspect({ kind: 'workspace', rootId: 'test-root', path: 'b.png' });
          const doc = structuredClone(projectDocumentFixture);
          doc.assets.push({
            id: 'art',
            name: 'Artwork',
            kind: 'image',
            versions: [
              { id: 'image-a-v1', mediaType: 'image/png', ...a, recordedAt: doc.origin.at, origin: doc.origin },
              { id: 'image-b-v1', mediaType: 'image/png', ...b, recordedAt: doc.origin.at, origin: doc.origin },
            ],
          });
          doc.timeline.segments[0]!.visuals.push(
            { id: 'visual-a', assetVersionRef: 'image-a-v1', startTick: 0, endTick: 120 },
            { id: 'visual-b', assetVersionRef: 'image-b-v1', startTick: 0, endTick: 120 },
          );
          const owner = new ProjectContentOwnerService({ dataDir: join(root, 'owner') });
          const projects = new VideoProjectService({ owner, ownerUserId: realPrincipal.userId, assets });
          const created = await projects.create({ principal: realPrincipal, operationId: 'create', document: doc });
          const reviews = new VideoProjectReviewService({ store: store.ledgers, projects });
          const opened = await reviews.prepare({
            principal: realPrincipal,
            contentRef: created.contentRef,
            operationId: 'prepare',
          });
          const marked = await reviews.annotate({
            principal: realPrincipal,
            reviewId: opened.review.reviewId,
            expectedRevision: 1,
            operationId: 'mark',
            body: 'Replace artwork A',
            target: { kind: 'artwork', assetVersionRef: 'image-a-v1', ...(hint ? { visualUseId: 'visual-a' } : {}) },
          });
          const changed = (await projects.load({ principal: realPrincipal, contentRef: created.contentRef })).document;
          changed.timeline.segments[0]!.visuals[0]!.id = 'visual-b';
          changed.timeline.segments[0]!.visuals[1]!.id = 'visual-a';
          const receipt = await projects.save({
            principal: realPrincipal,
            contentRef: created.contentRef,
            expectedOwnerRevision: 1,
            operationId: 'swap-ids',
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
              : { assetVersionRef: 'image-b-v1', ownerRevision: receipt.ownerRevision };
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

describe('artwork-footprint-index', () => {
  for (const hint of [false, true])
    for (const branch of ['receipt', 'asset'] as const)
      test(`real owner artwork ${hint ? 'hinted' : 'unhinted'} ${branch} rejects ID swap borrowing same-material B use outside target`, async () => {
        const root = await mkdtemp(join(tmpdir(), 'f326-real-artwork-swap-'));
        const store = new ArtifactReviewStore(join(root, 'artifact-reviews.sqlite'));
        try {
          await writeFile(join(root, 'a.png'), Buffer.from('encoded-artwork-a'));
          await writeFile(join(root, 'b.png'), Buffer.from('encoded-artwork-b'));
          const assets = new VideoProjectAssetIndex({
            resolveRoot: async (rootId) => ({ root, canonicalWorktreeId: rootId }),
          });
          const a = await assets.inspect({ kind: 'workspace', rootId: 'test-root', path: 'a.png' });
          const b = await assets.inspect({ kind: 'workspace', rootId: 'test-root', path: 'b.png' });
          const doc = structuredClone(projectDocumentFixture);
          doc.assets.push({
            id: 'art',
            name: 'Artwork',
            kind: 'image',
            versions: [
              { id: 'image-a-v1', mediaType: 'image/png', ...a, recordedAt: doc.origin.at, origin: doc.origin },
              { id: 'image-b-v1', mediaType: 'image/png', ...b, recordedAt: doc.origin.at, origin: doc.origin },
            ],
          });
          doc.timeline.segments[0]!.visuals.push(
            { id: 'visual-a', assetVersionRef: 'image-a-v1', startTick: 0, endTick: 50 },
            { id: 'visual-b', assetVersionRef: 'image-b-v1', startTick: 50, endTick: 100 },
          );
          const owner = new ProjectContentOwnerService({ dataDir: join(root, 'owner') });
          const projects = new VideoProjectService({ owner, ownerUserId: realPrincipal.userId, assets });
          const created = await projects.create({ principal: realPrincipal, operationId: 'create', document: doc });
          const reviews = new VideoProjectReviewService({ store: store.ledgers, projects });
          const opened = await reviews.prepare({
            principal: realPrincipal,
            contentRef: created.contentRef,
            operationId: 'prepare',
          });
          const marked = await reviews.annotate({
            principal: realPrincipal,
            reviewId: opened.review.reviewId,
            expectedRevision: 1,
            operationId: 'mark',
            body: 'Replace artwork A',
            target: { kind: 'artwork', assetVersionRef: 'image-a-v1', ...(hint ? { visualUseId: 'visual-a' } : {}) },
          });
          const changed = (await projects.load({ principal: realPrincipal, contentRef: created.contentRef })).document;
          changed.timeline.segments[0]!.visuals[0]!.id = 'visual-b';
          changed.timeline.segments[0]!.visuals[1]!.id = 'visual-a';
          changed.timeline.segments[0]!.visuals.unshift({
            id: 'unrelated-later-overlay',
            assetVersionRef: 'image-b-v1',
            startTick: 100,
            endTick: 120,
          });
          const receipt = await projects.save({
            principal: realPrincipal,
            contentRef: created.contentRef,
            expectedOwnerRevision: 1,
            operationId: 'swap-ids',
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
              : { assetVersionRef: 'image-b-v1', ownerRevision: receipt.ownerRevision };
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

describe('artwork-insertion-index', () => {
  for (const hint of [false, true])
    for (const branch of ['receipt', 'asset'] as const)
      test(`real owner artwork ${hint ? 'hinted' : 'unhinted'} ${branch} rejects ID swap borrowing later nonoverlapping visual insertion`, async () => {
        const root = await mkdtemp(join(tmpdir(), 'f326-real-artwork-swap-'));
        const store = new ArtifactReviewStore(join(root, 'artifact-reviews.sqlite'));
        try {
          await writeFile(join(root, 'a.png'), Buffer.from('encoded-artwork-a'));
          await writeFile(join(root, 'b.png'), Buffer.from('encoded-artwork-b'));
          const assets = new VideoProjectAssetIndex({
            resolveRoot: async (rootId) => ({ root, canonicalWorktreeId: rootId }),
          });
          const a = await assets.inspect({ kind: 'workspace', rootId: 'test-root', path: 'a.png' });
          const b = await assets.inspect({ kind: 'workspace', rootId: 'test-root', path: 'b.png' });
          const doc = structuredClone(projectDocumentFixture);
          doc.assets.push({
            id: 'art',
            name: 'Artwork',
            kind: 'image',
            versions: [
              { id: 'image-a-v1', mediaType: 'image/png', ...a, recordedAt: doc.origin.at, origin: doc.origin },
              { id: 'image-b-v1', mediaType: 'image/png', ...b, recordedAt: doc.origin.at, origin: doc.origin },
            ],
          });
          doc.timeline.segments[0]!.visuals.push(
            { id: 'visual-a', assetVersionRef: 'image-a-v1', startTick: 0, endTick: 50 },
            { id: 'visual-b', assetVersionRef: 'image-b-v1', startTick: 50, endTick: 100 },
          );
          const owner = new ProjectContentOwnerService({ dataDir: join(root, 'owner') });
          const projects = new VideoProjectService({ owner, ownerUserId: realPrincipal.userId, assets });
          const created = await projects.create({ principal: realPrincipal, operationId: 'create', document: doc });
          const reviews = new VideoProjectReviewService({ store: store.ledgers, projects });
          const opened = await reviews.prepare({
            principal: realPrincipal,
            contentRef: created.contentRef,
            operationId: 'prepare',
          });
          const marked = await reviews.annotate({
            principal: realPrincipal,
            reviewId: opened.review.reviewId,
            expectedRevision: 1,
            operationId: 'mark',
            body: 'Replace artwork A',
            target: { kind: 'artwork', assetVersionRef: 'image-a-v1', ...(hint ? { visualUseId: 'visual-a' } : {}) },
          });
          const changed = (await projects.load({ principal: realPrincipal, contentRef: created.contentRef })).document;
          changed.timeline.segments[0]!.visuals[0]!.id = 'visual-b';
          changed.timeline.segments[0]!.visuals[1]!.id = 'visual-a';
          changed.timeline.segments[0]!.visuals.unshift({
            id: 'unrelated-later-overlay',
            generated: { kind: 'overlay', value: 'new' },
            startTick: 100,
            endTick: 120,
          });
          const receipt = await projects.save({
            principal: realPrincipal,
            contentRef: created.contentRef,
            expectedOwnerRevision: 1,
            operationId: 'swap-ids',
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
              : { assetVersionRef: 'image-b-v1', ownerRevision: receipt.ownerRevision };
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
