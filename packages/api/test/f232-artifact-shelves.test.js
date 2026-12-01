import assert from 'node:assert/strict';
import { test } from 'node:test';

await import('tsx/esm');
const { aggregateThreadArtifacts, projectMessageArtifacts, projectRecentMessageArtifactPage } = await import(
  '../src/domains/cats/services/agents/routing/thread-artifacts-aggregator.ts'
);
const { workCardArtifact } = await import('../src/domains/collaborative-content/works/work-card-artifact.ts');
const { projectRecentWorks } = await import('../../shared/src/recent-works.ts');
const { projectThreadWorks } = await import('../../shared/src/thread-works.ts');
const { resolveWorksPanelPolicy } = await import('../../shared/src/deployment-defaults.ts');
const publicPolicy = resolveWorksPanelPolicy() === 'include-human-attachments';

function message(id, catId, block) {
  return { id, catId, timestamp: 20, extra: { rich: { blocks: [{ v: 1, id: `${id}-block`, ...block }] } } };
}

function generatedImage() {
  return {
    ...message('generated-image', null, {
      kind: 'media_gallery',
      items: [{ url: '/uploads/generated.png' }],
    }),
    from: { kind: 'system', service: 'media-publication' },
    source: { connector: 'content-review', meta: { kind: 'generated_media_publication' } },
  };
}

const cases = [
  ['human screenshot', null, { kind: 'media_gallery', items: [{ url: '/uploads/screenshot.png' }] }, 'material'],
  ['human attachment', null, { kind: 'file', fileName: 'draft.pdf', url: '/uploads/draft.pdf' }, 'material'],
  [
    'cat image without registration',
    'codex61-sol',
    { kind: 'media_gallery', items: [{ url: '/uploads/plain.png' }] },
    'work',
  ],
  [
    'cat video',
    'codex61-sol',
    { kind: 'file', fileName: 'clip.mp4', mimeType: 'video/mp4', url: '/uploads/clip.mp4' },
    'work',
  ],
  ['cat file', 'codex61-sol', { kind: 'file', fileName: 'guide.md', url: '/uploads/guide.md' }, 'work'],
  ['cat html widget', 'codex61-sol', { kind: 'html_widget', html: '<p>Draft</p>' }, 'work'],
  ['audio', 'codex61-sol', { kind: 'audio', text: 'hello' }, 'material'],
  ['diff', 'codex61-sol', { kind: 'diff', filePath: 'src/app.ts', diff: '+line' }, 'material'],
  ['interactive', 'codex61-sol', { kind: 'interactive', interactiveType: 'confirm', title: 'Decide' }, 'material'],
];

for (const [name, catId, block, shelf] of cases) {
  test(`KD-10 projects ${name} to ${shelf} at its source`, () => {
    const [item] = projectMessageArtifacts([message(name, catId, block)]);
    assert.equal(item.shelf, shelf);
    assert.equal(item.sourceMessageId, name);
  });
}

test('KD-10 platform-generated images retain their delivery shelf, including legacy rows without from', () => {
  const generated = generatedImage();
  const { from: _legacyMissing, ...legacy } = generated;
  for (const source of [generated, legacy]) {
    const [item] = projectMessageArtifacts([source]);
    assert.equal(item.shelf, 'work');
    assert.equal(item.catId, null, 'publication provenance stays intact');
    assert.equal(item.sourceMessageId, generated.id);
  }
});

test('KD-10 unattributed external, plugin and system attachments remain reference material', () => {
  for (const from of [
    { kind: 'external', connectorId: 'external-reference' },
    { kind: 'plugin', instanceId: 'plugin-reference' },
    { kind: 'system', service: 'unrelated-notice' },
  ]) {
    const [item] = projectMessageArtifacts([
      { ...message('reference', null, { kind: 'media_gallery', items: [{ url: '/uploads/reference.png' }] }), from },
    ]);
    assert.equal(item.shelf, 'material');
  }
});

test('KD-10 materials do not invalidate the recent-work frontier or consume its bounded work budget', async () => {
  const { hasRecentWorkPublication } = await import(
    '../src/domains/cats/services/agents/routing/recent-global-work-reader.ts'
  );
  for (const [name, catId, block, shelf] of cases) {
    const publication = message(name, catId, block);
    const page = projectRecentMessageArtifactPage(publication, 1);
    assert.equal(page.total, shelf === 'work' ? 1 : 0, name);
    assert.equal(hasRecentWorkPublication(publication), shelf === 'work', name);
  }
  assert.equal(hasRecentWorkPublication(generatedImage()), true);
});

