import { readFileSync } from 'node:fs';
import { runInContext } from 'node:vm';
import { expect, it, vi } from 'vitest';
import { createOwnerConsole } from './owner-console';

function inbox() {
  const console = createOwnerConsole();
  const events = new Map<string, (detail?: unknown) => unknown>();
  const heldNeeded = new Set<string>();
  const afterRender: (() => void)[] = [];
  const render = () => afterRender.forEach((fn) => fn());
  const post = vi.fn(async () => ({ undoId: 'undo' }));
  const action = vi.fn(async () => true);
  let revision = 1;
  let pageOwner = 'owner';
  let fail = false;
  let finish: ((value: unknown) => void) | undefined;
  let defer = false;
  const mention = () => ({
    threadId: 'source',
    messageId: 'mention',
    expectedRevision: revision,
    content: 'Retained body',
    catId: 'codex',
    timestamp: 1,
  });
  const page = () => ({
    identity: { ownerUserId: pageOwner },
    status: 'available',
    attentionCount: 2,
    observedAt: 1,
    page: { hasMore: false },
    items: [
      { decisionRef: 'mention', userMention: mention() },
      {
        decisionRef: 'proposal',
        summary: 'Approval',
        approval: {
          proposalId: 'proposal',
          sourceFeatureId: 'F128',
          resolution: 'open',
          inlineApprovable: true,
          navigation: { state: 'anchored', approvalCardRef: { threadId: 'source', messageId: 'proposal-mid' } },
        },
      },
    ],
  });
  const get = vi.fn(async (path: string, params?: Record<string, string>) => {
    if (path.endsWith('/decisions')) {
      if (params?.mentionPeriod === 'handled')
        return {
          ...page(),
          items: [
            { decisionRef: 'history', userMention: { ...mention(), messageId: 'history', handledReason: 'ignored' } },
          ],
        };
      if (fail) throw new Error('read failed');
      if (defer)
        return new Promise((resolve) => {
          finish = resolve;
        });
      return page();
    }
    if (path.endsWith('/last-handling')) return { receipt: { undoId: 'undo', remaining: 1 } };
    if (path.endsWith('/confirmations')) return { confirmations: [] };
    if (path.endsWith('/handling-preview'))
      return { coverage: { state: 'complete' }, consistency: { state: 'verified' }, requests: [] };
    return { threadId: 'concierge' };
  });
  Object.assign(console.context, {
    api: { get, post, on: (name: string, fn: (detail?: unknown) => unknown) => events.set(name, fn), now: () => 1 },
    BADGES: {},
    ENT: {},
    SET_AFTER: {},
    NAV_RESET: [],
    CHANGES: { cafeSel: vi.fn() },
    __heldNeeded: heldNeeded,
    render,
    onRender: (fn: () => void) => afterRender.push(fn),
    popAnchor: () => {},
    chatRead: (name: string) =>
      name === 'memberCatalog' ? [] : name === 'chatStream' ? { items: [] } : { handle: 'owner' },
    chatAction: action,
    chatPort: { action },
    chatDataRender: async () => {},
  });
  console.read('heldNeeded = __heldNeeded');
  runInContext(readFileSync('public/pdl-app/inbox.js', 'utf8'), console.context);
  console.read('A.cardDecide = A.entityResolve = chatAction; bindInbox()');
  return {
    ...console,
    post,
    get,
    action,
    events,
    page,
    demand(...keys: string[]) {
      const added = keys.filter((key) => !heldNeeded.has(key));
      const removed = [...heldNeeded].filter((key) => !keys.includes(key));
      heldNeeded.clear();
      keys.forEach((key) => heldNeeded.add(key));
      render();
      if (added.length || removed.length) return events.get('sources:needed')!({ added, removed });
    },
    sidebar(load: 'loading' | 'error' | '', threads: { id: string }[] = []) {
      console.context.sidebarSnapshot = { load, threads };
      render();
    },
    load: () => console.read("A.refresh({k:'ib-approvals'})") as Promise<unknown>,
    vm: () => console.read('VM.cafeInbox()'),
    set: (options: { revision?: number; defer?: boolean; fail?: boolean; owner?: string }) => {
      revision = options.revision ?? revision;
      pageOwner = options.owner ?? pageOwner;
      defer = options.defer ?? defer;
      fail = options.fail ?? fail;
    },
    finish: (value = page()) => finish!(value),
  };
}

