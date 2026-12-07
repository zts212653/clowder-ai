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
import { contentRef, fixture, principal } from './workspace-review-video-project.fixture.js';

describe('identity-cycle', () => {
  const targets: VideoProjectReviewTarget[] = [
    { kind: 'project' },
    { kind: 'segment', segmentId: 'shot-1' },
    { kind: 'moment', tick: 50, timebase: { numerator: 1, denominator: 30 } },
    { kind: 'artwork', assetVersionRef: 'image-v1', visualUseId: 'visual-1' },
  ];

  for (const target of targets)
    for (const branch of target.kind === 'artwork' ? (['receipt', 'asset'] as const) : (['asset'] as const))
      test(`three-use ID cycle cannot borrow another visible input change (${target.kind}, ${branch})`, async () => {
        const f = await fixture();
        try {
          const before = f.projects.snapshots.get(1)!;
          const version = before.assets[0]!.versions[0]!;
          before.assets[0]!.versions.push(
            { ...version, id: 'image-b', sha256: `sha256:${'b'.repeat(64)}` },
            { ...version, id: 'image-c', sha256: `sha256:${'c'.repeat(64)}` },
          );
          before.timeline.segments[0]!.visuals.push(
            { id: 'visual-b', assetVersionRef: 'image-b', startTick: 0, endTick: 100 },
            { id: 'visual-c', assetVersionRef: 'image-c', startTick: 0, endTick: 100 },
            { id: 'unrelated', generated: { kind: 'solid', value: 'black' }, startTick: 0, endTick: 100 },
          );
          const reviews = f.service();
          const opened = await reviews.prepare({ principal, contentRef, operationId: 'prepare' });
          const marked = await reviews.annotate({
            principal,
            reviewId: opened.review.reviewId,
            expectedRevision: 1,
            operationId: 'mark',
            body: 'Replace this content',
            target,
          });
          const changed = (await f.projects.load({ principal, contentRef })).document;
          const visuals = changed.timeline.segments[0]!.visuals;
          visuals[0]!.id = 'visual-b';
          visuals[1]!.id = 'visual-c';
          visuals[2]!.id = 'visual-1';
          visuals[3]!.generated = { kind: 'solid', value: 'white' };
          const receipt = await f.projects.save(changed, 'cycle-with-unrelated-change');
          await assert.rejects(
            reviews.act({
              principal,
              reviewId: opened.review.reviewId,
              expectedRevision: marked.review.revision,
              operationId: 'address',
              action: {
                kind: 'addressed',
                annotationId: marked.review.annotations[0]!.id,
                result:
                  branch === 'receipt' ? receipt : { assetVersionRef: 'image-c', ownerRevision: receipt.ownerRevision },
              },
            }),
            { code: 'invalid_action' },
          );
        } finally {
          await f.cleanup();
        }
      });
});