test('KD-10 native human attachment and cat publication use the same source rule', () => {
  for (const catId of [null, 'codex61-sol']) {
    const [item] = projectMessageArtifacts([
      { id: 'native', catId, timestamp: 1, contentBlocks: [{ type: 'image', url: '/uploads/same.png' }] },
    ]);
    assert.equal(item.shelf, catId === null ? 'material' : 'work');
    assert.deepEqual(item.publicationItem, { kind: 'content-block', index: 0 });
  }
});

function humanWork() {
  return workCardArtifact({
    reference: { contentRef: `work:${'a'.repeat(64)}`, ownerRevision: 1 },
    revision: { committedAt: '2026-11-24T12:00:00Z', committedBy: { kind: 'human', actorId: 'operator' } },
    description: { mediaType: 'text/html' },
    version: { title: 'You manuscript' },
    currentOwnerRevision: 1,
  });
}

test('KD-10 stored human Work belongs to work independent of catId and lineage', () => {
  const item = humanWork();
  assert.equal(item.catId, null);
  assert.equal(item.shelf, 'work');
  const { work: _unavailable, ...withoutLineage } = item;
  assert.equal(withoutLineage.shelf, 'work');
  assert.deepEqual(projectThreadWorks([withoutLineage], false), [withoutLineage]);
  assert.equal(
    projectRecentWorks([{ ...withoutLineage, threadId: 'T', threadTitle: 'Thread' }], 'unavailable').length,
    1,
  );
});

test('KD-10 PRs enter work while implicit ledger remains in the original full catalogue only', () => {
  const items = aggregateThreadArtifacts({
    messages: [],
    prTasks: [{ subjectKey: 'pr:org/repo#12', title: 'Delivery', ownerCatId: null, updatedAt: 2 }],
    fileLedger: [{ ref: 'internal.md', label: 'Internal', updatedBy: 'codex61-sol', updatedAt: 1 }],
  });
  assert.equal(items.find((item) => item.type === 'pr').shelf, 'work');
  assert.ok(
    items.some((item) => item.ref === 'internal.md'),
    'raw catalogue preserves ledger and return coordinates',
  );
  assert.equal(items.find((item) => item.ref === 'internal.md').shelf, undefined);
});

test('KD-10 materials do not acquire work-family folding even if lineage is available', () => {
  const material = {
    type: 'image',
    shelf: 'material',
    name: 'Screenshot',
    catId: null,
    sourceMessageId: 'first',
    createdAt: 1,
    work: { contentRef: 'same-family', ownerRevision: 1, currentOwnerRevision: 2 },
  };
  const rows = [material, { ...material, sourceMessageId: 'second', createdAt: 2 }];
  assert.deepEqual(
    projectThreadWorks(rows, true, 'split-shelves'),
    [],
    'work projector consumes shelf instead of inferring delivery',
  );
});