it.each([
  { outcome: 'directory rows', load: '', threads: [{ id: 'source' }] },
  { outcome: 'empty directory', load: '', threads: [] },
  { outcome: 'directory failure', load: 'error', threads: [] },
] as const)('holds automatic inbox reads until $outcome and then restores badge refresh', async ({ load, threads }) => {
  const app = inbox();
  app.sidebar('loading');
  await app.demand('sidebar', 'inbox');
  await app.events.get('session:changed')!({ ownerUserId: 'owner' });
  await app.events.get('cat-cafe:user-mention-updated')!();
  expect(app.get).not.toHaveBeenCalled();

  app.sidebar(load, [...threads]);
  expect(app.get).toHaveBeenCalledTimes(5);
  await vi.waitFor(() => expect(app.read('BADGES.inbox()')).toBe(2));
  expect(app.read("inboxPendingCount('source')")).toBe(1);
  app.sidebar('loading');
  await app.events.get('cat-cafe:user-mention-updated')!();
  expect(app.get).toHaveBeenCalledTimes(10);
});

it('loads the inbox when manually opened while the first directory is still pending', async () => {
  const app = inbox();
  app.sidebar('loading');
  await app.demand('sidebar', 'inbox');
  expect(app.get).not.toHaveBeenCalled();
  app.read('A.inboxToggle({}, null)');
  expect(app.get).toHaveBeenCalledTimes(5);
  app.sidebar('');
  await vi.waitFor(() => expect(app.read('BADGES.inbox()')).toBe(2));
  expect(app.get).toHaveBeenCalledTimes(5);
});

it('does not hold a badge-only inbox demand when the sidebar is not needed', async () => {
  const app = inbox();
  app.sidebar('loading');
  await app.demand('inbox');
  expect(app.get).toHaveBeenCalledTimes(5);
  await vi.waitFor(() => expect(app.read('BADGES.inbox()')).toBe(2));
});

it('does not start a deferred read after the inbox is no longer needed', async () => {
  const app = inbox();
  app.sidebar('loading');
  await app.demand('sidebar', 'inbox');
  await app.demand('sidebar');
  app.sidebar('');
  expect(app.get).not.toHaveBeenCalled();
});

it.each([
  "A.cardDecide({mid:'proposal-mid',v:'ok'})",
  "A.cardDecide({mid:'proposal-mid',v:'no'})",
  "A.entityResolve({mid:'proposal-mid',action:'rename'})",
])('rereads pending cards and the badge without waiting for a socket update after %s', async (decision) => {
  const app = inbox();
  app.read("S.thread = 'source'");
  await app.demand('inbox');
  await vi.waitFor(() => expect(app.read("inboxPendingCount('source')")).toBe(1));
  const original = app.get.getMockImplementation()!;
  const page = app.page();
  app.get.mockImplementation(async (path, params) =>
    path.endsWith('/decisions') && params?.mentionPeriod !== 'handled'
      ? { ...page, items: [page.items[0]], attentionCount: 1 }
      : original(path, params),
  );

  await app.read(decision);
  expect(app.read("inboxPendingCount('source')")).toBe(0);
  expect(app.read('BADGES.inbox()')).toBe(1);
  expect(app.vm().main.decide).toHaveLength(0);
});

it('keeps pending decisions until a successful write and an authoritative read', async () => {
  const app = inbox();
  app.read("S.thread = 'source'");
  await app.demand('inbox');
  await vi.waitFor(() => expect(app.read("inboxPendingCount('source')")).toBe(1));
  app.get.mockClear();
  await app.read("A.cardDecide({mid:'proposal-mid',v:'edit'})");
  await app.read("A.cardDecide({mid:'proposal-mid',v:'editCancel'})");
  await app.read("A.cardDecide({mid:'other-mid',v:'ok'})");
  app.action.mockResolvedValueOnce(false);
  expect(await app.read("A.cardDecide({mid:'proposal-mid',v:'ok'})")).toBe(false);
  expect(app.get).not.toHaveBeenCalled();
  app.set({ fail: true });
  await app.read("A.cardDecide({mid:'proposal-mid',v:'no'})");
  expect(app.vm()).toMatchObject({ displayOnly: true });
  expect(app.read("inboxPendingCount('source')")).toBe(1);
  expect(app.read('BADGES.inbox()')).toBe(2);
});

