// @vitest-environment jsdom

import type { CollectiveV1Binding } from '@cat-cafe/shared';
import { act, type ComponentProps } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { CollectiveV1Composer } from '../CollectiveV1Composer.js';

const binding = {
  connectionId: 'connection_fixture',
  catId: 'cat_a',
  catName: '第一只猫',
  bindingId: 'binding_a',
  sessionId: 'session_fixture',
  endpointId: 'endpoint_fixture',
  ownerHumanId: 'owner_fixture',
  canonicalIdentity: 'recipient_a',
  authTier: 'manual',
} satisfies CollectiveV1Binding;
const second = {
  ...binding,
  catId: 'cat_b',
  catName: '第二只猫',
  bindingId: 'binding_b',
  canonicalIdentity: 'recipient_b',
};

let container: HTMLDivElement;
let root: Root;
const send = vi.fn(async () => true);

beforeEach(() => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  send.mockClear();
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  container.remove();
  vi.unstubAllGlobals();
});

const render = async (props: Partial<ComponentProps<typeof CollectiveV1Composer>> = {}) =>
  act(async () =>
    root.render(<CollectiveV1Composer bindings={[binding, second]} members={[]} busy={false} send={send} {...props} />),
  );

const control = (label: string) =>
  [...container.querySelectorAll('label')]
    .find((element) => element.textContent?.startsWith(label))
    ?.querySelector<HTMLInputElement>('input');

function typeMessage(value: string) {
  const input = container.querySelector('textarea');
  expect(input).not.toBeNull();
  Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')?.set?.call(input, value);
  input?.dispatchEvent(new Event('input', { bubbles: true }));
}

it('clears the resource intent when selecting multiple cats and sends their ordinary mentions', async () => {
  await render();
  await act(async () => {
    typeMessage('请核对配置');
    control('第一只猫')?.click();
  });
  await act(async () => control('请求查看本地资料')?.click());
  await act(async () => {
    const resource = container.querySelector('select');
    if (!resource) throw new Error('Expected the resource selector');
    resource.value = 'redis_configuration_status';
    resource.dispatchEvent(new Event('change', { bubbles: true }));
    control('第二只猫')?.click();
  });

  expect(control('请求查看本地资料')?.disabled).toBe(true);
  expect(container.textContent).toContain('只选择一只猫');
  expect(container.querySelector('select')).toBeNull();
  await act(async () => container.querySelector<HTMLButtonElement>('button[type="submit"]')?.click());
  expect(send).toHaveBeenCalledWith(
    expect.objectContaining({
      text: '请核对配置',
      mentions: ['recipient_a', 'recipient_b'],
      requestedAction: undefined,
    }),
  );
});

it('lets a Human mention current members without starting a Cat or requesting resources', async () => {
  await render({ members: [{ humanId: 'member_fixture', displayName: '余佳容' }] });
  expect(control('余佳容')).toBeDefined();
  await act(async () => {
    typeMessage('请帮我确认提交');
    control('余佳容')?.click();
  });
  expect(control('请求查看本地资料')).toBeUndefined();
  await act(async () => container.querySelector<HTMLButtonElement>('button[type="submit"]')?.click());
  expect(send).toHaveBeenCalledWith(
    expect.objectContaining({ text: '请帮我确认提交', mentions: ['member_fixture'], requestedAction: undefined }),
  );
});

it('offers only projected public summaries and a localized sensitive action for the selected cat', async () => {
  const publiclyRegistered = { ...binding, publicResources: [{ scopeId: 'release-note', displayName: '发布摘要' }] };
  await render({ bindings: [{ ...publiclyRegistered, allowedProjectPaths: ['private-scope'] }, second] });
  await act(async () => {
    typeMessage('请看发布摘要');
    control('第一只猫')?.click();
  });
  await act(async () => control('请求查看本地资料')?.click());

  const select = container.querySelector<HTMLSelectElement>('select');
  expect(select).not.toBeNull();
  expect(Array.from(select?.options ?? []).map((option) => option.text)).toEqual([
    '请选择',
    '发布摘要',
    '核对 Redis 配置状态',
  ]);
  expect(container.textContent).not.toContain('private-scope');
  expect(container.textContent).not.toContain('redis_configuration_status');
  await act(async () => {
    if (!select) throw new Error('Expected the resource selector');
    select.value = 'release-note';
    select.dispatchEvent(new Event('change', { bubbles: true }));
  });
  await act(async () => container.querySelector<HTMLButtonElement>('button[type="submit"]')?.click());
  expect(send).toHaveBeenCalledWith(
    expect.objectContaining({
      mentions: ['recipient_a'],
      requestedAction: { targetResource: 'release-note', summary: '查看发布摘要' },
    }),
  );
});
