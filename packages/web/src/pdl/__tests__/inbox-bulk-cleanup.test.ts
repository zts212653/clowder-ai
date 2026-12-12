import { readFileSync } from 'node:fs';
import { runInContext } from 'node:vm';
import { expect, it, vi } from 'vitest';
import { createOwnerConsole } from './owner-console';

function inbox() {
  const app = createOwnerConsole();
  const events = new Map<string, (detail?: unknown) => unknown>();
  const now = 10 * 86400000;
  let owner = 'owner';
  const approval = (id: string, feature: string, inline: boolean) => ({
    decisionRef: `approval:${id}`,
    summary: `${feature} proposal`,
    approval: {
      proposalId: id,
      sourceFeatureId: feature,
      resolution: 'open',
      materialization: { state: 'not_started' },
      inlineApprovable: inline,
      createdAt: now - 8 * 86400000,
      detail: { decisionDigest: 'displayed-digest' },
      navigation: { state: 'anchored', approvalCardRef: { threadId: 'source', messageId: `${id}-mid` } },
    },
  });
  const taste = approval('taste', 'F221', true);
  const profile = approval('profile', 'F231', false);
  const firstMention = {
    decisionRef: 'mention:one',
    summary: 'Mention',
    userMention: {
      threadId: 'source',
      messageId: 'mention',
      expectedRevision: 7,
      content: 'Please read',
      timestamp: now,
    },
  };
  let rows = [taste, profile, firstMention];
  const remove = (key: string) => {
    rows = rows.filter((r) => r.decisionRef !== key);
  };
  const action = vi.fn(async (_name: string, args: { id: string }) => {
    remove(`approval:${args.id}`);
    return true;
  });
  const post = vi.fn(async (_path: string, _params: unknown, body: { requests?: { messageId: string }[] }) => {
    for (const ref of body.requests ?? [])
      remove(ref.messageId === 'mention' ? 'mention:one' : `mention:${ref.messageId}`);
    return { undoId: 'undo', handled: body.requests?.length ?? 0 };
  });
  const modal = vi.fn((data: unknown) => {
    app.context.__modal = data;
    app.read('MODAL_INIT.ibBulk(__modal)');
  });
  const get = vi.fn(async (path: string, params?: { mentionPeriod?: string }) => {
    if (path.endsWith('/decisions'))
      return {
        identity: { ownerUserId: owner },
        status: 'available',
        attentionCount: rows.length,
        observedAt: now,
        page: { hasMore: false },
        items: params?.mentionPeriod === 'handled' ? [] : rows,
      };
    if (path.endsWith('/confirmations')) return { confirmations: [] };
    if (path.endsWith('/last-handling')) return { receipt: null };
    return { threadId: 'concierge' };
  });
  Object.assign(app.context, {
    api: { get, post, now: () => now, on: (name: string, fn: (detail?: unknown) => unknown) => events.set(name, fn) },
    BADGES: {},
    ENT: {},
    SET_AFTER: {},
    NAV_RESET: [],
    CHANGES: { cafeSel: vi.fn() },
    heldNeeded: new Set(),
    onRender: () => {},
    render: () => {},
    popAnchor: () => {},
    chatDataRender: async () => {},
    chatRead: (name: string) =>
      name === 'chatStream' ? { items: [] } : name === 'memberCatalog' ? [] : { handle: 'owner' },
    chatAction: action,
    chatPort: { action },
  });
  runInContext(readFileSync('public/pdl-app/inbox-bulk.js', 'utf8'), app.context);
  runInContext(readFileSync('public/pdl-app/inbox.js', 'utf8'), app.context);
  app.read('bindInbox()');
  app.context.__openModal = modal;
  app.read('A.modal=__openModal');
  return {
    ...app,
    action,
    post,
    get,
    events,
    modal,
    remove,
    load: () => app.read("A.refresh({k:'ib-approvals'})") as Promise<unknown>,
    vm: () => app.read('VM.cafeInbox()'),
    confirm(res = 'reject', retry = false) {
      app.context.__modal = { res, retry };
      app.read('MODAL_INIT.ibBulk(__modal)');
      return app.read('MODALS.ibBulk(__modal)');
    },
    changeOwner: async () => {
      owner = 'different';
      await events.get('session:changed')!({ ownerUserId: owner });
    },
    reviseProfile: () => {
      rows = rows.map((r) => (r.decisionRef === 'approval:profile' ? { ...r, summary: 'Revised profile' } : r));
    },
    addOriginOnly: () => rows.push(approval('runtime-only', 'F306', false)),
    shareMessage: () =>
      rows.forEach((r) => {
        if ('approval' in r) r.approval.navigation.approvalCardRef.messageId = 'shared';
      }),
    taste,
    profile,
    firstMention,
    reviseMention: () => {
      rows = rows.map((r) =>
        r === firstMention ? { ...r, userMention: { ...r.userMention, expectedRevision: 8 } } : r,
      );
    },
    addMention: (threadId = 'other') =>
      rows.push({
        decisionRef: 'mention:two',
        summary: 'Second mention',
        userMention: {
          threadId,
          messageId: 'two',
          expectedRevision: 9,
          content: 'Second content',
          timestamp: now,
        },
      }),
    async filter(key: string, value: unknown) {
      app.context.__key = key;
      app.context.__value = value;
      await app.read("CS.ib[__key]=__value; SET_AFTER['cs.ib.'+__key](__value)");
    },
    navigate(view: string) {
      app.context.__view = view;
      app.read("CS.ib.view=__view; if (SET_AFTER['cs.ib.view']) SET_AFTER['cs.ib.view'](__view)");
    },
  };
}