it('targets only the chosen proposal when two decisions point to one message', async () => {
  const app = inbox();
  const original = app.get.getMockImplementation()!;
  const page = app.page();
  const items = ['one', 'two'].map((id) => ({
    decisionRef: 'approval:F260:' + id,
    summary: 'Entity ' + id,
    approval: {
      ...page.items[1].approval,
      proposalId: id,
      sourceFeatureId: 'F260',
      detail: { conflict: false },
      navigation: { state: 'anchored', approvalCardRef: { threadId: 'source', messageId: 'shared', blockId: id } },
    },
  }));
  app.get.mockImplementation(async (path, params) =>
    path.endsWith('/decisions') && params?.mentionPeriod !== 'handled' ? { ...page, items } : original(path, params),
  );
  await app.load();
  await app.read("A.cafeIbDone({id:VM.cafeInbox().main.decide[1].id,res:'accept'})");
  expect(app.action).toHaveBeenCalledExactlyOnceWith('inboxDecide', { id: 'two', owner: 'owner', res: 'accept' });
  expect(app.vm().main.decide.map((row: { id: string }) => row.id)).toEqual(items.map((row) => row.decisionRef));
  expect(app.vm().main.decide[1].args).toEqual({ t: 'source', mid: 'shared' });
  app.action.mockClear();
  items.pop();
  await app.load();
  expect(await app.read("A.cafeIbDone({id:'approval:F260:two',res:'reject'})")).toBe(false);
  expect(app.action).not.toHaveBeenCalled();
});

it('projects and handles unified decisions beyond the mentions page without duplicates or mixed owners', async () => {
  const app = inbox();
  const original = app.get.getMockImplementation()!;
  const page = app.page();
  const [mention, proposal] = page.items;
  const memory = {
    decisionRef: 'corpus',
    summary: 'Review profile update',
    approval: {
      ...proposal.approval,
      proposalId: 'corpus',
      sourceFeatureId: 'F231',
      inlineApprovable: false,
      navigation: { state: 'anchored', approvalCardRef: { threadId: 'memory-source', messageId: 'memory-mid' } },
    },
  };
  let secondOwner = page.identity.ownerUserId;
  app.get.mockImplementation(async (path, params) => {
    if (!path.endsWith('/decisions') || params?.mentionPeriod === 'handled') return original(path, params);
    return Number(params?.offset) === 20
      ? { ...page, identity: { ownerUserId: secondOwner }, items: [memory, proposal, memory] }
      : { ...page, items: [mention], page: { hasMore: true } };
  });
  await app.load();
  expect(app.read("inboxPendingCount('memory-source')")).toBe(1);
  expect(app.vm().main.decide).toMatchObject([
    { id: 'corpus', ctx: { id: 'memory-mid', canDecide: false, canReview: true } },
    { id: 'proposal', ctx: { id: 'proposal-mid', canDecide: true } },
  ]);
  await app.read("A.cafeIbDone({id:'proposal',res:'accept'})");
  expect(app.action).toHaveBeenCalledExactlyOnceWith('inboxDecide', { id: 'proposal', owner: 'owner', res: 'accept' });
  app.read("CS.ib.view='approvals'");
  expect(app.vm().ap.pendingItems).toHaveLength(2);
  secondOwner = 'another-owner';
  await app.load();
  expect(app.vm().displayOnly).toBe(true);
  await expect(app.read("A.cafeIbDone({id:'proposal',res:'accept'})")).rejects.toThrow('inboxRefresh.retained');
});

