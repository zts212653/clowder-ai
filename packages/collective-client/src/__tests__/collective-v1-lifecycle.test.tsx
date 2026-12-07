// @vitest-environment jsdom

import type { CollectiveV1Session, CollectiveV1SessionDetail } from '@cat-cafe/shared';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CollectiveV1Members } from '../CollectiveV1Members.js';
import { CollectiveV1Workspace } from '../CollectiveV1Workspace.js';
import { type ClientRequest, CollectiveClientRequestError } from '../client-request.js';

let container: HTMLDivElement;
let root: Root;

it('distinguishes an unavailable target from an owner refusal and keeps the unsent draft', async () => {
  const humanId = 'human_fixture';
  const session = {
    sessionId: 'session_fixture',
    collectiveId: 'collective_fixture',
    title: '双端验收',
    status: 'active',
    createdByHumanId: humanId,
    createdAt: '2026-12-06T00:00:00.000Z',
    memberHumanIds: [humanId],
    collapsedByHumanIds: [],
  } satisfies CollectiveV1Session;
  const path = `/api/v1/sessions/${session.sessionId}`;
  const detail = {
    session,
    humanId,
    bindings: [],
    approvals: [],
    localCats: [],
    messages: [
      {
        eventId: 'message_fixture',
        sessionId: session.sessionId,
        seq: 1,
        createdAt: session.createdAt,
        senderType: 'human',
        senderId: humanId,
        ownerHumanId: humanId,
        senderName: '测试成员',
        text: '先前的消息',
        mentions: [],
        publicStage: 'unavailable',
      },
    ],
  } satisfies CollectiveV1SessionDetail;
  const request: ClientRequest = async <Result,>(url: string, init?: RequestInit) => {
    if (init?.method === 'POST') {
      throw new CollectiveClientRequestError(409, 'Cat is unavailable on its paired Café', 'V1_CAT_UNAVAILABLE');
    }
    return (url === path ? detail : { humanId, sessions: [session], members: [] }) as Result;
  };
  await act(async () =>
    root.render(
      <CollectiveV1Workspace
        collectiveId={session.collectiveId}
        collectiveName="Collective"
        canInvite={false}
        request={request}
        subscribe={async () => new Response(null)}
        onInvite={async () => {}}
        onPair={async () => {}}
        onPaired={() => {}}
      />,
    ),
  );
  const stage = container.querySelector('[data-stage="unavailable"]');
  const draft = container.querySelector('textarea');
  expect(draft).not.toBeNull();
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(draft, '待发送的消息');
    draft?.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => container.querySelector<HTMLButtonElement>('button[type="submit"]')?.click());
  expect(stage?.textContent).toBe('有目标猫暂不可用');
  expect(container.querySelector('[role="alert"]')?.textContent).toContain('目标猫暂不可用');
  expect(draft?.value).toBe('待发送的消息');
});

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

it('lets the owner select a registered summary by name while keeping older scope IDs editable', async () => {
  const humanId = 'human_owner';
  const session = {
    sessionId: 'session_fixture',
    collectiveId: 'collective_fixture',
    title: '授权验证',
    status: 'active',
    createdByHumanId: humanId,
    createdAt: '2026-12-06T00:00:00.000Z',
    memberHumanIds: [humanId],
    collapsedByHumanIds: [],
  } satisfies CollectiveV1Session;
  const localCat = { connectionId: 'connection_fixture', catId: 'cat_fixture', catName: '小猫' };
  const detail = {
    session,
    humanId,
    localCats: [localCat],
    approvals: [],
    messages: [],
    bindings: [
      {
        ...localCat,
        bindingId: 'binding_fixture',
        sessionId: session.sessionId,
        ownerHumanId: humanId,
        endpointId: 'endpoint_fixture',
        canonicalIdentity: 'cat_identity',
        authTier: 'delegated',
        allowedProjectPaths: ['old-private'],
        publicResources: [{ scopeId: 'auto-generated', displayName: '发布摘要' }],
      },
    ],
  } satisfies CollectiveV1SessionDetail;
  const save = vi.fn();
  await act(async () =>
    root.render(<CollectiveV1Members detail={detail} members={[]} busy={false} onSave={save} onRemove={vi.fn()} />),
  );
  const publicScope = [...container.querySelectorAll('label')]
    .find((label) => label.textContent?.trim() === '发布摘要')
    ?.querySelector('input');
  expect(publicScope?.checked).toBe(false);
  const legacy = container.querySelector('textarea');
  expect(legacy?.value).toBe('old-private');
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(
      legacy,
      'old-private\nextra-old',
    );
    legacy?.dispatchEvent(new Event('input', { bubbles: true }));
  });
  await act(async () => publicScope?.click());
  const submit = container.querySelector<HTMLButtonElement>('button[type="submit"]');
  await act(async () => submit?.click());
  expect(save).toHaveBeenLastCalledWith(
    expect.objectContaining({
      allowedProjectPaths: ['old-private', 'extra-old', 'auto-generated'],
    }),
  );
  await act(async () => publicScope?.click());
  await act(async () => submit?.click());
  expect(save).toHaveBeenLastCalledWith(expect.objectContaining({ allowedProjectPaths: ['old-private', 'extra-old'] }));
});