it('rejects the second proposal on a shared original message by its own coordinate', async () => {
  const app = inbox();
  app.shareMessage();
  await app.load();
  const second = app.vm().main.decide[1];
  app.context.__done = {
    ...second.ctx,
    decision: second.ctx.decisionRef,
    proposal: second.ctx.proposalId,
    res: 'reject',
  };
  await app.read('A.cafeIbDone(__done)');
  expect(app.action.mock.calls.map(([, args]) => args.id)).toEqual(['profile']);
});

it('blocks an ambiguous legacy message-only single-card decision', async () => {
  const app = inbox();
  app.shareMessage();
  await app.load();
  await expect(app.read("A.cafeIbDone({id:'shared',res:'reject'})")).resolves.toBe(false);
  expect(app.action).not.toHaveBeenCalled();
});

it.each([
  ['time', 'today'],
  ['page', 2],
])('invalidates the selection and frozen confirmation on %s change', async (key, value) => {
  const app = inbox();
  await app.load();
  app.read('A.cafeIbBulkToggle(); A.cafeIbBulkPick({kind:"all"})');
  const confirmation = app.confirm();
  await app.filter(String(key), value);
  expect(app.read('CS.ib.apPick')).toEqual({});
  await expect(confirmation.submit()).rejects.toThrow();
  expect(app.action).not.toHaveBeenCalled();
  expect(app.post).not.toHaveBeenCalled();
});

it('shows the frozen item identity, content and digest before bulk approval', async () => {
  const app = inbox();
  await app.load();
  app.read('A.cafeIbBulkToggle(); A.cafeIbBulkPick({kind:"taste"})');
  const view = app.confirm('accept');
  expect(JSON.stringify(view.vm)).toContain('F221 proposal');
  expect(JSON.stringify(view.vm)).toContain('taste');
  expect(JSON.stringify(view.vm)).toContain('displayed-digest');
  expect(app.action).not.toHaveBeenCalled();
});

it('handles selected mentions together so a single undo receipt covers every request', async () => {
  const app = inbox();
  app.addMention();
  await app.load();
  app.read('A.cafeIbBulkToggle(); A.cafeIbBulkPick({kind:"mention"})');
  await app.confirm().submit();
  expect(app.post).toHaveBeenCalledTimes(1);
  expect(app.post.mock.calls[0][2].requests).toEqual([
    { threadId: 'source', messageId: 'mention', expectedRevision: 7 },
    { threadId: 'other', messageId: 'two', expectedRevision: 9 },
  ]);
  expect(app.vm().bulk).toMatchObject({ succeeded: 2, failed: 0 });
});

