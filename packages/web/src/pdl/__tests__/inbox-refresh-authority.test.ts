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
  app.read("CS.ib.apPick={'memory-mid':true,'gone':true}");
  expect(app.vm().ap).toMatchObject({ pickedCount: 0, nonePicked: true });
  await app.read("A.cafeIbBatch({res:'reject'})");
  expect(app.action).toHaveBeenCalledTimes(1);
  secondOwner = 'another-owner';
  await app.load();
  expect(app.vm().displayOnly).toBe(true);
  await expect(app.read("A.cafeIbDone({id:'proposal',res:'accept'})")).rejects.toThrow('inboxRefresh.retained');
});
it('reads the owner history only on demand, pages canonical approvals and filters both sources by outcome', async () => {
  const app = inbox();
  const original = app.get.getMockImplementation()!;
  const read = vi.fn((cursor?: string) => ({
    identity: { ownerUserId: 'owner' },
    coverage: { state: 'complete' },
    page: { nextCursor: cursor ? null : 'older' },
    items: [
      {
        ownerUserId: 'owner',
        proposalId: 'same-id',
        sourceFeatureId: cursor ? 'F128' : 'F231',
        resolution: cursor ? 'accepted' : 'rejected',
        materialization: { state: cursor ? 'in_progress' : 'not_started' },
        requesterCatId: 'whale',
        summary: cursor ? 'New thread' : 'Profile update',
        decidedAt: cursor ? 1 : 3,
        navigation: { state: 'anchored', approvalCardRef: { threadId: 'thread', messageId: 'card' } },
      },
    ],
  }));
  const confirmation = {
    id: 'confirmation',
    messageId: 'confirm-card',
    status: 'cancelled',
    createdAt: 1,
    updatedAt: 2,
    action: { kind: 'concierge_propose_thread', title: 'Investigation' },
  };
  app.get.mockImplementation(async (path, params) => {
    if (path === '/api/approval-hub/settled/page') return read(params?.cursor);
    if (path.endsWith('/confirmations')) return { confirmations: [confirmation] };
    return original(path, params);
  });
  await app.load();
  expect(read).not.toHaveBeenCalled();
  await app.read("CS.ib.view='approvals'; CS.ib.apTab='history'; SET_AFTER['cs.ib.apTab']('history')");
  expect(app.vm().ap).toMatchObject({
    moreHistory: true,
    histItems: [
      { title: 'Profile update', result: 'reject', act: 'msgJump', args: { t: 'thread', mid: 'card' } },
      { title: 'Investigation', result: 'reject' },
    ],
  });
  await app.read('A.cafeIbMoreHistory()');
  expect(read).toHaveBeenLastCalledWith('older');
  expect(app.vm().ap.moreHistory).toBe(false);
  app.read("CS.ib.apRes='accept'");
  expect(app.vm().ap.histItems).toMatchObject([{ title: 'New thread', result: 'accept' }]);
  app.read("CS.ib.apRes='reject'");
  expect(app.vm().ap.histItems).toMatchObject([{ title: 'Profile update' }, { title: 'Investigation' }]);
  app.read("CS.ib.apType='thread'");
  expect(app.vm().ap.histItems).toMatchObject([{ title: 'Investigation' }]);
  app.read("CS.ib.apType='memory'");
  expect(app.vm().ap.histItems).toMatchObject([{ title: 'Profile update' }]);
  app.read("CS.ib.view='main'");
  await app.read("CS.ib.view='approvals'; SET_AFTER['cs.ib.view']('approvals')");
  expect(read).toHaveBeenCalledTimes(3);
  expect(app.vm().ap.histItems).toMatchObject([{ title: 'Profile update' }]);
  expect(app.action).not.toHaveBeenCalled();
  expect(app.post).not.toHaveBeenCalled();
});

