import type { MatterEntryView, MatterPage } from '@cat-cafe/shared';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MemoryMatterDetail } from '../MemoryMatterDetail';

const request = vi.hoisted(() => vi.fn());
vi.mock('@/utils/api-client', () => ({ apiFetch: request }));
vi.mock('@/hooks/useCatData', () => ({ useCatData: () => ({ getCatById: () => undefined }) }));
vi.mock('next/link', () => ({
  default: ({ children, ...props }: React.AnchorHTMLAttributes<HTMLAnchorElement>) => <a {...props}>{children}</a>,
}));

// 小团团审 #7514：主人打开「更换来源」后切到后台，猫在这期间更正了这条；切回来页面自动重读出新版本，
// 表单却还对着更正前的那条，保存发出「新版本 + 旧编号」，两次都失败，提示还叫人去检查内容。
let host: HTMLDivElement;
let root: Root;
beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  Object.defineProperty(document, 'hidden', { value: false, configurable: true });
  host = document.createElement('div');
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  vi.clearAllMocks();
});

const entry = (entryId: string, status: MatterEntryView['status'], extra: Partial<MatterEntryView> = {}) =>
  ({
    entryId,
    status,
    sourceStatus: 'thread_only',
    summary: `${entryId} 的归纳`,
    attribution: 'author',
    source: { kind: 'thread', threadId: 'thread-test', origin: 'explicit' },
    ...extra,
  }) as MatterEntryView;
const page = (revision: number, entries: MatterEntryView[]): MatterPage => ({
  matter: { matterId: 'page', title: 'Page', description: '', revision, status: 'active', createdAt: 1, updatedAt: 1 },
  entries,
});
const replacedPage = page(2, [entry('old', 'superseded', { supersededBy: 'new' }), entry('new', 'active')]);
const retiredPage = page(2, [entry('old', 'retired')]);

function serve(pages: { current: MatterPage }, refusal?: { status: number; body: unknown }) {
  request.mockImplementation((_path: string, init?: RequestInit) => {
    if (init?.method === 'POST')
      return Promise.resolve(
        refusal
          ? Response.json(refusal.body, { status: refusal.status })
          : Response.json({ outcome: 'applied', matter: { matterId: 'page', revision: 3, status: 'active' } }),
      );
    return Promise.resolve(Response.json(pages.current));
  });
}
const button = (label: string) => [...host.querySelectorAll('button')].find((b) => b.textContent === label);
const summaryBox = () => host.querySelector<HTMLTextAreaElement>('textarea[aria-label="归纳（非原话）"]');
async function typeSummary(text: string) {
  const box = summaryBox();
  if (!box) throw new Error('summary box missing');
  const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set;
  await act(async () => {
    setter?.call(box, text);
    box.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
async function openOldEntry(pages: { current: MatterPage }) {
  await act(async () => root.render(<MemoryMatterDetail matterId="page" />));
  await act(async () => button('更换来源')?.click());
  await typeSummary('主人新写的归纳');
  return pages;
}
const posts = () => request.mock.calls.filter(([, init]) => init?.method === 'POST');
const save = () =>
  act(async () => host.querySelector('form')?.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true })));

it('a reread while editing says the entry was corrected and moves the form to the current one only when asked', async () => {
  const pages = { current: page(1, [entry('old', 'active')]) };
  serve(pages);
  await openOldEntry(pages);

  pages.current = replacedPage;
  await act(async () => document.dispatchEvent(new Event('visibilitychange')));
  expect(host.textContent).toContain('这一条在你编辑时已被更正');
  await save();
  expect(posts()).toHaveLength(0);

  await act(async () => button('改到当前这条')?.click());
  expect(summaryBox()?.value).toBe('主人新写的归纳');
  await save();
  expect(JSON.parse(posts()[0]?.[1].body as string)).toMatchObject({
    operation: 'correct',
    expectedRevision: 2,
    entryId: 'new',
    summary: '主人新写的归纳',
  });
});