describe('new-use-index', () => {
  const targets: VideoProjectReviewTarget[] = [
    { kind: 'project' },
    { kind: 'segment', segmentId: 'C01' },
    { kind: 'moment', tick: 50, timebase: { numerator: 1, denominator: 30 } },
    {
      kind: 'moment',
      tick: 50,
      timebase: { numerator: 1, denominator: 30 },
      region: {
        coordinateSpace: 'display-pixels',
        width: 1920,
        height: 1080,
        rotation: 0,
        bbox: { x: 0, y: 0, width: 100, height: 100 },
      },
    },
  ];

  async function setup(kind: 'visual' | 'audio') {
    const root = await mkdtemp(join(tmpdir(), 'f326-real-new-use-'));
    const store = new ArtifactReviewStore(join(root, 'artifact-reviews.sqlite'));
    const assets = new VideoProjectAssetIndex({
      resolveRoot: async (rootId) => ({ root, canonicalWorktreeId: rootId }),
    });
    const document: VideoProjectDocumentV1 = structuredClone(projectDocumentFixture);
    const versions = [];
    for (const letter of ['a', 'b']) {
      const path = `${letter}.${kind === 'visual' ? 'png' : 'mp3'}`;
      await writeFile(join(root, path), Buffer.from(`encoded-material-${letter}`));
      const observed = await assets.inspect({ kind: 'workspace', rootId: 'test-root', path });
      versions.push({
        id: `${letter}-v1`,
        mediaType: kind === 'visual' ? 'image/png' : 'audio/mpeg',
        ...observed,
        recordedAt: document.origin.at,
        origin: document.origin,
      });
    }
    document.assets.push({ id: 'material', name: 'Material', kind: kind === 'visual' ? 'image' : 'audio', versions });
    document.timeline.durationTicks = 240;
    document.timeline.segments.push({
      id: 'C02',
      kind: 'shot',
      sceneId: 's1',
      label: 'Outside the marked shot',
      startTick: 120,
      durationTicks: 120,
      visuals: [],
    });
    addUse(document, kind, 'original', 'a-v1', 0, 100);
    const owner = new ProjectContentOwnerService({ dataDir: join(root, 'owner') });
    const projects = new VideoProjectService({ owner, ownerUserId: realPrincipal.userId, assets });
    const created = await projects.create({ principal: realPrincipal, operationId: 'create', document });
    const reviews = new VideoProjectReviewService({ store: store.ledgers, projects });
    return { root, store, projects, reviews, contentRef: created.contentRef };
  }

  function addUse(
    document: VideoProjectDocumentV1,
    kind: 'visual' | 'audio',
    id: string,
    assetVersionRef: string,
    startTick: number,
    endTick: number,
  ) {
    if (kind === 'audio') {
      document.timeline.events.push({
        id,
        kind: 'audio',
        startTick,
        durationTicks: endTick - startTick,
        assetVersionRef,
      });
    } else {
      const segment = document.timeline.segments[startTick >= 120 ? 1 : 0];
      assert.ok(segment);
      segment.visuals.push({
        id,
        assetVersionRef,
        startTick: startTick - segment.startTick,
        endTick: endTick - segment.startTick,
      });
    }
  }

  async function assertEdit(
    kind: 'visual' | 'audio',
    target: VideoProjectReviewTarget,
    branch: 'receipt' | 'asset',
    startTick: number,
    endTick: number,
    rename: boolean,
  ) {
    const f = await setup(kind);
    try {
      const opened = await f.reviews.prepare({
        principal: realPrincipal,
        contentRef: f.contentRef,
        operationId: 'prepare',
      });
      const marked = await f.reviews.annotate({
        principal: realPrincipal,
        reviewId: opened.review.reviewId,
        expectedRevision: opened.review.revision,
        operationId: 'mark',
        body: 'Add another layer',
        target,
      });
      const changed = (await f.projects.load({ principal: realPrincipal, contentRef: f.contentRef })).document;
      const asset = changed.assets[0];
      assert.ok(asset);
      const originalVersion = asset.versions[0];
      assert.ok(originalVersion);
      asset.versions.push({ ...originalVersion, id: 'a-v2' });
      if (rename) {
        const segment = changed.timeline.segments[0];
        assert.ok(segment);
        if (kind === 'visual') segment.visuals = [];
        else changed.timeline.events = [];
        // A genuinely different sibling must not make the renamed A material a valid asset result.
        addUse(changed, kind, 'unrelated-change', 'b-v1', 0, 100);
      }
      addUse(changed, kind, 'new-use', 'a-v2', startTick, endTick);
      const receipt = await f.projects.save({
        principal: realPrincipal,
        contentRef: f.contentRef,
        expectedOwnerRevision: 1,
        operationId: 'edit',
        document: changed,
      });
      const annotation = marked.review.annotations[0];
      assert.ok(annotation);
      const act = () =>
        f.reviews.act({
          principal: realPrincipal,
          reviewId: opened.review.reviewId,
          expectedRevision: marked.review.revision,
          operationId: 'address',
          action: {
            kind: 'addressed',
            annotationId: annotation.id,
            result:
              branch === 'asset'
                ? { assetVersionRef: 'a-v2', ownerRevision: receipt.ownerRevision }
                : {
                    contentRef: receipt.contentRef,
                    ownerRevision: receipt.ownerRevision,
                    blobDigest: receipt.blobDigest,
                    operationId: receipt.operationId,
                  },
          },
        });
      const spatial = target.kind === 'moment' && target.region !== undefined;
      const inTarget = target.kind === 'project' || startTick < 120;
      if (!rename && inTarget && !(spatial && kind === 'audio')) await assert.doesNotReject(act);
      else await assert.rejects(act, { code: 'invalid_action' });
    } finally {
      f.store.close();
      await rm(f.root, { recursive: true, force: true });
    }
  }

  for (const kind of ['visual', 'audio'] as const)
    for (const [targetIndex, target] of targets.entries()) {
      for (const sameInterval of [true, false])
        for (const outside of [true, false])
          for (const branch of ['receipt', 'asset'] as const) {
            const startTick = (outside ? 120 : 0) + (sameInterval ? 0 : 20);
            const endTick = (outside ? 120 : 0) + (sameInterval ? 100 : 80);
            test(`real new ${kind} use existing material target=${targetIndex} same=${sameInterval} outside=${outside} ${branch}`, () =>
              assertEdit(kind, target, branch, startTick, endTick, false));
          }
      test(`real renamed ${kind} cannot borrow different sibling bytes target=${targetIndex}`, () =>
        assertEdit(kind, target, 'asset', 0, 100, true));
    }
});