it('keeps the decision key separate from the native card and stops a rejected batch', async () => {
  const app = inbox();
  const original = app.get.getMockImplementation()!;
  const items = ['one', 'two'].map((id) => ({
    decisionRef: 'card-' + id,
    summary: id,
    originalApprovalCard: { cardRef: { threadId: 'source', messageId: id } },
  }));
  app.get.mockImplementation(async (path, params) =>
    path.endsWith('/decisions') ? { ...app.page(), items } : original(path, params),
  );
  app.context.chatRead = () => ({ items: ['one', 'two'].map((mid) => ({ mid, card: { canApprove: true } })) });
  await app.load();
  app.read("CS.ib.view='approvals'; CS.ib.apPick={'card-one':true,'card-two':true}");
  expect(app.vm().ap.pickedCount).toBe(2);
  app.action.mockResolvedValueOnce(false);
  expect(await app.read("A.cafeIbBatch({res:'reject'})")).toBe(false);
  expect(app.action).toHaveBeenCalledExactlyOnceWith('cardDecide', { mid: 'one', v: 'no' });
  expect(app.vm().ap.pickedCount).toBe(2);
});

it('does not turn a missing or unknown decision into a rejection', async () => {
  const app = inbox();
  await app.load();
  await app.read("A.cafeIbDone({id:'proposal'})");
  await app.read("A.cafeIbDone({id:'proposal',res:'unrecognized'})");
  expect(app.action).not.toHaveBeenCalled();
});

it('rechecks native permissions between selected cards even when both have verified anchors', async () => {
  const app = inbox();
  const original = app.get.getMockImplementation()!;
  const items = ['one', 'two'].map((id) => ({
    decisionRef: id,
    summary: id,
    originalApprovalCard: { cardRef: { threadId: 'source', messageId: id } },
  }));
  app.get.mockImplementation(async (path, params) =>
    path.endsWith('/decisions') ? { ...app.page(), items } : original(path, params),
  );
  const cards = [
    { mid: 'one', card: { canApprove: true } },
    { mid: 'two', card: { canApprove: true } },
  ];
  app.context.chatRead = () => ({ items: cards });
  app.action.mockImplementation(async () => {
    cards[1].card.canApprove = false;
    return true;
  });
  await app.load();
  app.read("CS.ib.view='approvals'; CS.ib.apPick={one:true,two:true}");
  expect(app.vm().ap.pickedCount).toBe(2);
  await app.read("A.cafeIbBatch({res:'reject'})");
  expect(app.action).toHaveBeenCalledExactlyOnceWith('cardDecide', { mid: 'one', v: 'no' });
  expect(app.vm().ap.pickedCount).toBe(0);
  expect(app.vm().ap.pendingItems[1].ctx).toMatchObject({ canDecide: false, canBatch: false });
  await app.read("A.cafeIbDone({id:'two',res:'accept'})");
  expect(app.action).toHaveBeenCalledTimes(1);
});

function inboxPlan(intent: string, target: Record<string, unknown>) {
  const app = inbox();
  const original = app.get.getMockImplementation()!;
  const plan = {
    id: 'triage:proposal:confirm',
    userId: 'owner',
    messageId: 'source-card',
    status: 'rendered',
    triageTarget: target,
    action: { kind: 'concierge_triage_confirm', planId: 'proposal', summary: 'Original request', intent },
  };
  app.get.mockImplementation(async (path, params) => {
    if (path.endsWith('/confirmations')) return { confirmations: [structuredClone(plan)] };
    return original(path, params);
  });
  app.read('function dialog(value) { S.dialog = value; } function dialogSubmit() { return S.dialog.on(); }');
  const open = () => app.read("A.cafeIbTriage({id:'triage:proposal:confirm'})");
  const decide = (res: 'accept' | 'reject') => app.read(`A.cafeIbVerdict({res:'${res}'})`);
  const thread = vi.fn();
  app.context.A.thread = thread;
  return { ...app, plan, open, decide, thread };
}