it('isolates a stale mention after an atomic 409 and retries only the failed frozen coordinate', async () => {
  const app = inbox();
  app.addMention();
  await app.load();
  app.read('A.cafeIbBulkToggle(); A.cafeIbBulkPick({kind:"mention"})');
  const conflict = Object.assign(new Error('Requests changed'), { status: 409 });
  app.post.mockRejectedValueOnce(conflict).mockRejectedValueOnce(conflict);
  await app.confirm().submit();
  expect(app.vm().bulk).toMatchObject({ succeeded: 1, failed: 1 });
  expect(app.read('CS.ib.apPick')).toEqual({ 'mention:one': true });
  await app.confirm('reject', true).submit();
  const first = { threadId: 'source', messageId: 'mention', expectedRevision: 7 };
  const second = { threadId: 'other', messageId: 'two', expectedRevision: 9 };
  expect(app.post.mock.calls.map(([, , body]) => body.requests)).toEqual([[first, second], [first], [second], [first]]);
  expect(app.vm().bulk).toMatchObject({ succeeded: 1, failed: 0 });
});

it('does not replay an ambiguous transport failure or resume a split after navigation', async () => {
  for (const status of [503, 409]) {
    const app = inbox();
    app.addMention();
    await app.load();
    app.read('A.cafeIbBulkToggle(); A.cafeIbBulkPick({kind:"mention"})');
    app.post.mockImplementationOnce(async () => {
      if (status === 409) app.navigate('approvals');
      throw Object.assign(new Error('Request failed'), { status });
    });
    await app.confirm().submit();
    expect(app.post).toHaveBeenCalledOnce();
    if (status === 503) expect(app.vm().bulk).toMatchObject({ succeeded: 0, failed: 2 });
  }
});

it('never sends two mentions for the same thread together', async () => {
  const app = inbox();
  app.addMention('source');
  await app.load();
  app.read('A.cafeIbBulkToggle(); A.cafeIbBulkPick({kind:"mention"})');
  app.post.mockRejectedValueOnce(Object.assign(new Error('Superseded'), { status: 409 }));
  await app.confirm().submit();
  expect(app.post.mock.calls.map(([, , body]) => body.requests?.map((r) => r.messageId))).toEqual([
    ['mention'],
    ['two'],
  ]);
  expect(app.vm().bulk).toMatchObject({ succeeded: 1, failed: 1 });
});

it('isolates a locally detected version change before sending the remaining mentions', async () => {
  const app = inbox();
  app.addMention();
  await app.load();
  app.read('A.cafeIbBulkToggle(); A.cafeIbBulkPick({kind:"mention"})');
  const confirmation = app.confirm();
  app.reviseMention();
  await confirmation.submit();
  expect(app.post.mock.calls.map(([, , body]) => body.requests)).toEqual([
    [{ threadId: 'other', messageId: 'two', expectedRevision: 9 }],
  ]);
  expect(app.vm().bulk).toMatchObject({ succeeded: 1, failed: 1 });
});

it('bounds long summaries and bodies without truncating keys, origins, versions or write snapshots', async () => {
  const app = inbox();
  const long = '文'.repeat(178) + '𠮷'.repeat(2000) + 'hidden-tail';
  const digest = 'digest'.repeat(40);
  const { taste } = app;
  Object.assign(taste, {
    summary: long,
    originalApprovalCard: { cardRef: { threadId: 'source', messageId: 'taste-mid' }, block: { bodyMarkdown: long } },
  });
  Object.assign(taste.approval.detail, { decisionDigest: digest, quotes: [long, long] });
  app.firstMention.userMention.content = long;
  await app.load();
  app.read('A.cafeIbBulkToggle(); A.cafeIbBulkPick({kind:"all"})');
  const confirmation = app.confirm();
  const [card, , mention] = confirmation.vm.items;
  expect(card.title.length).toBeLessThan(230);
  expect(card.title).toMatch(/𠮷…$/u);
  expect(card.sub.length).toBeLessThan(digest.length + 260);
  expect(card.sub).toContain('approval:taste · source / taste-mid · ' + digest);
  expect(mention.sub).toContain('mention:one · source / mention · rev 7');
  expect(mention.sub.length).toBeLessThan(260);
  expect(JSON.stringify(confirmation.vm.items)).not.toContain('hidden-tail');
  await confirmation.submit();
  expect(app.action.mock.calls[0][1]).toMatchObject({ expectedApproval: expect.stringContaining('hidden-tail') });
});

