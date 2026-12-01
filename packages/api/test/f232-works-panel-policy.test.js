import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';

await import('tsx/esm');
const shelves = await import('../../shared/src/artifact-shelf.ts');
const defaults = await import('../../shared/src/deployment-defaults.ts');
const { projectRecentWorks } = await import('../../shared/src/recent-works.ts');
const { projectThreadWorks } = await import('../../shared/src/thread-works.ts');
const profiles = JSON.parse(readFileSync(new URL('../../shared/src/deployment-profiles.json', import.meta.url)));
const row = (type, catId, shelf) => ({
  type,
  catId,
  shelf,
  name: 'delivery',
  sourceMessageId: 'original',
  createdAt: 1,
});
const human = {
  ...row('image', null, 'material'),
  ref: 'same-reference',
  publicationItem: { kind: 'content-block', index: 0 },
  work: { contentRef: 'same-family', ownerRevision: 1, currentOwnerRevision: 2 },
};

test('keeps public human attachment coordinates without folding their work references', () => {
  const rows = [human, { ...human, sourceMessageId: 'second', createdAt: 2 }];
  assert.deepEqual(
    projectThreadWorks(rows, true, 'include-human-attachments').map((item) => item.sourceMessageId),
    ['second', 'original'],
  );
  assert.deepEqual(projectThreadWorks(rows, true, 'split-shelves'), []);
});

test('still folds registered works by their owner revision under both policies', () => {
  const first = { ...human, shelf: 'work' };
  const latest = { ...first, sourceMessageId: 'latest', work: { ...first.work, ownerRevision: 2 } };
  for (const policy of ['split-shelves', 'include-human-attachments'])
    assert.deepEqual(projectThreadWorks([first, latest], true, policy), [latest]);
});

test('admits only existing public attachment kinds and keeps shelves mutually exclusive', () => {
  const cases = [
    [row('image', null, 'material'), true],
    [row('video', null, 'material'), true],
    [row('file', null, 'material'), true],
    [row('audio', 'codex', 'material'), true],
    [row('audio', null, 'material'), false],
    [row('code', 'codex', 'material'), false],
    [row('widget', 'codex', 'material'), false],
    [row('file', 'codex'), false],
    [row('file', null, 'work'), true],
  ];
  for (const [artifact, publicAdmitted] of cases) {
    const before = structuredClone(artifact);
    for (const policy of ['split-shelves', 'include-human-attachments']) {
      const admitted = shelves.isWorksPanelArtifact(artifact, policy);
      assert.equal(admitted, policy === 'split-shelves' ? artifact.shelf === 'work' : publicAdmitted);
      assert.equal(shelves.isMaterialShelfArtifact(artifact, policy), artifact.shelf === 'material' && !admitted);
      assert.equal(shelves.isWorksCatalogueArtifact(artifact, true, policy), artifact.shelf === 'work');
      assert.equal(
        shelves.isWorksCatalogueArtifact(artifact, false, policy),
        policy === 'split-shelves' ? artifact.shelf !== undefined : publicAdmitted,
      );
    }
    assert.deepEqual(artifact, before);
  }
});

test('keeps human attachments and cat audio out of homepage recent works', () => {
  const rows = [human, row('audio', 'codex', 'material'), row('file', 'codex', 'work')].map((artifact) => ({
    ...artifact,
    threadId: 'thread',
    threadTitle: 'Thread',
  }));
  assert.deepEqual(
    projectRecentWorks(rows, 'unavailable').map((item) => item.type),
    ['file'],
  );
});

test('projects the explicit public policy through the existing deployment data channel', () => {
  const selected = structuredClone(Object.values(profiles.profiles)[0]);
  const input = {
    ...structuredClone(profiles),
    activeProfile: 'home',
    profiles: {
      home: { ...selected, worksPanelPolicy: 'split-shelves' },
      opensource: { ...selected, worksPanelPolicy: 'include-human-attachments' },
    },
  };
  const before = structuredClone(input);
  assert.equal(defaults.resolveWorksPanelPolicy(input), 'split-shelves');
  const projected = defaults.projectDeploymentProfiles(input, 'opensource');
  assert.equal(defaults.resolveWorksPanelPolicy(projected), 'include-human-attachments');
  assert.deepEqual(Object.keys(projected.profiles), ['opensource']);
  assert.deepEqual(defaults.projectDeploymentProfiles(projected, 'opensource'), projected);
  assert.deepEqual(input, before);
  const legacy = { ...input, profiles: { home: selected } };
  delete selected.worksPanelPolicy;
  assert.equal(defaults.resolveWorksPanelPolicy(legacy), 'split-shelves');
  assert.throws(
    () => defaults.resolveWorksPanelPolicy({ ...legacy, profiles: { home: { ...selected, worksPanelPolicy: 'bad' } } }),
    /worksPanelPolicy/,
  );
});

test('public ordered reads reach an older human attachment behind 600 diff cards within bounded scans', async () => {
  const { MessageStore } = await import('../src/domains/cats/services/stores/ports/MessageStore.ts');
  const { readWorksMessageChunk } = await import('../src/domains/cats/services/agents/routing/global-works-stream.ts');
  const store = new MessageStore({ maxMessages: 1024 });
  const append = (timestamp, from, publication) =>
    store.append({ threadId: 'thread', userId: 'alice', timestamp, from, content: '', mentions: [], ...publication });
  const original = append(
    1,
    { kind: 'user', userId: 'alice' },
    {
      contentBlocks: [{ type: 'image', url: '/uploads/older-human.png' }],
    },
  );
  for (let index = 0; index < 600; index += 1)
    append(
      index + 2,
      { kind: 'agent', catId: 'codex' },
      {
        extra: { rich: { blocks: [{ kind: 'diff', v: 1, id: `diff-${index}`, filePath: 'change.ts', hunks: [] }] } },
      },
    );
  const input = {
    store,
    indexOwner: 'alice',
    viewer: 'alice',
    startedAt: 1000,
    position: {},
    threads: new Map([['thread', 'Thread']]),
    filter: 'all',
    home: false,
    policy: 'include-human-attachments',
    limit: 24,
    rawBudget: 512,
    accepted: async () => [],
  };
  const first = await readWorksMessageChunk(input);
  assert.deepEqual(first.rows, []);
  assert.ok(first.tail);
  const second = await readWorksMessageChunk({ ...input, position: first.tail, rawBudget: 256 });
  assert.equal(second.tail, null);
  assert.deepEqual(
    second.rows.map(({ artifact }) => artifact.sourceMessageId),
    [original.id],
  );
  assert.equal(second.rows[0].artifact.shelf, 'material');
  assert.equal(second.rows[0].artifact.url, '/uploads/older-human.png');
});