it('opens the duty conversation only on explicit request and verifies its owner thread before navigation', async () => {
  const app = inbox();
  const thread = vi.fn();
  app.context.A.thread = thread;
  app.read("chatRead = () => [{ id: 'duty' }]");
  await app.load();
  expect(app.post).not.toHaveBeenCalled();
  app.post.mockImplementationOnce(async () => ({ undoId: '', threadId: 'another' }));
  await expect(app.read('A.cafeIbDuty()')).rejects.toThrow('inboxRefresh.unconfirmed');
  expect(thread).not.toHaveBeenCalled();
  app.post.mockImplementation(async () => ({ undoId: '', threadId: 'concierge' }));
  await app.read('A.cafeIbDuty()');
  expect(app.post).toHaveBeenLastCalledWith('/api/concierge/thread', {}, {});
  expect(thread).toHaveBeenCalledExactlyOnceWith({ id: 'concierge' });
});

it('offers member setup without creating a duty thread when the team is empty', async () => {
  const app = inbox();
  app.read('function dialog(value) { S.dialog = value; } function go(page) { S.page = page; }');
  await app.load();
  await app.read('A.cafeIbDuty()');
  expect(app.read('S.dialog.ok')).toBe('inboxRefresh.manageMembers');
  app.read('S.dialog.on()');
  expect(app.read('S.page')).toBe('members');
  expect(app.post).not.toHaveBeenCalled();
});

it('does not accept a recorded confirmation as evidence of a dispatched investigation', async () => {
  const app = inboxPlan('investigate', { query: 'Check the last event' });
  await app.open();
  app.post.mockImplementation(async () => {
    app.plan.status = 'confirmed';
    return { undoId: '', planId: 'proposal', status: 'confirmed' };
  });
  await expect(app.decide('accept')).rejects.toThrow('inboxRefresh.unconfirmed');
  expect(app.post).toHaveBeenCalledExactlyOnceWith('/api/concierge/triage/proposal/confirm', {}, {});
  expect(app.thread).not.toHaveBeenCalled();
});

it('presents the exact concierge request, requires an explicit relay recipient and never batch-confirms', async () => {
  const app = inboxPlan('relay', { threadId: 'other', candidateCats: ['one', 'two'] });
  await app.load();
  const row = app.vm().main.decide.at(-1);
  expect(row).toMatchObject({ act: 'cafeIbTriage', ctx: { triage: true, id: 'source-card' } });
  expect(app.read('BADGES.inbox()')).toBe(3);
  expect(app.read("inboxPendingCount('concierge')")).toBe(1);
  app.read("CS.ib.view='approvals'; CS.ib.apPick={'triage:proposal:confirm':true}");
  expect(app.vm().ap.pendingItems.at(-1)).toMatchObject({ act: 'cafeIbTriage' });
  await app.read("A.cafeIbBatch({res:'accept'})");
  await app.open();
  expect(app.read('S.dialog.fields[0].pre')).toBe('Original request');
  expect(app.read('S.dialog.fields.at(-1).value')).toBe('');
  await expect(app.decide('accept')).resolves.toMatchObject({ error: 'inboxRefresh.chooseRecipient' });
  app.read("S.dialog.fields.at(-1).value='unknown'");
  await expect(app.decide('accept')).resolves.toMatchObject({ error: 'inboxRefresh.chooseRecipient' });
  expect(app.post).not.toHaveBeenCalled();
  app.read("S.dialog.fields.at(-1).value='two'");
  app.post.mockImplementation(async () => {
    app.plan.status = 'confirmed';
    return { undoId: '', planId: 'proposal', status: 'completed', relayReceiptId: 'receipt' };
  });
  await app.decide('accept');
  expect(app.post).toHaveBeenCalledExactlyOnceWith(
    '/api/concierge/triage/proposal/confirm',
    {},
    { targetCats: ['two'] },
  );
  expect(app.read("inboxPendingCount('concierge')")).toBe(0);
  expect(app.thread).not.toHaveBeenCalled();
});

it('will not send a concierge decision after a destination changed or for a different owner', async () => {
  const app = inboxPlan('go', { threadId: 'shown' });
  await app.open();
  app.plan.triageTarget.threadId = 'changed';
  await expect(app.decide('accept')).rejects.toThrow('inboxRefresh.retained');
  app.plan.userId = 'other';
  await expect(app.open()).rejects.toThrow('inboxRefresh.retained');
  expect(app.post).not.toHaveBeenCalled();
  expect(app.thread).not.toHaveBeenCalled();
});

