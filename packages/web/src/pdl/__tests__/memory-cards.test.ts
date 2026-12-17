import { readFileSync } from 'node:fs';
import { expect, it } from 'vitest';
import { createOwnerConsole } from './owner-console';
import { ownerData } from './owner-fixtures';

function memoryConsole(family = 'profile', entries: object[] = [], lang = 'zh') {
  const memory = ownerData().memory;
  const raw = {
    ...memory,
    deferred: { entries: [], load: '', nextCursor: null },
    reads: Object.fromEntries(
      Object.keys(memory.reads).map((key) => [
        key,
        {
          data: { entries: key === family ? entries : [] },
          loading: false,
          error: false,
        },
      ]),
    ),
  };
  const c = createOwnerConsole({ sources: { memory: raw } });
  c.read(readFileSync('public/pdl/engine/i18n.js', 'utf8'));
  for (const locale of ['zh', 'en']) {
    c.context.__pack = JSON.parse(readFileSync(`public/pdl/themes/default/i18n/${locale}/chat.json`, 'utf8'));
    c.read(`defineI18n('${locale}', __pack)`);
  }
  c.context.S.lang = lang;
  c.context.CS.m.cat = family;
  return { ...c, raw, project: () => c.read('projectMemory(undefined, true).cafeMemory') };
}

it('hides idle empty deferred clues while preserving loading, failure and retained clues', () => {
  const c = memoryConsole('person');
  expect(c.project().deferred).toBeNull();
  for (const deferred of [
    { entries: [], load: 'loading' },
    { entries: [], load: 'error' },
    { entries: [{ receiptId: 'r' }], load: '' },
  ]) {
    c.push({ memory: { ...c.raw, deferred } });
    expect(c.project().deferred).toMatchObject(deferred);
  }
});

it('shows authorized profile sections without frontmatter and distinguishes unset layers from empty search results', () => {
  const c = memoryConsole('profile', [
    {
      id: 'corpus',
      layer: 'corpus',
      title: 'corpus',
      revision: 'r',
      status: 'active',
      content: '---\nprivate-key: hidden\n---\n## 技术背景\n熟悉 Java。\n\n## 近期目标\n准备英语考试。',
      preview: {
        readCount: 7,
        sources: { status: 'ready', sources: [{ label: '备考原话', canOpen: true, threadId: 't', messageId: 'm' }] },
      },
    },
  ]);
  const row = c.project().all.items[0];
  expect(row.title).toBe('corpus');
  expect(row.card.title).toBe('共同背景与事实');
  expect(row.card.sections).toEqual([
    { title: '技术背景', body: '熟悉 Java。' },
    { title: '近期目标', body: '准备英语考试。' },
  ]);
  expect(row.card.meta).toContain('已记录读取 7 次');
  expect(row.card.sources[0]).toMatchObject({ act: 'msgJump', args: { t: 't', mid: 'm' } });
  expect(c.project().all.profileLayers).toEqual(
    expect.arrayContaining([
      expect.objectContaining({ layer: 'capsule', configured: false }),
      expect.objectContaining({ layer: 'corpus', configured: true }),
    ]),
  );
  c.context.CS.m.q = '找不到的内容';
  expect(c.project().all.items).toEqual([]);
  expect(c.project().all.profileLayers.find((layer: { layer: string }) => layer.layer === 'corpus').configured).toBe(
    true,
  );
});

it('projects quotes, dimensions, entity aliases and bounded event context into different card contents', () => {
  const taste = memoryConsole('taste', [
    {
      id: 'taste',
      title: '旧题',
      takeaway: '纸面要有层次',
      dimension: 'design',
      quotes: ['保留暖纸'],
      scene: '读记忆',
      recall: { search: { hits: 3 } },
    },
  ]);
  expect(taste.project().all.items[0]).toMatchObject({
    title: '纸面要有层次',
    card: {
      label: '设计',
      quotes: [{ text: '保留暖纸' }],
      body: '读记忆',
      meta: expect.stringContaining('检索命中 3 次'),
    },
  });
  const entity = memoryConsole('entity', [
    { id: 'e', canonicalName: '纸面', entityType: 'concept', aliases: ['暖纸', '磨砂纸'], stance: 'endorsed' },
  ]);
  expect(entity.project().all.items[0].title).toBe('纸面');
  expect(entity.project().all.items[0].card).toMatchObject({
    label: '概念',
    tags: [{ label: '暖纸' }, { label: '磨砂纸' }],
    body: '认可',
  });
  const event = memoryConsole('event', [
    {
      eventId: 'ev',
      type: 'math_beauty',
      cat: 'cat-a',
      summary: 'x'.repeat(250),
      timestamp: 10,
      updatedAt: 20,
      threadId: 'invisible',
      messageId: 'private',
    },
  ]);
  const card = event.project().all.items[0].card;
  expect(event.project().all.items[0].title).toBe('x'.repeat(250));
  expect(card.title).toBe('纠偏现场');
  expect(card.body).toHaveLength(201);
  expect(card.time).toBe(10);
  expect(card.sources, 'Raw event coordinates are never treated as authorized source links').toEqual([]);
});