describe('replacement-identity-index', () => {
  async function indexedVersion(
    root: string,
    assets: VideoProjectAssetIndex,
    document: typeof projectDocumentFixture,
    letter: string,
  ) {
    await writeFile(join(root, `${letter}.png`), Buffer.from(`encoded-artwork-${letter}`));
    const observed = await assets.inspect({ kind: 'workspace', rootId: 'test-root', path: `${letter}.png` });
    return {
      id: `image-${letter}`,
      mediaType: 'image/png',
      ...observed,
      recordedAt: document.origin.at,
      origin: document.origin,
    };
  }

  async function setupSegmentSwap() {
    const root = await mkdtemp(join(tmpdir(), 'f326-real-segment-swap-change-'));
    const store = new ArtifactReviewStore(join(root, 'artifact-reviews.sqlite'));
    const assets = new VideoProjectAssetIndex({
      resolveRoot: async (rootId) => ({ root, canonicalWorktreeId: rootId }),
    });
    const document = structuredClone(projectDocumentFixture);
    const a = await indexedVersion(root, assets, document, 'a');
    const c = await indexedVersion(root, assets, document, 'c');
    document.assets.push({ id: 'art', name: 'Artwork', kind: 'image', versions: [a, c] });
    document.timeline.durationTicks = 200;
    document.timeline.segments = [
      {
        id: 'shot-1',
        kind: 'shot',
        sceneId: 's1',
        label: 'One',
        startTick: 0,
        durationTicks: 100,
        visuals: [{ id: 'visual-1', assetVersionRef: 'image-a', startTick: 0, endTick: 100 }],
      },
      {
        id: 'shot-2',
        kind: 'shot',
        sceneId: 's1',
        label: 'Two',
        startTick: 100,
        durationTicks: 100,
        visuals: [{ id: 'visual-2', assetVersionRef: 'image-c', startTick: 0, endTick: 100 }],
      },
    ];
    const owner = new ProjectContentOwnerService({ dataDir: join(root, 'owner') });
    const projects = new VideoProjectService({ owner, ownerUserId: realPrincipal.userId, assets });
    const created = await projects.create({ principal: realPrincipal, operationId: 'create', document });
    const reviews = new VideoProjectReviewService({ store: store.ledgers, projects });
    return { root, store, assets, projects, reviews, contentRef: created.contentRef };
  }

  async function setupArtworkReplacement(sameInterval: boolean) {
    const root = await mkdtemp(join(tmpdir(), 'f326-real-artwork-net-footprint-'));
    const store = new ArtifactReviewStore(join(root, 'artifact-reviews.sqlite'));
    const assets = new VideoProjectAssetIndex({
      resolveRoot: async (rootId) => ({ root, canonicalWorktreeId: rootId }),
    });
    const document = structuredClone(projectDocumentFixture);
    const a = await indexedVersion(root, assets, document, 'a');
    const b = await indexedVersion(root, assets, document, 'b');
    document.assets.push({ id: 'art', name: 'Artwork', kind: 'image', versions: [a, b] });
    document.timeline.segments[0]!.visuals = [
      { id: 'visual-a', assetVersionRef: 'image-a', startTick: 0, endTick: 60 },
      {
        id: 'visual-b',
        assetVersionRef: 'image-b',
        startTick: sameInterval ? 0 : 60,
        endTick: sameInterval ? 60 : 120,
      },
    ];
    const owner = new ProjectContentOwnerService({ dataDir: join(root, 'owner') });
    const projects = new VideoProjectService({ owner, ownerUserId: realPrincipal.userId, assets });
    const created = await projects.create({ principal: realPrincipal, operationId: 'create', document });
    const reviews = new VideoProjectReviewService({ store: store.ledgers, projects });
    return { root, store, projects, reviews, contentRef: created.contentRef };
  }

  function resultFor(
    branch: 'receipt' | 'asset',
    receipt: Awaited<ReturnType<VideoProjectService['save']>>,
    assetVersionRef: string,
  ) {
    return branch === 'receipt'
      ? {
          contentRef: receipt.contentRef,
          ownerRevision: receipt.ownerRevision,
          blobDigest: receipt.blobDigest,
          operationId: receipt.operationId,
        }
      : { assetVersionRef, ownerRevision: receipt.ownerRevision };
  }

  for (const branch of ['receipt', 'asset'] as const)
    test(`real segment ID reassignment cannot borrow the other shot's real new bytes (${branch})`, async () => {
      const f = await setupSegmentSwap();
      try {
        const opened = await f.reviews.prepare({
          principal: realPrincipal,
          contentRef: f.contentRef,
          operationId: 'prepare',
        });
        const marked = await f.reviews.annotate({
          principal: realPrincipal,
          reviewId: opened.review.reviewId,
          expectedRevision: opened.review.revision,
          operationId: 'mark',
          body: 'Fix shot one',
          target: { kind: 'segment', segmentId: 'shot-1' },
        });
        const changed = (await f.projects.load({ principal: realPrincipal, contentRef: f.contentRef })).document;
        const d = await indexedVersion(f.root, f.assets, changed, 'd');
        changed.assets[0]!.versions.push(d);
        changed.timeline.segments[0]!.id = 'shot-2';
        changed.timeline.segments[1]!.id = 'shot-1';
        changed.timeline.segments[1]!.visuals[0]!.assetVersionRef = 'image-d';
        const receipt = await f.projects.save({
          principal: realPrincipal,
          contentRef: f.contentRef,
          expectedOwnerRevision: 1,
          operationId: 'swap-plus-other-change',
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
              result: resultFor(branch, receipt, 'image-d'),
            },
          }),
          { code: 'invalid_action' },
        );
      } finally {
        f.store.close();
        await rm(f.root, { recursive: true, force: true });
      }
    });

  for (const sameInterval of [true, false])
    for (const removeSibling of [true, false])
      for (const hinted of [true, false])
        for (const branch of ['receipt', 'asset'] as const)
          test(`real stable artwork replacement with a new frozen B version handles sibling=${removeSibling ? 'removed' : 'retained'} interval=${sameInterval ? 'same' : 'different'} hint=${hinted} (${branch})`, async () => {
            const f = await setupArtworkReplacement(sameInterval);
            try {
              const opened = await f.reviews.prepare({
                principal: realPrincipal,
                contentRef: f.contentRef,
                operationId: 'prepare',
              });
              const marked = await f.reviews.annotate({
                principal: realPrincipal,
                reviewId: opened.review.reviewId,
                expectedRevision: opened.review.revision,
                operationId: 'mark',
                body: 'Replace artwork A',
                target: { kind: 'artwork', assetVersionRef: 'image-a', ...(hinted ? { visualUseId: 'visual-a' } : {}) },
              });
              const changed = (await f.projects.load({ principal: realPrincipal, contentRef: f.contentRef })).document;
              changed.assets[0]!.versions.push({ ...changed.assets[0]!.versions[1]!, id: 'image-b-v2' });
              changed.timeline.segments[0]!.visuals[0]!.assetVersionRef = 'image-b-v2';
              if (removeSibling) changed.timeline.segments[0]!.visuals.splice(1, 1);
              const receipt = await f.projects.save({
                principal: realPrincipal,
                contentRef: f.contentRef,
                expectedOwnerRevision: 1,
                operationId: 'replace-and-remove-duplicate',
                document: changed,
              });
              await assert.doesNotReject(
                f.reviews.act({
                  principal: realPrincipal,
                  reviewId: opened.review.reviewId,
                  expectedRevision: marked.review.revision,
                  operationId: 'address',
                  action: {
                    kind: 'addressed',
                    annotationId: marked.review.annotations[0]!.id,
                    result: resultFor(branch, receipt, 'image-b-v2'),
                  },
                }),
              );
            } finally {
              f.store.close();
              await rm(f.root, { recursive: true, force: true });
            }
          });
});