it('a refusal for a replaced entry says why, and rereading keeps what was typed', async () => {
  const pages = { current: page(1, [entry('old', 'active')]) };
  serve(pages, { status: 409, body: { error: 'entry_superseded', currentEntryId: 'new' } });
  await openOldEntry(pages);

  await save();
  const alert = host.querySelector('[role=alert]')?.textContent ?? '';
  expect(alert).toContain('已被更正');
  expect(alert).not.toContain('检查内容');

  pages.current = replacedPage;
  await act(async () => button('重新读取')?.click());
  expect(summaryBox()?.value).toBe('主人新写的归纳');
  expect(button('改到当前这条')).toBeDefined();
});

// 小团团审 #7514 补充：重读后直接点新条目自己的「更换来源」，链接、归纳、引用三处草稿都要留着；点别的条目照旧用那条的内容。
async function typeInto(label: string, text: string) {
  const box = host.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[aria-label="${label}"]`);
  if (!box) throw new Error(`${label} missing`);
  const proto = box instanceof HTMLInputElement ? HTMLInputElement.prototype : HTMLTextAreaElement.prototype;
  await act(async () => {
    Object.getOwnPropertyDescriptor(proto, 'value')?.set?.call(box, text);
    box.dispatchEvent(new Event('input', { bubbles: true }));
  });
}
const draft = () =>
  ['对话或消息链接', '归纳（非原话）', '引用原文'].map(
    (label) => host.querySelector<HTMLInputElement | HTMLTextAreaElement>(`[aria-label="${label}"]`)?.value,
  );
const changeSourceOf = (summary: string) =>
  [...host.querySelectorAll('article')]
    .find((article) => article.textContent?.includes(summary))
    ?.querySelector<HTMLButtonElement>('button');

it('reselecting the entry that continues the corrected one keeps the whole draft; another entry opens fresh', async () => {
  const other = entry('other', 'active', {
    source: { kind: 'thread', threadId: 'thread-other', origin: 'explicit' },
  });
  const pages = { current: page(1, [entry('old', 'active'), other]) };
  serve(pages);
  await act(async () => root.render(<MemoryMatterDetail matterId="page" />));
  await act(async () => changeSourceOf('old 的归纳')?.click());
  await typeInto('对话或消息链接', '/thread/thread-owner');
  await typeInto('归纳（非原话）', '主人新写的归纳');
  await typeInto('引用原文', '主人新贴的引用');

  pages.current = page(2, [entry('old', 'superseded', { supersededBy: 'new' }), entry('new', 'active'), other]);
  await act(async () => document.dispatchEvent(new Event('visibilitychange')));
  await act(async () => changeSourceOf('new 的归纳')?.click());
  expect(draft()).toEqual(['/thread/thread-owner', '主人新写的归纳', '主人新贴的引用']);
  expect(posts()).toHaveLength(0);

  await act(async () => changeSourceOf('other 的归纳')?.click());
  expect(draft()[1]).toBe('other 的归纳');
});

it('an entry retired while editing cannot be saved and offers no other entry', async () => {
  const pages = { current: page(1, [entry('old', 'active')]) };
  serve(pages);
  await openOldEntry(pages);

  pages.current = retiredPage;
  await act(async () => document.dispatchEvent(new Event('visibilitychange')));
  expect(host.textContent).toContain('已标为不再适用');
  expect(button('改到当前这条')).toBeUndefined();
  await save();
  expect(posts()).toHaveLength(0);
  expect(summaryBox()?.value).toBe('主人新写的归纳');
});

// 小团团审 #7514 R2：首页只读 5 条，旧条目被挤到下一页时页面看不到它；页面看不到不等于失效，照常交给服务端核对。
const others = ['one', 'two', 'three', 'four'].map((id) =>
  entry(id, 'active', { source: { kind: 'thread', threadId: `thread-${id}`, origin: 'explicit' } }),
);
const firstPage = { ...page(1, [...others, entry('old', 'active')]), totalEntries: 5 };
const pushedAway = { ...page(2, [entry('new', 'active'), ...others]), totalEntries: 6, nextCursor: 'older' };

it('an entry pushed off the loaded page is saved as is; the refusal names the current one and the draft moves on click', async () => {
  const pages = { current: firstPage as MatterPage };
  let refuse = true;
  request.mockImplementation((_path: string, init?: RequestInit) => {
    if (init?.method !== 'POST') return Promise.resolve(Response.json(pages.current));
    if (!refuse)
      return Promise.resolve(
        Response.json({ outcome: 'applied', matter: { matterId: 'page', revision: 3, status: 'active' } }),
      );
    refuse = false;
    return Promise.resolve(Response.json({ error: 'entry_superseded', currentEntryId: 'new' }, { status: 409 }));
  });
  await act(async () => root.render(<MemoryMatterDetail matterId="page" />));
  await act(async () => changeSourceOf('old 的归纳')?.click());
  await typeInto('归纳（非原话）', '主人新写的归纳');
  pages.current = pushedAway as MatterPage;
  await act(async () => document.dispatchEvent(new Event('visibilitychange')));

  await save();
  expect(JSON.parse(posts()[0]?.[1].body as string)).toMatchObject({ entryId: 'old', expectedRevision: 2 });
  expect(host.textContent).toContain('这一条在你编辑时已被更正');
  await act(async () => button('改到当前这条')?.click());
  expect(summaryBox()?.value).toBe('主人新写的归纳');
  await save();
  expect(JSON.parse(posts()[1]?.[1].body as string)).toMatchObject({ entryId: 'new', summary: '主人新写的归纳' });
});

it('a reread that fails once after a refusal keeps the draft', async () => {
  let failRead = false;
  request.mockImplementation((_path: string, init?: RequestInit) => {
    if (init?.method === 'POST')
      return Promise.resolve(Response.json({ error: 'entry_superseded', currentEntryId: 'new' }, { status: 409 }));
    return Promise.resolve(
      failRead ? Response.json({ error: 'unavailable' }, { status: 503 }) : Response.json(firstPage),
    );
  });
  await act(async () => root.render(<MemoryMatterDetail matterId="page" />));
  await act(async () => changeSourceOf('old 的归纳')?.click());
  await typeInto('对话或消息链接', '/thread/thread-owner');
  await typeInto('归纳（非原话）', '主人新写的归纳');
  await save();
  failRead = true;
  await act(async () => button('重新读取')?.click());
  expect(summaryBox()).toBeNull();
  failRead = false;
  await act(async () => button('重新读取')?.click());
  expect(draft().slice(0, 2)).toEqual(['/thread/thread-owner', '主人新写的归纳']);
});

it('a draft carried to another entry says so and can be dropped for that entry’s own values', async () => {
  const pages = { current: firstPage as MatterPage };
  serve(pages);
  await act(async () => root.render(<MemoryMatterDetail matterId="page" />));
  await act(async () => changeSourceOf('old 的归纳')?.click());
  await typeInto('归纳（非原话）', '主人新写的归纳');
  pages.current = pushedAway as MatterPage;
  await act(async () => document.dispatchEvent(new Event('visibilitychange')));

  await act(async () => changeSourceOf('one 的归纳')?.click());
  expect(host.textContent).toContain('表单里是你刚才没保存的内容');
  expect(summaryBox()?.value).toBe('主人新写的归纳');
  await act(async () => button('改用这一条原来的内容')?.click());
  expect(summaryBox()?.value).toBe('one 的归纳');
  expect(posts()).toHaveLength(0);
});

// 守望猫 11-27：主人只改了链接，猫的更正改了归纳；改到当前这条后若把没动过的旧归纳也交上去，会盖掉新归纳、换掉作者（#7188 定的是只改出处时保留当前归纳和作者）。
it('moving the draft carries only the fields the owner changed; the rest come from the current entry', async () => {
  const pages = { current: page(1, [entry('old', 'active')]) };
  serve(pages);
  await act(async () => root.render(<MemoryMatterDetail matterId="page" />));
  await act(async () => button('更换来源')?.click());
  await typeInto('对话或消息链接', '/thread/thread-owner');

  pages.current = page(2, [
    entry('old', 'superseded', { supersededBy: 'new' }),
    entry('new', 'active', { summary: '猫更正后的归纳' }),
  ]);
  await act(async () => document.dispatchEvent(new Event('visibilitychange')));
  await act(async () => button('改到当前这条')?.click());
  expect(draft().slice(0, 2)).toEqual(['/thread/thread-owner', '猫更正后的归纳']);
  await save();
  expect(JSON.parse(posts()[0]?.[1].body as string)).toMatchObject({
    entryId: 'new',
    source: { threadId: 'thread-owner' },
    summary: '猫更正后的归纳',
  });
});

// 小团团审 #7514 R2：B 被更正成和更早的 A 相同的内容，去重并到 A；A 仍有效但在下一页。替代链走不到头不等于已撤下。
it('a replacement the page has not loaded is not called retired; the server names it and the draft moves there', async () => {
  const unloadedLine = {
    ...page(2, [...others, entry('old', 'superseded', { supersededBy: 'earlier' })]),
    totalEntries: 6,
    nextCursor: 'older',
  };
  const pages = { current: firstPage as MatterPage };
  let refuse = true;
  const earlier = entry('earlier', 'active', {
    source: { kind: 'thread', threadId: 'thread-earlier', origin: 'explicit' },
  });
  request.mockImplementation((path: string, init?: RequestInit) => {
    if (init?.method !== 'POST')
      return Promise.resolve(
        Response.json(path.includes('cursor=') ? { ...page(2, [earlier]), totalEntries: 6 } : pages.current),
      );
    if (!refuse)
      return Promise.resolve(
        Response.json({ outcome: 'applied', matter: { matterId: 'page', revision: 3, status: 'active' } }),
      );
    refuse = false;
    return Promise.resolve(Response.json({ error: 'entry_superseded', currentEntryId: 'earlier' }, { status: 409 }));
  });
  await act(async () => root.render(<MemoryMatterDetail matterId="page" />));
  await act(async () => changeSourceOf('old 的归纳')?.click());
  await typeInto('归纳（非原话）', '主人新写的归纳');
  pages.current = unloadedLine as MatterPage;
  await act(async () => document.dispatchEvent(new Event('visibilitychange')));
  expect(host.textContent).not.toContain('已标为不再适用');
  expect(host.textContent).toContain('更正后的那条还没加载出来');

  await save();
  expect(JSON.parse(posts()[0]?.[1].body as string)).toMatchObject({ entryId: 'old' });
  await act(async () => button('改到当前这条')?.click());
  expect(summaryBox()?.value).toBe('主人新写的归纳');
  // the replacement sits on a later page: untouched fields wait for it instead of carrying the old entry's values
  expect(host.textContent).toContain('这一条还没加载出来');
  await act(async () => [...host.querySelectorAll('button')].find((b) => b.textContent?.startsWith('更早的'))?.click());
  expect(draft().slice(0, 2)).toEqual(['/thread/thread-earlier', '主人新写的归纳']);
  await save();
  // the link and quotation are the replacement's own, untouched: only the interpretation goes (#7188 keeps the source)
  const saved = JSON.parse(posts()[1]?.[1].body as string);
  expect(saved).toMatchObject({ entryId: 'earlier', summary: '主人新写的归纳' });
  expect(saved.source).toBeUndefined();
});

// 小团团审 #7514 R9：替代那条还没加载时，表单里没改过的引用是空的，因为还不知道它原来是什么，不是主人清空了它。
// 这时保存会把「只有链接、没有引用」发过去，替代那条原有的逐字引用就没了。先加载它，再按它原来的引用核对新链接。
it('a replacement never seen is not saved until loaded, so its untouched quotation is checked, not dropped', async () => {
  const unloadedLine = {
    ...page(2, [...others, entry('old', 'superseded', { supersededBy: 'earlier' })]),
    totalEntries: 6,
    nextCursor: 'older',
  };
  const earlier = entry('earlier', 'active', {
    quote: '原样保留的这句',
    source: {
      kind: 'thread',
      threadId: 'thread-earlier',
      messageId: 'm-earlier',
      origin: 'explicit',
    } as MatterEntryView['source'],
  });
  const pages = { current: firstPage as MatterPage };
  let refuse = true;
  request.mockImplementation((path: string, init?: RequestInit) => {
    if (init?.method !== 'POST')
      return Promise.resolve(
        Response.json(path.includes('cursor=') ? { ...page(2, [earlier]), totalEntries: 6 } : pages.current),
      );
    if (path === '/api/memory/matters/source')
      return Promise.resolve(Response.json({ source: { threadId: 'thread-owner', messageId: 'm-owner', start: 3 } }));
    if (!refuse)
      return Promise.resolve(
        Response.json({ outcome: 'applied', matter: { matterId: 'page', revision: 3, status: 'active' } }),
      );
    refuse = false;
    return Promise.resolve(Response.json({ error: 'entry_superseded', currentEntryId: 'earlier' }, { status: 409 }));
  });
  await act(async () => root.render(<MemoryMatterDetail matterId="page" />));
  await act(async () => changeSourceOf('old 的归纳')?.click());
  await typeInto('对话或消息链接', '/thread/thread-owner?message=m-owner');
  await typeInto('归纳（非原话）', '主人新写的归纳');
  pages.current = unloadedLine as MatterPage;
  await act(async () => document.dispatchEvent(new Event('visibilitychange')));
  await save();
  await act(async () => button('改到当前这条')?.click());
  expect(draft()).toEqual(['/thread/thread-owner?message=m-owner', '主人新写的归纳', '']);
  expect(host.textContent).toContain('现在还不能保存');
  expect(button('保存来源')?.disabled).toBe(true);
  await save();
  expect(posts()).toHaveLength(1);

  await act(async () => button('加载更早的条目')?.click());
  expect(draft()).toEqual(['/thread/thread-owner?message=m-owner', '主人新写的归纳', '原样保留的这句']);
  expect(button('保存来源')?.disabled).toBe(false);
  await save();
  // the replacement's own quotation is checked against the owner's new link, then goes with it
  expect(JSON.parse(posts()[1]?.[1].body as string)).toEqual({
    threadId: 'thread-owner',
    messageId: 'm-owner',
    quote: '原样保留的这句',
  });
  expect(JSON.parse(posts()[2]?.[1].body as string)).toMatchObject({
    operation: 'correct',
    entryId: 'earlier',
    source: { threadId: 'thread-owner', messageId: 'm-owner', start: 3 },
    summary: '主人新写的归纳',
  });
});

// 小团团审 #7514 R3：服务端的拒绝只回答它那次保存；页面读到更新的版本、确认替代那条已撤下，就不能再按旧拒绝推荐它。
it('a refusal answers only the save it refused; a newer page that shows the line retired wins', async () => {
  let revision = 1;
  request.mockImplementation((path: string, init?: RequestInit) => {
    if (init?.method === 'POST')
      return Promise.resolve(Response.json({ error: 'entry_superseded', currentEntryId: 'new' }, { status: 409 }));
    if (path.includes('cursor='))
      return Promise.resolve(
        Response.json({ ...page(3, [entry('old', 'superseded', { supersededBy: 'new' })]), totalEntries: 6 }),
      );
    if (revision === 1) return Promise.resolve(Response.json(firstPage));
    return Promise.resolve(
      Response.json({
        ...page(revision, [entry('new', revision === 2 ? 'active' : 'retired'), ...others]),
        totalEntries: 6,
        nextCursor: 'older',
      }),
    );
  });
  await act(async () => root.render(<MemoryMatterDetail matterId="page" />));
  await act(async () => changeSourceOf('old 的归纳')?.click());
  await typeInto('归纳（非原话）', '主人新写的归纳');
  revision = 2;
  await act(async () => document.dispatchEvent(new Event('visibilitychange')));
  await save();
  expect(button('改到当前这条')).toBeDefined();

  revision = 3;
  await act(async () => document.dispatchEvent(new Event('visibilitychange')));
  await act(async () => [...host.querySelectorAll('button')].find((b) => b.textContent?.startsWith('更早的'))?.click());
  expect(button('改到当前这条')).toBeUndefined();
  expect(host.textContent).toContain('已标为不再适用');
  // 小团团审 #7514 R4：旧拒绝的那句话和它一起过时，不能和「已标为不再适用」同时给出相反的下一步
  expect(host.querySelector('[role=alert]')).toBeNull();
  expect(summaryBox()?.value).toBe('主人新写的归纳');
});

it('a write whose result is unknown keeps its retry prompt across a newer page', async () => {
  let revision = 1;
  request.mockImplementation((_path: string, init?: RequestInit) => {
    if (init?.method === 'POST') return Promise.resolve(Response.json({ error: 'unavailable' }, { status: 503 }));
    return Promise.resolve(
      Response.json(revision === 1 ? firstPage : { ...firstPage, matter: { ...firstPage.matter, revision } }),
    );
  });
  await act(async () => root.render(<MemoryMatterDetail matterId="page" />));
  await act(async () => changeSourceOf('old 的归纳')?.click());
  await typeInto('归纳（非原话）', '主人新写的归纳');
  await save();
  revision = 2;
  await act(async () => document.dispatchEvent(new Event('visibilitychange')));
  expect(button('重试')).toBeDefined();
});

// 小团团审 #7514 R5：只有说条目或版本状态的拒绝会随新版本过时；输入本身的问题（来源不可用）不因无关的新版本消失。
it('a refusal about the input itself stays when an unrelated change bumps the page revision', async () => {
  let revision = 1;
  request.mockImplementation((_path: string, init?: RequestInit) => {
    if (init?.method === 'POST') return Promise.resolve(Response.json({ error: 'not_available' }, { status: 404 }));
    return Promise.resolve(Response.json({ ...firstPage, matter: { ...firstPage.matter, revision } }));
  });
  await act(async () => root.render(<MemoryMatterDetail matterId="page" />));
  await act(async () => changeSourceOf('old 的归纳')?.click());
  await typeInto('对话或消息链接', '/thread/thread-missing');
  await save();
  expect(host.querySelector('[role=alert]')?.textContent).toContain('来源已不可用');
  revision = 2;
  await act(async () => document.dispatchEvent(new Event('visibilitychange')));
  expect(host.querySelector('[role=alert]')?.textContent).toContain('来源已不可用');
  expect(draft()[0]).toBe('/thread/thread-missing');
});

// 小团团审 #7514 R6：输入型拒绝跟着被拒的那次输入走：换了条目或改了输入就失效；没改就留着（见上一条）。
for (const change of ['switch-entry', 'edit-link'] as const)
  it(`a refusal about the input clears once the owner ${change === 'switch-entry' ? 'opens another entry' : 'changes the link'}`, async () => {
    request.mockImplementation((_path: string, init?: RequestInit) =>
      Promise.resolve(
        init?.method === 'POST' ? Response.json({ error: 'not_available' }, { status: 404 }) : Response.json(firstPage),
      ),
    );
    await act(async () => root.render(<MemoryMatterDetail matterId="page" />));
    await act(async () => changeSourceOf('old 的归纳')?.click());
    await typeInto('对话或消息链接', '/thread/thread-missing');
    await save();
    expect(host.querySelector('[role=alert]')?.textContent).toContain('来源已不可用');
    if (change === 'switch-entry') await act(async () => changeSourceOf('one 的归纳')?.click());
    else await typeInto('对话或消息链接', '/thread/thread-one');
    expect(host.querySelector('[role=alert]')).toBeNull();
    if (change === 'edit-link') {
      await typeInto('对话或消息链接', '/thread/thread-missing');
      expect(host.querySelector('[role=alert]')?.textContent).toContain('来源已不可用');
    }
  });

// 小团团审 #7514 R7：续页上的目标经历一次读失败后，没动过的链接和原文引用照旧，保存时原样带上，不会把引用弄丢。
it('a later-page target keeps its untouched link and quotation through a failed read', async () => {
  const quoted = entry('old', 'active', {
    quote: '原文引用',
    source: {
      threadId: 'thread-old',
      messageId: 'msg-old',
      segment: 'body',
      start: 0,
      end: 4,
      sourceRevision: 'r1',
      author: { kind: 'agent', catId: 'codex61-sol' },
      timestamp: 1,
    },
  } as Partial<MatterEntryView>);
  let revision = 1;
  let fail = false;
  let posts = 0;
  request.mockImplementation((path: string, init?: RequestInit) => {
    if (init?.method === 'POST') {
      posts += 1;
      return Promise.resolve(
        posts === 1
          ? Response.json({ error: 'stale_revision' }, { status: 409 })
          : Response.json({ outcome: 'applied', matter: { matterId: 'page', revision: 3, status: 'active' } }),
      );
    }
    if (fail) return Promise.resolve(Response.json({ error: 'unavailable' }, { status: 503 }));
    const head = { ...page(revision, others), totalEntries: 5, nextCursor: 'older' };
    return Promise.resolve(
      Response.json(path.includes('cursor=') ? { ...page(revision, [quoted]), totalEntries: 5 } : head),
    );
  });
  const loadEarlier = () =>
    act(async () => [...host.querySelectorAll('button')].find((b) => b.textContent?.startsWith('更早的'))?.click());
  await act(async () => root.render(<MemoryMatterDetail matterId="page" />));
  await loadEarlier();
  await act(async () => changeSourceOf('old 的归纳')?.click());
  await typeInto('归纳（非原话）', '主人新写的归纳');
  await save();
  fail = true;
  await act(async () => button('重新读取')?.click());
  fail = false;
  revision = 2;
  await act(async () => button('重新读取')?.click());
  expect(draft()).toEqual(['/thread/thread-old?message=msg-old', '主人新写的归纳', '原文引用']);
  await save();
  // shown as before, and kept as before: an untouched source is not re-sent, so its version stays (#7188, R8)
  const saved = JSON.parse(request.mock.calls.filter(([, init]) => init?.method === 'POST')[1]?.[1].body as string);
  expect(posts).toBe(2);
  expect(saved).toMatchObject({ entryId: 'old', expectedRevision: 2, summary: '主人新写的归纳' });
  expect(saved.source).toBeUndefined();
});

// 小团团审 #7514 R7：结果未知的旧请求只能按原样重试；之后改的内容不跟着发，也不会因为旧请求成功而被关掉。
for (const outcome of ['written', 'refused'] as const)
  it(`a save waiting for its retry keeps a newer draft when the retry is ${outcome}`, async () => {
    let posts = 0;
    request.mockImplementation((_path: string, init?: RequestInit) => {
      if (init?.method !== 'POST') return Promise.resolve(Response.json(firstPage));
      posts += 1;
      if (posts === 1) return Promise.resolve(Response.json({ error: 'unavailable' }, { status: 503 }));
      return Promise.resolve(
        outcome === 'written'
          ? Response.json({
              outcome: 'applied',
              matter: { matterId: 'page', revision: 2, status: 'active' },
              entryIds: ['old-2'],
            })
          : Response.json({ error: 'not_available' }, { status: 404 }),
      );
    });
    await act(async () => root.render(<MemoryMatterDetail matterId="page" />));
    await act(async () => changeSourceOf('old 的归纳')?.click());
    await typeInto('对话或消息链接', '/thread/thread-a');
    await save();
    await typeInto('对话或消息链接', '/thread/thread-b');
    await save();
    expect(posts).toBe(1);
    expect(host.textContent).toContain('上一次保存还没确认结果');
    await act(async () => button('重试')?.click());
    expect(posts).toBe(2);
    expect(
      JSON.parse(
        posts === 2 ? (request.mock.calls.filter(([, init]) => init?.method === 'POST')[1]?.[1].body as string) : '{}',
      ),
    ).toMatchObject({
      source: { threadId: 'thread-a' },
    });
    expect(draft()[0]).toBe('/thread/thread-b');
    if (outcome === 'written') expect(host.textContent).toContain('上一次保存已写入');
    else expect(host.querySelector('[role=alert]')).toBeNull();
  });

// 小团团审 #7514 R8：答复按它所答的那次保存来读。第一次正常保存成功就关表单；请求还在路上时主人又改了，新稿留着并跟到新条目。
for (const typedMeanwhile of [false, true])
  it(`a first save that succeeds ${typedMeanwhile ? 'keeps what was typed meanwhile on the new entry' : 'closes the form'}`, async () => {
    let answer: (response: Response) => void = () => {};
    request.mockImplementation((_path: string, init?: RequestInit) =>
      init?.method === 'POST'
        ? new Promise<Response>((resolve) => {
            answer = resolve;
          })
        : Promise.resolve(Response.json(firstPage)),
    );
    await act(async () => root.render(<MemoryMatterDetail matterId="page" />));
    await act(async () => changeSourceOf('old 的归纳')?.click());
    await typeInto('对话或消息链接', '/thread/thread-a');
    await save();
    if (typedMeanwhile) await typeInto('对话或消息链接', '/thread/thread-b');
    await act(async () =>
      answer(
        Response.json({
          outcome: 'applied',
          matter: { matterId: 'page', revision: 2, status: 'active' },
          entryIds: ['old-2'],
        }),
      ),
    );
    if (!typedMeanwhile) {
      expect(host.querySelector('form [aria-label="对话或消息链接"]')).toBeNull();
      return;
    }
    expect(draft()[0]).toBe('/thread/thread-b');
    expect(host.textContent).toContain('上一次保存已写入');
    expect(host.textContent).not.toContain('已被更正');
  });