test('KD-10 thread, global pages and both home readers consume the same shelves with unavailable lineage', async (t) => {
  const { default: Fastify } = await import('fastify');
  const { createCatId } = await import('@cat-cafe/shared');
  const { threadsRoutes } = await import('../src/routes/threads.ts');
  const { MessageStore } = await import('../src/domains/cats/services/stores/ports/MessageStore.ts');
  const { TaskStore } = await import('../src/domains/cats/services/stores/ports/TaskStore.ts');
  const store = new MessageStore();
  const thread = { id: 'shelf-thread', title: 'Shelf contract', createdBy: 'shelf-owner' };
  for (const [index, [name, catId, block]] of cases.entries()) {
    store.append({
      userId: thread.createdBy,
      threadId: thread.id,
      timestamp: 1000 + index,
      content: '',
      mentions: [],
      from: catId ? { kind: 'agent', catId: createCatId(catId) } : { kind: 'user', userId: thread.createdBy },
      extra: { rich: { blocks: [{ v: 1, id: name, ...block }] } },
    });
  }
  const { from, source, extra } = generatedImage();
  const generated = store.append({
    from,
    source,
    extra,
    userId: thread.createdBy,
    threadId: thread.id,
    timestamp: 2000,
    content: '原请求生成的图片',
    mentions: [],
  });
  const owned = { ...humanWork(), threadId: thread.id, threadTitle: thread.title };
  const app = Fastify();
  await app.register(threadsRoutes, {
    threadStore: {
      get: async (id) => (id === thread.id ? thread : null),
      list: async () => [thread],
      getThreadMemory: async () => ({
        recentArtifacts: [
          { type: 'file', ref: 'undelivered.md', label: 'Undelivered', updatedBy: 'codex61-sol', updatedAt: 1 },
        ],
      }),
    },
    messageStore: store,
    taskStore: new TaskStore(),
    artifactWorkLineage: {
      current: undefined,
      independent: {
        readThread: async () => ({ artifacts: [owned], snapshot: 'owner-snapshot' }),
        readRecent: async () => ({ artifacts: [owned], complete: true }),
      },
    },
  });
  t.after(() => app.close());
  const read = async (url) => {
    const response = await app.inject({ url, headers: { 'x-cat-cafe-user': thread.createdBy } });
    assert.equal(response.statusCode, 200, response.body);
    return response.json();
  };
  const threadRead = await read(`/api/threads/${thread.id}/artifacts?view=works`);
  assert.equal(threadRead.artifacts.find((item) => item.sourceMessageId === generated.id)?.shelf, 'work');
  const workRows = threadRead.artifacts.filter((item) => item.shelf === 'work');
  const materialRows = threadRead.artifacts.filter((item) => item.shelf === 'material');
  assert.equal(threadRead.workLineage, 'unavailable');
  assert.equal(threadRead.total, workRows.length + (publicPolicy ? 3 : 0));
  assert.equal(workRows.length, 6, 'cat image/video/file/html, generated image and human Work');
  assert.equal(
    materialRows.length,
    publicPolicy ? 3 : 5,
    'public admits human attachments/audio while split shelves retain all materials',
  );
  if (publicPolicy)
    assert.ok(
      threadRead.artifacts.every(
        (item) => item.type !== 'code' && !(item.type === 'widget' && item.shelf === 'material'),
      ),
    );
  for (const url of [
    '/api/artifacts?view=works&read=pages',
    '/api/artifacts?view=works&read=pages&surface=home',
    '/api/artifacts?view=recent-works&limit=12',
  ]) {
    const body = await read(url);
    assert.equal(body.workLineage, 'unavailable');
    assert.deepEqual(
      new Set(body.artifacts.filter((item) => item.shelf === 'work').map((item) => item.name)),
      new Set(workRows.map((item) => item.name)),
      url,
    );
    if (url.includes('surface=home') || url.includes('recent-works'))
      assert.ok(body.artifacts.every((item) => item.shelf === 'work'));
    else assert.equal(body.artifacts.filter((item) => item.shelf === 'material').length, materialRows.length);
  }
  const full = await read('/api/artifacts');
  assert.ok(
    full.artifacts.some((item) => item.ref === 'undelivered.md'),
    'legacy full API retains the implicit ledger',
  );
  assert.ok(
    full.artifacts.some((item) => item.shelf === 'material'),
    'legacy full API retains human attachments',
  );

  await t.test('KD-10 rejects old admission cursors while current continuation and refresh remain valid', async () => {
    const url = '/api/artifacts?view=works&read=pages&surface=home';
    const first = await read(url);
    const current = first.refreshCursor;
    assert.ok(current.startsWith('w2.'));
    const state = JSON.parse(Buffer.from(current.slice(3), 'base64url').toString());
    const otherPolicy = structuredClone(state);
    otherPolicy.scope = JSON.stringify([
      'all',
      true,
      'shelves-kd10',
      ...(publicPolicy ? [] : ['include-human-attachments']),
    ]);
    for (const parameter of ['cursor', 'refresh']) {
      const rejected = await app.inject({
        url: `${url}&${parameter}=${encodeURIComponent(`w2.${Buffer.from(JSON.stringify(otherPolicy)).toString('base64url')}`)}`,
        headers: { 'x-cat-cafe-user': thread.createdBy },
      });
      assert.equal(rejected.statusCode, 400, 'cursor must belong to its deployment policy');
    }
    state.scope = JSON.stringify(['all', true]); // The real pre-KD-10 admission scope.
    const old = `w2.${Buffer.from(JSON.stringify(state)).toString('base64url')}`;
    for (const parameter of ['cursor', 'refresh']) {
      const rejected = await app.inject({
        url: `${url}&${parameter}=${encodeURIComponent(old)}`,
        headers: { 'x-cat-cafe-user': thread.createdBy },
      });
      assert.equal(rejected.statusCode, 400, rejected.body);
      await read(`${url}&${parameter}=${encodeURIComponent(current)}`);
    }
  });
});