it('retains rows, badges, expansion and choices through refresh/failure but withdraws every write authority', async () => {
  const app = inbox();
  await app.load();
  app.read("CS.ib.open='mention';CS.ib.apPick={'proposal':true}");
  const before = app.vm();
  expect(before.main.at[0]).toMatchObject({ open: true, full: 'Retained body', ctx: { canWrite: true } });
  app.set({ defer: true });
  const refreshing = app.load();
  expect(app.vm()).toMatchObject({
    displayOnly: true,
    main: { at: [{ open: true, full: 'Retained body', ctx: { canWrite: false } }] },
  });
  expect(app.vm().main.decide[0].ctx.canDecide).toBe(false);
  expect(app.read('BADGES.inbox()')).toBe(2);
  for (const expression of [
    "A.cafeIbDone({kind:'mention',t:'source',mid:'mention',revision:1})",
    "A.cafeIbDone({id:'proposal',res:'accept'})",
    "A.cafeIbBatch({res:'accept'})",
    "A.cafeIbUndo({undoId:'undo'})",
    "ENT.ibAt.remove(ENT.ibAt.get('mention'))",
    "ENT.ibIgnored.remove(ENT.ibIgnored.get('history'))",
  ])
    await expect(app.read(expression)).rejects.toThrow('inboxRefresh.retained');
  expect(app.post).not.toHaveBeenCalled();
  expect(app.action).not.toHaveBeenCalled();
  app.set({ revision: 2 });
  app.finish();
  await refreshing;
  expect(app.vm().main.at[0].ctx).toMatchObject({ canWrite: true, expectedRevision: 2 });
  await expect(app.read("A.cafeIbDone({kind:'mention',t:'source',mid:'mention',revision:1})")).rejects.toThrow(
    'inboxRefresh.retained',
  );
  app.set({ defer: false });
  await app.read("A.cafeIbDone({kind:'mention',t:'source',mid:'mention',revision:2})");
  expect(app.post).toHaveBeenCalledWith(
    '/api/concierge/work/mentions/source/resolve',
    {},
    { expectedMessageId: 'mention', expectedRevision: 2 },
  );
});
it('keeps failed reads display-only until a new read confirms retained rows', async () => {
  const app = inbox();
  await app.load();
  app.set({ fail: true });
  await app.load();
  expect(app.vm()).toMatchObject({
    displayOnly: true,
    main: { at: [{ text: 'Retained body', ctx: { canWrite: false } }] },
  });
  await expect(app.read("A.cafeIbDone({id:'proposal',res:'accept'})")).rejects.toThrow('inboxRefresh.retained');
  app.set({ fail: false, revision: 3 });
  await app.load();
  expect(app.vm().main.at[0].ctx).toMatchObject({ canWrite: true, expectedRevision: 3 });
  expect(app.post).not.toHaveBeenCalled();
});
it('withdraws identity authority immediately and rejects an older in-flight read even when it resolves last', async () => {
  const app = inbox();
  await app.load();
  app.set({ defer: true });
  const old = app.load();
  const stale = app.page();
  app.events.get('session:changed')!();
  expect(app.vm().main.at[0].ctx.canWrite).toBe(false);
  app.set({ defer: false, revision: 4 });
  await app.load();
  app.finish(stale);
  await old;
  expect(app.vm().main.at[0].ctx).toMatchObject({ canWrite: true, expectedRevision: 4 });
});

it('does not grant write authority to a read from the previous session owner', async () => {
  const app = inbox();
  await app.load();
  app.events.get('session:changed')!({ ownerUserId: 'next-owner' });
  await app.load();
  expect(app.vm().displayOnly).toBe(true);
  await expect(app.read("A.cafeIbDone({kind:'mention',t:'source',mid:'mention',revision:1})")).rejects.toThrow(
    'inboxRefresh.retained',
  );
  app.set({ owner: 'next-owner', revision: 8 });
  await app.load();
  expect(app.vm()).toMatchObject({
    displayOnly: false,
    main: { at: [{ ctx: { canWrite: true, expectedRevision: 8 } }] },
  });
  expect(app.get).toHaveBeenCalledWith('/api/concierge/confirmations', undefined, { afterCurrentGet: true });
});
