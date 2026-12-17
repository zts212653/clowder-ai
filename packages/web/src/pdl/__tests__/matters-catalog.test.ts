import { readFileSync } from 'node:fs';
import { createContext, runInContext } from 'node:vm';
import { expect, it, vi } from 'vitest';

it('scopes directory reads and counts by thread, retains honest pagination and groups admitted cards', async () => {
  const needed = new Set<string>();
  const calls: unknown[] = [];
  const entries = [
    {
      matterId: 'related',
      title: '原约定',
      hasThreadSource: true,
      entryCount: 3,
      description: '可读摘要',
      summaryStatus: 'sources_changed',
      descriptionAuthor: { kind: 'agent', catId: 'cat' },
    },
    { matterId: 'recent', title: '近期约定', hasThreadSource: false },
  ];
  const context = createContext({
    VM: {},
    A: {},
    INPUTS: {},
    S: { thread: 'here' },
    CS: { m: { q: '全局查找', matterQuery: '', matterId: '' } },
    projectionNeeded: needed,
    heldNeeded: needed,
    onStart: vi.fn(),
    settleHold: (p: unknown) => p,
    render: vi.fn(),
    tc: (v: string) => v,
    api: {
      on: vi.fn(),
      get: async (_path: string, params: unknown) => {
        calls.push(params);
        return { items: entries, nextCursor: 'next' };
      },
    },
  });
  runInContext(readFileSync('public/pdl/engine/i18n.js', 'utf8'), context);
  context.__pack = JSON.parse(readFileSync('public/pdl/themes/default/i18n/zh/chat.json', 'utf8'));
  runInContext("defineI18n('zh', __pack)", context);
  runInContext(readFileSync('public/pdl-app/matters.js', 'utf8'), context);
  runInContext('projectData = () => matterData; pushProjectData = () => {}; matterPublish = () => {};', context);
  expect(runInContext('matterDirectoryCount()', context)).toBeNull();
  const firstKey = runInContext('matterSourceKey(false)', context);
  await runInContext('matterPull(false, matterCatalogId(), false)', context);
  expect(calls[0]).toEqual({ threadId: 'here', query: '', limit: '12' });
  expect(runInContext('matterDirectoryCount()', context)).toBe('2+');
  const model = runInContext('VM.memoryMatters()', context);
  expect(model.groups.map((g: { title: string; items: object[] }) => [g.title, g.items.length])).toEqual([
    ['与当前对话相关', 1],
    ['其他对话近期更新', 1],
  ]);
  expect(model.items[0].card).toMatchObject({
    title: '原约定',
    body: '可读摘要',
    label: '来源有更新',
    cat: 'cat',
    meta: '3 条记录',
  });
  runInContext("INPUTS.matterQuery({target:{value:'原约定'}})", context);
  expect(context.CS.m.q).toBe('全局查找');
  expect(context.CS.m.matterQuery).toBe('原约定');
  expect(runInContext('VM.memoryMatters().query', context)).toBe('原约定');
  expect(runInContext('matterSourceKey(false)', context)).not.toBe(firstKey);
  context.S.thread = 'elsewhere';
  expect(runInContext('matterDirectoryCount()', context)).toBeNull();
});