it.each([
  'accept',
  'reject',
] as const)('uses a real concierge %s receipt and only follows confirmed destinations', async (res) => {
  const app = inboxPlan('go', { threadId: 'destination' });
  await app.open();
  app.post.mockImplementation(async () => {
    app.plan.status = res === 'accept' ? 'confirmed' : 'cancelled';
    return {
      undoId: '',
      planId: 'proposal',
      status: res === 'accept' ? 'completed' : 'cancelled',
      threadId: 'destination',
    };
  });
  await app.decide(res);
  const op = res === 'accept' ? 'confirm' : 'cancel';
  expect(app.post).toHaveBeenCalledExactlyOnceWith(`/api/concierge/triage/proposal/${op}`, {}, {});
  if (res === 'accept') expect(app.thread).toHaveBeenCalledExactlyOnceWith({ id: 'destination' });
  else expect(app.thread).not.toHaveBeenCalled();
  expect(app.vm().main.decide).toHaveLength(1);
});

it('does not expose settled history from a different owner or treat it as an empty success', async () => {
  const app = inbox();
  const original = app.get.getMockImplementation()!;
  app.get.mockImplementation(async (path, params) => {
    if (path === '/api/approval-hub/settled/page')
      return {
        identity: { ownerUserId: 'other' },
        coverage: { state: 'complete' },
        page: { nextCursor: null },
        items: [{ ownerUserId: 'other', summary: 'Another owner' }],
      };
    return original(path, params);
  });
  app.read("CS.ib.view='approvals'; CS.ib.apTab='history'");
  await app.load();
  expect(app.vm()).toMatchObject({ displayOnly: true, ap: { histItems: [], moreHistory: false } });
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

it('does not confirm a memory review whose port refused or whose canonical reread keeps the item open', async () => {
  const app = inbox();
  let open = true;
  const block = { id: 'corpus-card', kind: 'card', title: 'Corpus update', bodyMarkdown: 'After: tea', fields: [] };
  const original = app.get.getMockImplementation()!;
  app.get.mockImplementation(async (path, params) => {
    if (path.endsWith('/decisions') && params?.mentionPeriod !== 'handled')
      return {
        ...app.page(),
        items: open
          ? [
              {
                decisionRef: 'approval:corpus',
                summary: 'Corpus update',
                approval: {
                  proposalId: 'corpus',
                  sourceFeatureId: 'F231',
                  resolution: 'open',
                  inlineApprovable: false,
                  navigation: { state: 'anchored', approvalCardRef: { threadId: 'memory', messageId: 'memory-mid' } },
                },
                originalApprovalCard: { cardRef: { threadId: 'memory', messageId: 'memory-mid' }, block },
              },
            ]
          : [],
      };
    return original(path, params);
  });
  Object.assign(app.context, {
    dialog: (options: object) => {
      app.context.S.dialog = options;
    },
    dialogSubmit: () => (app.context.S.dialog as { on: () => unknown }).on(),
  });
  app.action.mockResolvedValueOnce(false);
  await app.read("A.cafeIbReview({id:'approval:corpus'})");
  await expect(app.read("S.dialog.reviewDecision('accept')")).rejects.toThrow('inboxRefresh.unconfirmed');

  app.action.mockResolvedValueOnce(true);
  await app.read("A.cafeIbReview({id:'approval:corpus'})");
  await expect(app.read("S.dialog.reviewDecision('accept')")).rejects.toThrow('inboxRefresh.unconfirmed');

  app.action.mockResolvedValueOnce(true);
  await app.read("A.cafeIbReview({id:'approval:corpus'})");
  open = false;
  await expect(app.read("S.dialog.reviewDecision('accept')")).resolves.toBe(true);
});

function memoryReview() {
  const app = inbox();
  const block = { id: 'corpus-card', kind: 'card', title: 'Corpus update', bodyMarkdown: 'After: tea', fields: [] };
  let open = true;
  let mode: 'canonical' | 'failed' | 'missing-identity' | 'other-owner' = 'canonical';
  const original = app.get.getMockImplementation()!;
  const row = () => ({
    decisionRef: 'approval:corpus',
    summary: 'Corpus update',
    approval: {
      proposalId: 'corpus',
      sourceFeatureId: 'F231',
      resolution: 'open',
      inlineApprovable: false,
      navigation: { state: 'anchored', approvalCardRef: { threadId: 'memory', messageId: 'memory-mid' } },
    },
    originalApprovalCard: { cardRef: { threadId: 'memory', messageId: 'memory-mid' }, block },
  });
  app.get.mockImplementation(async (path, params) => {
    if (path.endsWith('/decisions') && params?.mentionPeriod !== 'handled') {
      if (mode === 'failed') throw new Error('read failed');
      if (mode === 'missing-identity') return { ...app.page(), identity: undefined, items: [] };
      if (mode === 'other-owner') return { ...app.page(), identity: { ownerUserId: 'another' }, items: [] };
      return { ...app.page(), items: open ? [row()] : [] };
    }
    return original(path, params);
  });
  Object.assign(app.context, {
    dialog: (options: object) => {
      app.context.S.dialog = options;
    },
    dialogSubmit: () => (app.context.S.dialog as { on: () => unknown }).on(),
  });
  return {
    app,
    row,
    review: () => app.read("A.cafeIbReview({id:'approval:corpus'})"),
    decide: (res: 'accept' | 'reject') => app.read(`S.dialog.reviewDecision('${res}')`),
    setMode: (next: typeof mode) => {
      mode = next;
    },
    retire: () => {
      open = false;
    },
  };
}

it.each([
  { outcome: 'failed owner reread', mode: 'failed' },
  { outcome: 'missing owner identity', mode: 'missing-identity' },
  { outcome: 'different owner', mode: 'other-owner' },
] as const)('does not confirm a memory review across $outcome', async ({ mode }) => {
  const review = memoryReview();
  await review.review();
  review.setMode(mode);
  await expect(review.decide('accept')).rejects.toThrow('inboxRefresh.unconfirmed');
});

it('does not confirm either memory review verdict while the decision stays pending', async () => {
  for (const res of ['accept', 'reject'] as const) {
    const review = memoryReview();
    await review.review();
    await expect(review.decide(res)).rejects.toThrow('inboxRefresh.unconfirmed');
  }
});

it('confirms both memory review verdicts only after the same owner reread retires the decision', async () => {
  for (const res of ['accept', 'reject'] as const) {
    const review = memoryReview();
    await review.review();
    review.retire();
    await expect(review.decide(res)).resolves.toBe(true);
  }
});

it('does not treat a false or missing port result as a confirmed memory review write', async () => {
  for (const result of [false, undefined] as unknown[]) {
    const review = memoryReview();
    await review.review();
    review.retire();
    review.app.action.mockImplementationOnce(async () => result as boolean);
    await expect(review.decide('accept')).rejects.toThrow('inboxRefresh.unconfirmed');
  }
});

it('does not confirm a memory review whose owner reread is superseded in flight', async () => {
  const review = memoryReview();
  await review.review();
  const canonical = review.app.get.getMockImplementation()!;
  let release: ((value: unknown) => void) | undefined;
  review.app.get.mockImplementation(async (path, params) => {
    if (path.endsWith('/decisions') && params?.mentionPeriod !== 'handled')
      return new Promise((resolve) => {
        release = resolve;
      });
    return canonical(path, params);
  });
  const decision = review.decide('accept');
  const outcome = expect(decision).rejects.toThrow('inboxRefresh.unconfirmed');
  await vi.waitFor(() => expect(release).toBeTypeOf('function'));
  review.app.events.get('session:changed')!({ ownerUserId: 'owner' });
  release!(review.app.page());
  await outcome;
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