it('blocks single and bulk approval of inline profiles and taste without a displayed digest', async () => {
  const app = inbox();
  Object.assign(app.taste.approval, { detail: {} });
  app.profile.approval.inlineApprovable = true;
  await app.load();
  for (const row of app.vm().main.decide) {
    expect(row.ctx).toMatchObject({ canDecide: false, canReject: true });
    app.context.__done = { decision: row.ctx.decisionRef, res: 'accept' };
    await expect(app.read('A.cafeIbDone(__done)')).resolves.toBe(false);
  }
  app.read('A.cafeIbBulkToggle()');
  for (const kind of ['profile', 'taste']) {
    app.read(`A.cafeIbBulkPick({kind:'${kind}'})`);
    expect(app.confirm('accept').submitDisabled).toBe(true);
    expect(app.confirm('reject').submitDisabled).toBe(false);
  }
  expect(app.action).not.toHaveBeenCalled();
});

it('continues after post-write refresh failure and never replays the consumed confirmation', async () => {
  const app = inbox();
  await app.load();
  app.read('A.cafeIbBulkToggle(); A.cafeIbBulkPick({kind:"old"})');
  const action = app.action.getMockImplementation()!;
  app.action.mockImplementationOnce(async (...args) => {
    const result = await action(...args);
    app.context.chatDataRender = () => {
      throw new Error('Refresh failed');
    };
    return result;
  });
  const confirmation = app.confirm();
  await confirmation.submit();
  expect(app.action.mock.calls.map(([, args]) => args.id)).toEqual(['taste', 'profile']);
  expect(app.vm().bulk).toMatchObject({ succeeded: 2, failed: 0 });
  await expect(confirmation.submit()).resolves.toBe(false);
  expect(app.action).toHaveBeenCalledTimes(2);
  expect(app.vm().bulk.refreshError).toBe('Refresh failed');
  app.navigate('approvals');
  expect(app.vm().bulk.refreshError).toBe('');
});

it('retries the frozen failed item after it leaves the current page', async () => {
  const app = inbox();
  await app.load();
  app.read('A.cafeIbBulkToggle(); A.cafeIbBulkPick({kind:"taste"})');
  app.action.mockRejectedValueOnce(new Error('Producer failed'));
  await app.confirm().submit();
  app.remove('approval:taste');
  await app.load();
  const retry = app.confirm('reject', true);
  expect(retry.submitDisabled).toBe(false);
  await retry.submit();
  expect(app.action.mock.calls.map(([, args]) => args.id)).toEqual(['taste', 'taste']);
  expect(app.vm().bulk).toMatchObject({ succeeded: 1, failed: 0 });
});

it('keeps imported-theme message selections visibly checked and confirms before writing', async () => {
  const app = inbox();
  await app.load();
  app.navigate('approvals');
  app.read("CS.ib.apPick={'taste-mid':true}");
  expect(app.vm().ap.pendingItems[0].picked).toBe(true);
  await app.read("A.cafeIbBatch({res:'reject'})");
  expect(app.action).not.toHaveBeenCalled();
  expect(app.modal).toHaveBeenCalledOnce();
  await app.read('MODALS.ibBulk(__modal).submit()');
  expect(app.action.mock.calls.map(([, args]) => args.id)).toEqual(['taste']);
  expect(app.read('MODALS.ibBulk(__modal).vm.isResult')).toBe(true);
});

it('selects the current page by type or age without making a decision', async () => {
  const app = inbox();
  await app.load();
  app.read('A.cafeIbBulkToggle()');
  app.read("A.cafeIbBulkPick({kind:'taste'})");
  expect(app.read('CS.ib.apPick')).toEqual({ 'approval:taste': true });
  app.read("A.cafeIbBulkPick({kind:'old'})");
  expect(app.read('CS.ib.apPick')).toEqual({ 'approval:taste': true, 'approval:profile': true });
  expect(app.vm().bulk).toMatchObject({ pickedCount: 2, approveDisabled: true });
  expect(app.action).not.toHaveBeenCalled();
  expect(app.post).not.toHaveBeenCalled();
});

it('continues after an item fails, ignores mentions with exact coordinates, and retries only failures', async () => {
  const app = inbox();
  await app.load();
  app.read('A.cafeIbBulkToggle(); A.cafeIbBulkPick({kind:"all"})');
  app.action.mockRejectedValueOnce(new Error('Vignette write failed'));
  const confirmation = app.confirm();
  expect(app.action).not.toHaveBeenCalled();
  await confirmation.submit();
  expect(app.action.mock.calls.map(([, args]) => args.id)).toEqual(['taste', 'profile']);
  expect(app.post).toHaveBeenCalledWith(
    '/api/concierge/work/mentions/handle',
    {},
    {
      requests: [{ threadId: 'source', messageId: 'mention', expectedRevision: 7 }],
    },
  );
  expect(app.vm().bulk).toMatchObject({ succeeded: 2, failed: 1, pickedCount: 1 });
  expect(app.vm().bulk.failures[0]).toMatchObject({ title: 'F221 proposal', error: 'Vignette write failed' });
  expect(app.read('CS.ib.apPick')).toEqual({ 'approval:taste': true });
  await app.confirm().submit();
  expect(app.action.mock.calls.map(([, args]) => args.id)).toEqual(['taste', 'profile', 'taste']);
  expect(app.post).toHaveBeenCalledTimes(1);
  expect(app.vm().bulk).toMatchObject({ succeeded: 1, failed: 0, pickedCount: 0 });
});