describe('segment-identity', () => {
  for (const unrelatedChange of [false, true])
    for (const branch of ['receipt', 'asset'] as const)
      test(`segment ID swap cannot borrow another shot's material (${branch}, unrelated=${unrelatedChange})`, async () => {
        const f = await fixture();
        try {
          const before = f.projects.snapshots.get(1)!;
          before.assets[0]!.versions.push({
            ...before.assets[0]!.versions[0]!,
            id: 'other-image-v1',
            sha256: `sha256:${'c'.repeat(64)}`,
          });
          before.timeline.segments[1]!.visuals[0]!.assetVersionRef = 'other-image-v1';
          const reviews = f.service();
          const opened = await reviews.prepare({ principal, contentRef, operationId: 'prepare' });
          const marked = await reviews.annotate({
            principal,
            reviewId: opened.review.reviewId,
            expectedRevision: 1,
            operationId: 'mark',
            body: 'Fix shot one',
            target: { kind: 'segment', segmentId: 'shot-1' },
          });
          const changed = (await f.projects.load({ principal, contentRef })).document;
          changed.timeline.segments[0]!.id = 'shot-2';
          changed.timeline.segments[1]!.id = 'shot-1';
          if (unrelatedChange)
            changed.timeline.events.push({
              id: 'unrelated-caption',
              kind: 'subtitle',
              startTick: 250,
              durationTicks: 10,
              text: 'Later caption',
            });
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
                result:
                  branch === 'receipt'
                    ? receipt
                    : {
                        assetVersionRef: 'other-image-v1',
                        ownerRevision: receipt.ownerRevision,
                      },
              },
            }),
            { code: 'invalid_action' },
          );
        } finally {
          await f.cleanup();
        }
      });
});