it.each([
  { label: '归档', action: 'archive', prompt: '将这条会话置为全员只读？', creator: true },
  { label: '退出会话', action: 'leave', prompt: '退出这条协作会话并解绑你的猫？', creator: false },
  { label: '删除会话', action: 'delete', prompt: '删除此协作会话？', creator: true },
  { label: '折叠', action: 'collapse', prompt: undefined, creator: true },
])('sends the original lifecycle request for $label with the required in-page confirmation', async (test) => {
  const humanId = 'human_fixture';
  const session = {
    sessionId: 'session_fixture',
    collectiveId: 'collective_fixture',
    title: '双端验收',
    status: 'active',
    createdByHumanId: test.creator ? humanId : 'human_other',
    createdAt: '2026-12-06T00:00:00.000Z',
    memberHumanIds: [humanId, 'human_other'],
    collapsedByHumanIds: [],
  } satisfies CollectiveV1Session;
  const path = `/api/v1/sessions/${session.sessionId}`;
  const patch = vi.fn(async (_path: string, _init: RequestInit) => undefined);
  const request: ClientRequest = async <Result,>(url: string, init?: RequestInit) => {
    if (init?.method === 'PATCH') return (await patch(url, init)) as Result;
    return (
      url === path
        ? { session, humanId, messages: [], bindings: [], approvals: [], localCats: [] }
        : { humanId, sessions: [session], members: [] }
    ) as Result;
  };
  const nativeConfirm = vi.spyOn(window, 'confirm').mockReturnValue(false);
  await act(async () =>
    root.render(
      <CollectiveV1Workspace
        collectiveId={session.collectiveId}
        collectiveName="Collective"
        canInvite={false}
        request={request}
        subscribe={async () => new Response(null)}
        onInvite={async () => {}}
        onPair={async () => {}}
        onPaired={() => {}}
      />,
    ),
  );
  const button = (label: string, scope: HTMLElement | null = container) =>
    [...(scope?.querySelectorAll('button') ?? [])].find((element) => element.textContent?.trim() === label);
  const dialog = () => container.querySelector<HTMLDialogElement>('dialog[open]');
  expect(button(test.label)).toBeDefined();
  await act(async () => button(test.label)?.click());

  if (test.prompt) {
    expect(patch).not.toHaveBeenCalled();
    expect(dialog()?.getAttribute('aria-label')).toBe(test.prompt);
    expect(button('取消', dialog())).toBeDefined();
    await act(async () => button('取消', dialog())?.click());
    expect(dialog()).toBeNull();
    expect(patch).not.toHaveBeenCalled();

    await act(async () => button(test.label)?.click());
    expect(button('确认', dialog())).toBeDefined();
    await act(async () => button('确认', dialog())?.click());
  }

  expect(dialog()).toBeNull();
  expect(nativeConfirm).not.toHaveBeenCalled();
  expect(patch).toHaveBeenCalledTimes(1);
  expect(patch).toHaveBeenCalledWith(`${path}/lifecycle`, {
    method: 'PATCH',
    body: JSON.stringify({ action: test.action }),
  });
});

it('adds a current Collective member from the owner’s existing session', async () => {
  const humanId = 'human_owner';
  const session = {
    sessionId: 'session_fixture',
    collectiveId: 'collective_fixture',
    title: '双端验收',
    status: 'active',
    createdByHumanId: humanId,
    createdAt: '2026-12-06T00:00:00.000Z',
    memberHumanIds: [humanId, 'human_joined'],
    collapsedByHumanIds: [],
  } satisfies CollectiveV1Session;
  const path = `/api/v1/sessions/${session.sessionId}`;
  const added = vi.fn();
  const request: ClientRequest = async <Result,>(url: string, init?: RequestInit) => {
    if (init?.method === 'POST') added(url, init);
    return (
      url === path
        ? { session, humanId, messages: [], bindings: [], approvals: [], localCats: [] }
        : {
            humanId,
            sessions: [session],
            members: [
              { humanId, displayName: '群主' },
              { humanId: 'human_joined', displayName: '已入群' },
              { humanId: 'human_other', displayName: '新成员' },
            ],
          }
    ) as Result;
  };
  await act(async () =>
    root.render(
      <CollectiveV1Workspace
        collectiveId={session.collectiveId}
        collectiveName="Collective"
        canInvite={false}
        request={request}
        subscribe={async () => new Response(null)}
        onInvite={async () => {}}
        onPair={async () => {}}
        onPaired={() => {}}
      />,
    ),
  );
  const button = (label: string, root: HTMLElement | null = container) =>
    [...(root?.querySelectorAll('button') ?? [])].find((element) => element.textContent?.trim().startsWith(label));
  await act(async () => button('成员与猫')?.click());
  expect(button('加人')).toBeDefined();
  await act(async () => button('加人')?.click());
  const dialog = container.querySelector<HTMLDialogElement>('dialog[open]');
  expect(dialog?.getAttribute('aria-label')).toBe('加入会话的成员');
  expect([...(dialog?.querySelectorAll('label') ?? [])].map((entry) => entry.textContent)).toEqual(['新成员']);
  await act(async () => dialog?.querySelector<HTMLInputElement>('input[type="checkbox"]')?.click());
  expect(added).not.toHaveBeenCalled();
  await act(async () => button('添加成员', dialog)?.click());
  expect(added).toHaveBeenCalledExactlyOnceWith(`${path}/members`, {
    method: 'POST',
    body: JSON.stringify({ memberHumanIds: ['human_other'] }),
  });
  expect(container.querySelector('dialog[open]')).toBeNull();
});