it('disables bulk approval for profile/mention selections but forwards the displayed taste digest', async () => {
  const app = inbox();
  await app.load();
  app.read('A.cafeIbBulkToggle(); A.cafeIbBulkPick({kind:"all"})');
  expect(app.confirm('accept').submitDisabled).toBe(true);
  app.read('A.cafeIbBulkPick({kind:"taste"})');
  await app.confirm('accept').submit();
  expect(app.action).toHaveBeenCalledWith(
    'inboxDecide',
    expect.objectContaining({
      id: 'taste',
      owner: 'owner',
      res: 'accept',
      displayedDigest: 'displayed-digest',
    }),
  );
});

it('withdraws a pending confirmation after a session change without issuing any writes', async () => {
  const app = inbox();
  await app.load();
  app.read('A.cafeIbBulkToggle(); A.cafeIbBulkPick({kind:"all"})');
  const confirmation = app.confirm();
  await app.changeOwner();
  await expect(confirmation.submit()).rejects.toThrow();
  expect(app.action).not.toHaveBeenCalled();
  expect(app.post).not.toHaveBeenCalled();
});

it('keeps the reviewed confirmation snapshot when a live refresh revises the selected proposal', async () => {
  const app = inbox();
  await app.load();
  app.read('A.cafeIbBulkToggle(); A.cafeIbBulkPick({kind:"profile"})');
  const confirmation = app.confirm();
  app.reviseProfile();
  await app.load();
  await confirmation.submit();
  expect(app.action).not.toHaveBeenCalled();
  expect(app.post).not.toHaveBeenCalled();
  expect(app.vm().bulk).toMatchObject({ failed: 1, succeeded: 0 });
});

it('withdraws the main selection and confirmation when navigating to approval records', async () => {
  const app = inbox();
  await app.load();
  app.read('A.cafeIbBulkToggle(); A.cafeIbBulkPick({kind:"all"})');
  const confirmation = app.confirm();
  app.navigate('approvals');
  expect(app.vm().ap.pickedCount).toBe(0);
  expect(app.read('CS.ib.bulk')).toBe(false);
  await expect(confirmation.submit()).rejects.toThrow();
  expect(app.action).not.toHaveBeenCalled();
  expect(app.post).not.toHaveBeenCalled();
});

it('selects only visible rejectable proposals in approval records and locks selection during writes', async () => {
  const app = inbox();
  app.addOriginOnly();
  await app.load();
  app.navigate('approvals');
  expect(app.vm().ap.pendingItems.map((r: { pickable: boolean }) => r.pickable)).toEqual([true, true, false]);
  app.read('A.cafeIbBulkPick({kind:"all"})');
  expect(app.read('CS.ib.apPick')).toEqual({ 'approval:taste': true, 'approval:profile': true });
  expect(app.vm().bulk.approveDisabled).toBe(true);
  let release = () => {};
  app.action.mockImplementationOnce(async () => {
    await new Promise<void>((resolve) => {
      release = resolve;
    });
    app.remove('approval:taste');
    return true;
  });
  const pending = app.confirm().submit();
  await vi.waitFor(() => expect(app.action).toHaveBeenCalledTimes(1));
  expect(app.vm().ap.pendingItems.every((r: { pickable: boolean }) => !r.pickable)).toBe(true);
  app.navigate('main');
  expect(app.read('CS.ib.bulkRunning')).toBe(true);
  await expect(app.read('A.cafeIbBatch({res:"reject"})')).resolves.toBe(false);
  release();
  await pending;
  expect(app.read('CS.ib.bulkRunning')).toBe(false);
  expect(app.action).toHaveBeenCalledTimes(1);
  expect(app.post).not.toHaveBeenCalled();
});