describe('stable-identity', () => {
  for (const entity of ['segment', 'artwork-hinted', 'artwork-unhinted'] as const)
    for (const edit of ['insert-before', 'insert-after', 'move-before', 'move-after'] as const)
      for (const branch of ['receipt', 'asset'] as const)
        test(`stable ${entity} permits ${edit} with genuine material change (${branch})`, async () => {
          const f = await fixture();
          try {
            const before = f.projects.snapshots.get(1)!;
            const segmentTarget = entity === 'segment';
            const shotIndex = segmentTarget && edit === 'move-before' ? 1 : 0;
            const originalShot = before.timeline.segments[shotIndex]!;
            const shotId = originalShot.id;
            const useId = originalShot.visuals[0]!.id;
            if (!segmentTarget)
              originalShot.visuals.push({
                id: 'second-overlay',
                generated: { kind: 'overlay', value: 'existing' },
                startTick: 0,
                endTick: 100,
              });
            if (!segmentTarget && edit === 'move-before') originalShot.visuals.reverse();
            const reviews = f.service();
            const opened = await reviews.prepare({ principal, contentRef, operationId: 'prepare' });
            const marked = await reviews.annotate({
              principal,
              reviewId: opened.review.reviewId,
              expectedRevision: 1,
              operationId: 'mark',
              body: 'Replace this drawing',
              target: segmentTarget
                ? { kind: 'segment', segmentId: shotId }
                : {
                    kind: 'artwork',
                    assetVersionRef: 'image-v1',
                    ...(entity === 'artwork-hinted' ? { visualUseId: useId } : {}),
                  },
            });
            const changed = (await f.projects.load({ principal, contentRef })).document;
            changed.assets[0]!.versions.push({
              ...changed.assets[0]!.versions[0]!,
              id: 'changed-v2',
              sha256: `sha256:${'b'.repeat(64)}`,
            });
            const shot = changed.timeline.segments[shotIndex]!;
            const use = shot.visuals.find((visual) => visual.id === useId)!;
            use.assetVersionRef = 'changed-v2';
            if (segmentTarget) {
              if (edit.startsWith('insert')) {
                const insertBefore = edit === 'insert-before';
                if (insertBefore) for (const segment of changed.timeline.segments) segment.startTick += 20;
                const inserted = {
                  id: 'inserted-shot',
                  kind: 'shot' as const,
                  label: 'New shot',
                  startTick: insertBefore ? 0 : 200,
                  durationTicks: 20,
                  visuals: [{ id: 'new-use', generated: { kind: 'solid', value: 'new' }, startTick: 0, endTick: 20 }],
                };
                if (insertBefore) changed.timeline.segments.unshift(inserted);
                else changed.timeline.segments.push(inserted);
              } else {
                const other = changed.timeline.segments[1 - shotIndex]!;
                shot.startTick = edit === 'move-before' ? 0 : 100;
                other.startTick = edit === 'move-before' ? 100 : 0;
                changed.timeline.segments = edit === 'move-before' ? [shot, other] : [other, shot];
              }
            } else if (edit.startsWith('insert')) {
              const inserted = {
                id: 'new-overlay',
                generated: { kind: 'overlay', value: 'new' },
                startTick: 0,
                endTick: 100,
              };
              if (edit === 'insert-before') shot.visuals.unshift(inserted);
              else shot.visuals.push(inserted);
            } else {
              // Preserve identity and its input together while changing its render order.
              const overlay = shot.visuals.find((visual) => visual.id === 'second-overlay')!;
              shot.visuals = edit === 'move-before' ? [use, overlay] : [overlay, use];
            }
            const receipt = await f.projects.save(changed, 'stable-edit');
            const result = await reviews.act({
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
            assert.equal(result.review.annotations[0]!.projectHistory!.at(-1)!.kind, 'addressed');
            assert.deepEqual(result.review.annotations[0]!.anchor, marked.review.annotations[0]!.anchor);
          } finally {
            await f.cleanup();
          }
        });
});

describe('stable-identity-index', () => {
  async function setup(twoSegments: boolean) {
    const root = await mkdtemp(join(tmpdir(), 'f326-real-stable-remap-'));
    await writeFile(join(root, 'a.png'), Buffer.from('encoded-artwork-a'));
    await writeFile(join(root, 'b.png'), Buffer.from('encoded-artwork-b'));
    const assets = new VideoProjectAssetIndex({
      resolveRoot: async (rootId) => ({ root, canonicalWorktreeId: rootId }),
    });
    const a = await assets.inspect({ kind: 'workspace', rootId: 'test-root', path: 'a.png' });
    const document = structuredClone(projectDocumentFixture);
    document.timeline.durationTicks = twoSegments ? 200 : 120;
    document.assets.push({
      id: 'art',
      name: 'Artwork',
      kind: 'image',
      versions: [
        {
          id: 'image-a-v1',
          mediaType: 'image/png',
          ...a,
          recordedAt: document.origin.at,
          origin: document.origin,
        },
      ],
    });
    document.timeline.segments[0]!.id = 'shot-1';
    document.timeline.segments[0]!.durationTicks = twoSegments ? 100 : 120;
    document.timeline.segments[0]!.visuals.push({
      id: 'visual-1',
      assetVersionRef: 'image-a-v1',
      startTick: 0,
      endTick: twoSegments ? 100 : 120,
    });
    if (twoSegments)
      document.timeline.segments.push({
        id: 'shot-2',
        kind: 'shot',
        sceneId: 's1',
        label: 'Second',
        startTick: 100,
        durationTicks: 100,
        visuals: [{ id: 'visual-2', assetVersionRef: 'image-a-v1', startTick: 0, endTick: 100 }],
      });
    const owner = new ProjectContentOwnerService({ dataDir: join(root, 'owner') });
    const projects = new VideoProjectService({ owner, ownerUserId: realPrincipal.userId, assets });
    const created = await projects.create({ principal: realPrincipal, operationId: 'create', document });
    const store = new ArtifactReviewStore(join(root, 'artifact-reviews.sqlite'));
    const reviews = new VideoProjectReviewService({ store: store.ledgers, projects });
    const b = await assets.inspect({ kind: 'workspace', rootId: 'test-root', path: 'b.png' });
    return {
      root,
      store,
      projects,
      reviews,
      contentRef: created.contentRef,
      b,
      async cleanup() {
        store.close();
        await rm(root, { recursive: true, force: true });
      },
    };
  }

  function resultFor(
    branch: 'receipt' | 'asset',
    receipt: Awaited<ReturnType<VideoProjectService['save']>>,
    assetVersionRef: string,
  ) {
    return branch === 'receipt'
      ? {
          contentRef: receipt.contentRef,
          ownerRevision: receipt.ownerRevision,
          blobDigest: receipt.blobDigest,
          operationId: receipt.operationId,
        }
      : { assetVersionRef, ownerRevision: receipt.ownerRevision };
  }

  for (const branch of ['receipt', 'asset'] as const)
    test(`real F138 stable segment follows a genuine reorder (${branch})`, async () => {
      const f = await setup(true);
      try {
        const opened = await f.reviews.prepare({
          principal: realPrincipal,
          contentRef: f.contentRef,
          operationId: 'prepare',
        });
        const marked = await f.reviews.annotate({
          principal: realPrincipal,
          reviewId: opened.review.reviewId,
          expectedRevision: opened.review.revision,
          operationId: 'mark',
          body: 'Replace shot one artwork',
          target: { kind: 'segment', segmentId: 'shot-1' },
        });
        const changed = (await f.projects.load({ principal: realPrincipal, contentRef: f.contentRef })).document;
        changed.assets[0]!.versions.push({
          id: 'image-b-v2',
          mediaType: 'image/png',
          ...f.b,
          recordedAt: changed.origin.at,
          origin: changed.origin,
        });
        const shotOne = changed.timeline.segments[0]!;
        const shotTwo = changed.timeline.segments[1]!;
        shotTwo.startTick = 0;
        shotOne.startTick = 100;
        shotOne.visuals[0]!.assetVersionRef = 'image-b-v2';
        changed.timeline.segments = [shotTwo, shotOne];
        const receipt = await f.projects.save({
          principal: realPrincipal,
          contentRef: f.contentRef,
          expectedOwnerRevision: 1,
          operationId: 'reorder-and-replace',
          document: changed,
        });
        await assert.doesNotReject(
          f.reviews.act({
            principal: realPrincipal,
            reviewId: opened.review.reviewId,
            expectedRevision: marked.review.revision,
            operationId: 'address',
            action: {
              kind: 'addressed',
              annotationId: marked.review.annotations[0]!.id,
              result: resultFor(branch, receipt, 'image-b-v2'),
            },
          }),
        );
      } finally {
        await f.cleanup();
      }
    });

  for (const branch of ['receipt', 'asset'] as const)
    test(`real F138 stable visual-use follows insertion before the use (${branch})`, async () => {
      const f = await setup(false);
      try {
        const opened = await f.reviews.prepare({
          principal: realPrincipal,
          contentRef: f.contentRef,
          operationId: 'prepare',
        });
        const marked = await f.reviews.annotate({
          principal: realPrincipal,
          reviewId: opened.review.reviewId,
          expectedRevision: opened.review.revision,
          operationId: 'mark',
          body: 'Replace this artwork',
          target: { kind: 'artwork', assetVersionRef: 'image-a-v1', visualUseId: 'visual-1' },
        });
        const changed = (await f.projects.load({ principal: realPrincipal, contentRef: f.contentRef })).document;
        changed.assets[0]!.versions.push({
          id: 'image-b-v2',
          mediaType: 'image/png',
          ...f.b,
          recordedAt: changed.origin.at,
          origin: changed.origin,
        });
        changed.timeline.segments[0]!.visuals[0]!.assetVersionRef = 'image-b-v2';
        changed.timeline.segments[0]!.visuals.unshift({
          id: 'new-overlay',
          generated: { kind: 'overlay', value: 'new' },
          startTick: 0,
          endTick: 120,
        });
        const receipt = await f.projects.save({
          principal: realPrincipal,
          contentRef: f.contentRef,
          expectedOwnerRevision: 1,
          operationId: 'insert-and-replace',
          document: changed,
        });
        await assert.doesNotReject(
          f.reviews.act({
            principal: realPrincipal,
            reviewId: opened.review.reviewId,
            expectedRevision: marked.review.revision,
            operationId: 'address',
            action: {
              kind: 'addressed',
              annotationId: marked.review.annotations[0]!.id,
              result: resultFor(branch, receipt, 'image-b-v2'),
            },
          }),
        );
      } finally {
        await f.cleanup();
      }
    });
});

describe('stable-order-index', () => {
  async function setup() {
    const root = await mkdtemp(join(tmpdir(), 'f326-real-stable-visual-segment-'));
    const store = new ArtifactReviewStore(join(root, 'artifact-reviews.sqlite'));
    const assets = new VideoProjectAssetIndex({
      resolveRoot: async (rootId) => ({ root, canonicalWorktreeId: rootId }),
    });
    const doc = structuredClone(projectDocumentFixture);
    const versions = [];
    for (const letter of ['a', 'b']) {
      await writeFile(join(root, `${letter}.png`), Buffer.from(`encoded-artwork-${letter}`));
      const observed = await assets.inspect({ kind: 'workspace', rootId: 'test-root', path: `${letter}.png` });
      versions.push({
        id: `image-${letter}`,
        mediaType: 'image/png',
        ...observed,
        recordedAt: doc.origin.at,
        origin: doc.origin,
      });
    }
    doc.assets.push({ id: 'art', name: 'Artwork', kind: 'image', versions });
    doc.timeline.durationTicks = 360;
    doc.timeline.segments = ['before', 'target', 'after'].map((id, index) => ({
      id: `shot-${id}`,
      kind: 'shot',
      sceneId: 's1',
      label: id,
      startTick: index * 120,
      durationTicks: 100,
      visuals: [
        { id: `overlay-before-${id}`, generated: { kind: 'overlay', value: 'before' }, startTick: 0, endTick: 100 },
        { id: `visual-${id}`, assetVersionRef: 'image-a', startTick: 0, endTick: 100 },
        { id: `overlay-after-${id}`, generated: { kind: 'overlay', value: 'after' }, startTick: 0, endTick: 100 },
      ],
    }));
    const owner = new ProjectContentOwnerService({ dataDir: join(root, 'owner') });
    const projects = new VideoProjectService({ owner, ownerUserId: realPrincipal.userId, assets });
    const created = await projects.create({ principal: realPrincipal, operationId: 'create', document: doc });
    const reviews = new VideoProjectReviewService({ store: store.ledgers, projects });
    return {
      projects,
      reviews,
      contentRef: created.contentRef,
      async cleanup() {
        store.close();
        await rm(root, { recursive: true, force: true });
      },
    };
  }

  const targets = [
    { kind: 'project' },
    { kind: 'segment', segmentId: 'shot-target' },
    { kind: 'artwork', assetVersionRef: 'image-a', visualUseId: 'visual-target' },
  ] as const;
  for (const object of ['segment', 'visual'] as const)
    for (const operation of ['insert-before', 'insert-after', 'move-before', 'move-after'] as const)
      for (const target of targets)
        for (const branch of ['receipt', 'asset'] as const)
          test(`real stable ${object} ${operation} + own bytes ${target.kind} ${branch}`, async () => {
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
                body: 'Replace targeted drawing',
                target,
              });
              const changed = (await f.projects.load({ principal: realPrincipal, contentRef: f.contentRef })).document;
              const shot = changed.timeline.segments.find((s) => s.id === 'shot-target')!;
              const visual = shot.visuals.find((v) => v.id === 'visual-target')!;
              visual.assetVersionRef = 'image-b';
              if (object === 'visual') {
                if (operation === 'insert-before' || operation === 'insert-after') {
                  shot.visuals.splice(operation === 'insert-before' ? 1 : 2, 0, {
                    id: 'new-overlay',
                    generated: { kind: 'overlay', value: 'new' },
                    startTick: 0,
                    endTick: 100,
                  });
                } else {
                  shot.visuals =
                    operation === 'move-before'
                      ? [visual, shot.visuals[0]!, shot.visuals[2]!]
                      : [shot.visuals[0]!, shot.visuals[2]!, visual];
                }
              } else if (operation === 'insert-before' || operation === 'insert-after') {
                changed.timeline.segments.push({
                  id: 'new-shot',
                  kind: 'shot',
                  sceneId: 's1',
                  label: 'new',
                  startTick: operation === 'insert-before' ? 100 : 220,
                  durationTicks: 20,
                  visuals: [],
                });
                changed.timeline.segments.sort((a, b) => a.startTick - b.startTick);
              } else {
                const peer = changed.timeline.segments.find(
                  (s) => s.id === (operation === 'move-before' ? 'shot-before' : 'shot-after'),
                )!;
                [shot.startTick, peer.startTick] = [peer.startTick, shot.startTick];
                changed.timeline.segments.sort((a, b) => a.startTick - b.startTick);
              }
              const receipt = await f.projects.save({
                principal: realPrincipal,
                contentRef: f.contentRef,
                expectedOwnerRevision: 1,
                operationId: `${object}-${operation}`,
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
                  : { assetVersionRef: 'image-b', ownerRevision: receipt.ownerRevision };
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