it('keeps native record titles distinct while card titles and both titles remain searchable', () => {
  const profile = memoryConsole('profile', [
    { id: 'a', layer: 'primer', title: '与甲猫的约定', relationshipKey: 'cat-a' },
    { id: 'b', layer: 'primer', title: '与乙猫的约定', relationshipKey: 'cat-b' },
  ]);
  profile.context.CS.m.matterQuery = '主题';
  expect(profile.project()).toMatchObject({ q: '', matterQuery: '主题' });
  expect(profile.project().all.items.map((row: { title: string }) => row.title)).toEqual([
    '与甲猫的约定',
    '与乙猫的约定',
  ]);
  for (const query of ['专属相处约定', '与甲猫']) {
    profile.context.CS.m.q = query;
    expect(profile.project().all.items).toHaveLength(query === '与甲猫' ? 1 : 2);
  }
  const events = memoryConsole('event', [
    { eventId: 'a', type: 'math_beauty', summary: '先回到原始事实' },
    { eventId: 'b', type: 'unknown_first' },
  ]);
  expect(events.project().all.items.map((row: { title: string }) => row.title)).toEqual([
    '先回到原始事实',
    'unknown_first',
  ]);
  events.context.CS.m.q = '纠偏现场';
  expect(events.project().all.items).toHaveLength(2);
});

it('localizes real entity stance values, omits unknown and searches only visible card text', () => {
  const c = memoryConsole(
    'entity',
    [
      {
        id: 'sha256:private-id',
        canonicalName: 'Warm paper',
        entityType: 'concept',
        stance: 'endorsed',
        aliases: ['Frosted'],
        status: 'active',
      },
      { id: 'other', canonicalName: 'Unclassified', entityType: 'concept', stance: 'unknown' },
    ],
    'en',
  );
  expect(c.project().all.items[0].card).toMatchObject({ label: 'Concept', body: 'Endorsed' });
  expect(c.project().all.items[1].card.body).toBe('');
  for (const query of ['sha256', 'private-id', 'canonicalName', 'active', 'unknown']) {
    c.context.CS.m.q = query;
    expect(c.project().all.items, query).toEqual([]);
  }
  c.context.CS.m.q = 'frosted';
  expect(c.project().all.items).toHaveLength(1);
  c.context.CS.m.q = 'endorsed';
  expect(c.project().all.items).toHaveLength(1);
});

it('keeps unread/error counts unknown and represents incomplete pages as lower bounds', () => {
  const c = memoryConsole('person', [{ personId: 'one', displayName: '熟人' }]);
  c.push({
    memory: {
      ...c.raw,
      reads: {
        ...c.raw.reads,
        person: { data: { entries: [{ personId: 'one' }], meta: { hasMore: true } } },
        profile: { data: null, loading: true, error: false },
        event: { data: null, loading: false, error: true },
      },
    },
  });
  expect(c.project().counts).toMatchObject({ person: '1+', profile: null, event: null, entity: 0, taste: 0 });
});

it('hides retained counts during reload and surfaces an error before the loading state', () => {
  const c = memoryConsole('person', [{ personId: 'one', displayName: '熟人' }]);
  for (const error of [false, true]) {
    c.push({
      memory: {
        ...c.raw,
        reads: {
          ...c.raw.reads,
          person: { ...c.raw.reads.person, loading: true, error },
        },
      },
    });
    const projection = c.project();
    expect(projection.counts.person).toBeNull();
    expect(projection.all.cats.find((item: { v: string }) => item.v === 'person').count).toBeNull();
    expect(projection.all.load).toBe(error ? 'error' : 'loading');
  }
});

it('returns a retired saved category to an available memory family', () => {
  const c = memoryConsole('person', [{ personId: 'one', displayName: '熟人' }]);
  c.context.CS.m.cat = 'meeting';
  expect(c.project().all.cat).toBe('person');
  expect(c.project().all.items[0].title).toBe('熟人');
});
