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
  let rows = [
    approval('taste', 'F221', true),
    approval('profile', 'F231', false),
    {
      decisionRef: 'mention:one',
      summary: 'Mention',
      userMention: {
        threadId: 'source',
        messageId: 'mention',
        expectedRevision: 7,
        content: 'Please read',
        timestamp: now,
      },
    },
  ];
  const remove = (key: string) => {
    rows = rows.filter((r) => r.decisionRef !== key);
  };
  const action = vi.fn(async (_name: string, args: { id: string }) => {
    remove(`approval:${args.id}`);
    return true;
  });
  const post = vi.fn(async () => {
    remove('mention:one');
    return { undoId: 'undo' };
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
  return {
    ...app,
    action,
    post,
    get,
    events,
    remove,
    load: () => app.read("A.refresh({k:'ib-approvals'})") as Promise<unknown>,
    vm: () => app.read('VM.cafeInbox()'),
    confirm(res = 'reject') {
      app.context.__modal = { res };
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
    navigate(view: string) {
      app.context.__view = view;
      app.read("CS.ib.view=__view; if (SET_AFTER['cs.ib.view']) SET_AFTER['cs.ib.view'](__view)");
    },
  };
}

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
  expect(app.action).toHaveBeenCalledWith('inboxDecide', {
    id: 'taste',
    owner: 'owner',
    res: 'accept',
    displayedDigest: 'displayed-digest',
  });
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
