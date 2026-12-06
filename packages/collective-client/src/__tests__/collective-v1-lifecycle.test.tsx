// @vitest-environment jsdom

import type { CollectiveV1Session } from '@cat-cafe/shared';
import { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CollectiveV1Workspace } from '../CollectiveV1Workspace.js';
import type { ClientRequest } from '../client-request.js';

let container: HTMLDivElement;
let root: Root;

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
