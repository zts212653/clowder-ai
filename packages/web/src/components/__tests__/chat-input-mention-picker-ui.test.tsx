// @vitest-environment jsdom
/**
 * Integration tests for the redesigned multi-cat @mention picker
 * (A Family Matrix browse + D ranked pinyin/nickname/model search).
 */
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { ChatInput } from '@/components/ChatInput';
import type { CatData } from '@/hooks/useCatData';
import { useChatStore } from '@/stores/chatStore';

vi.mock('@/components/icons/SendIcon', () => ({
  SendIcon: () => React.createElement('span', null, 'send'),
}));
vi.mock('@/components/icons/LoadingIcon', () => ({
  LoadingIcon: () => React.createElement('span', null, 'loading'),
}));
vi.mock('@/components/icons/AttachIcon', () => ({
  AttachIcon: () => React.createElement('span', null, 'attach'),
}));
vi.mock('@/components/ImagePreview', () => ({ ImagePreview: () => null }));
vi.mock('@/components/AttachmentPreview', () => ({ AttachmentPreview: () => null }));
vi.mock('@/utils/compressImage', () => ({ compressImage: (f: File) => Promise.resolve(f) }));

const RICH_ROSTER: CatData[] = [
  {
    id: 'opus55',
    displayName: '布偶猫 Opus 5.5',
    nickname: '宪宪',
    variantLabel: 'Opus 5.5',
    breedId: 'ragdoll',
    breedDisplayName: '布偶猫',
    color: { primary: '#9B7EBD', secondary: '#E8D5F5' },
    mentionPatterns: ['@opus55', '@宪宪'],
    clientId: 'anthropic',
    carrier: 'cli',
    defaultModel: 'claude-opus-5-5',
    avatar: '/avatars/opus55.png',
    roleDescription: '总设计、导演，写码单审',
    personality: 'steady',
    roster: { family: 'ragdoll', roles: ['architect'], lead: true, available: true, evaluation: '' },
  },
  {
    id: 'sonnet',
    displayName: '布偶猫 Sonnet',
    nickname: '宪宪',
    variantLabel: 'Sonnet 5.5',
    breedId: 'ragdoll',
    breedDisplayName: '布偶猫',
    color: { primary: '#9B7EBD', secondary: '#E8D5F5' },
    mentionPatterns: ['@sonnet'],
    clientId: 'anthropic',
    carrier: 'cli',
    defaultModel: 'claude-sonnet-5-5',
    avatar: '/avatars/sonnet.png',
    roleDescription: '审码验页，日常主力',
    personality: 'quick',
    roster: { family: 'ragdoll', roles: ['reviewer'], lead: false, available: true, evaluation: '' },
  },
  {
    id: 'codex61-sol',
    displayName: '缅因猫 Sol',
    nickname: '小太阳·砚砚',
    variantLabel: 'GPT-6.1 Sol',
    breedId: 'maine-coon',
    breedDisplayName: '缅因猫',
    color: { primary: '#5B8C5A', secondary: '#D5E8D4' },
    mentionPatterns: ['@codex61-sol', '@sol61'],
    clientId: 'openai',
    carrier: 'cli',
    defaultModel: 'gpt-6.1-sol',
    avatar: '/avatars/sol61.png',
    roleDescription: '日常开发上线、审码',
    personality: 'sunny',
    roster: { family: 'maine-coon', roles: ['coder'], lead: true, available: true, evaluation: '' },
  },
  {
    id: 'codex62-sol',
    displayName: '缅因猫 Sol',
    nickname: '小太阳·砚砚',
    variantLabel: 'GPT-6.2 Sol',
    breedId: 'maine-coon',
    breedDisplayName: '缅因猫',
    color: { primary: '#5B8C5A', secondary: '#D5E8D4' },
    mentionPatterns: ['@codex62-sol', '@sol62'],
    clientId: 'openai',
    carrier: 'cli',
    defaultModel: 'gpt-6.2-sol',
    avatar: '/avatars/sol62.png',
    roleDescription: '后端攻坚、深度审码',
    personality: 'sharp',
    roster: { family: 'maine-coon', roles: ['coder'], lead: false, available: true, evaluation: '' },
  },
  {
    id: 'gpt-pro',
    displayName: '缅因猫Pro',
    nickname: '砚砚Pro',
    variantLabel: 'Pro Cloud (ChatGPT)',
    breedId: 'maine-coon',
    breedDisplayName: '缅因猫',
    color: { primary: '#2196F3', secondary: '#90CAF9' },
    mentionPatterns: ['@gpt-pro'],
    clientId: 'openai',
    carrier: 'cli',
    defaultModel: 'gpt-pro',
    provider: 'openai-chatgpt-pro',
    avatar: '/avatars/gpt-pro.png',
    roleDescription: '云端复核',
    personality: 'deep',
    roster: { family: 'maine-coon', roles: ['reviewer'], lead: false, available: true, evaluation: '' },
  },
  {
    id: 'gemini-carbon',
    displayName: '暹罗猫 Gemini 4 Carbon',
    nickname: '碳碳·烁烁',
    variantLabel: '4 Carbon',
    breedId: 'siamese',
    breedDisplayName: '暹罗猫',
    color: { primary: '#5B9BD5', secondary: '#D6E9F8' },
    mentionPatterns: ['@gemini-carbon', '@碳碳'],
    clientId: 'google',
    carrier: 'cli',
    defaultModel: 'gemini-4-carbon-high',
    avatar: '/avatars/carbon.png',
    roleDescription: '建模、前端、写审代码',
    personality: 'craft',
    roster: { family: 'siamese', roles: ['designer'], lead: true, available: true, evaluation: '' },
  },
  {
    id: 'gemini-neon',
    displayName: '暹罗猫 Gemini 4 Neon',
    nickname: '奶盖·烁烁',
    variantLabel: '4 Neon',
    breedId: 'siamese',
    breedDisplayName: '暹罗猫',
    color: { primary: '#5B9BD5', secondary: '#D6E9F8' },
    mentionPatterns: ['@gemini-neon', '@奶盖'],
    clientId: 'google',
    carrier: 'cli',
    defaultModel: 'gemini-4-neon-high',
    avatar: '/avatars/neon.png',
    roleDescription: '做讲究审美的前端，也写代码、审代码',
    personality: 'bright',
    roster: { family: 'siamese', roles: ['designer'], lead: false, available: true, evaluation: '' },
  },
  {
    id: 'kimi31-pro',
    displayName: '梵花猫 Kimi K3.1 Pro',
    nickname: '墨墨',
    variantLabel: 'K3.1 Pro',
    breedId: 'turkish-van',
    breedDisplayName: '梵花猫',
    color: { primary: '#D97706', secondary: '#FEF3C7' },
    mentionPatterns: ['@kimi31-pro', '@墨墨'],
    clientId: 'kimi',
    carrier: 'cli',
    defaultModel: 'kimi-code/k3.1-pro',
    avatar: '/avatars/kimi.png',
    roleDescription: '接入排障、常规开发审码',
    personality: 'calm',
    roster: { family: 'turkish-van', roles: ['coder'], lead: false, available: true, evaluation: '' },
  },
];

vi.mock('@/hooks/useCatData', () => ({
  useCatData: () => ({
    cats: RICH_ROSTER,
    isLoading: false,
    getCatById: (id: string) => RICH_ROSTER.find((c) => c.id === id),
    getCatsByBreed: () => new Map(),
  }),
}));

let container: HTMLDivElement;
let root: Root;

beforeAll(() => {
  (globalThis as { React?: typeof React }).React = React;
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
});
afterAll(() => {
  delete (globalThis as { React?: typeof React }).React;
  delete (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT;
});

beforeEach(() => {
  container = document.createElement('div');
  document.body.appendChild(container);
  root = createRoot(container);
  useChatStore.setState({
    currentThreadId: 'thread_test_picker',
    messages: [
      { id: 'm1', role: 'assistant', catId: 'opus55', content: 'hi', timestamp: 1000 } as never,
      { id: 'm2', role: 'assistant', catId: 'gemini-neon', content: 'hello', timestamp: 2000 } as never,
    ],
  });
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
  vi.restoreAllMocks();
});

function renderInput() {
  act(() => {
    root.render(
      React.createElement(ChatInput, { onSend: vi.fn(), threadId: 'thread_test_picker', presentation: 'v2' }),
    );
  });
}

function getTextarea(): HTMLTextAreaElement {
  return container.querySelector('textarea')!;
}

function typeText(value: string) {
  const ta = getTextarea();
  act(() => {
    const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value')!.set!;
    setter.call(ta, value);
    ta.selectionStart = value.length;
    ta.selectionEnd = value.length;
    ta.dispatchEvent(new Event('change', { bubbles: true }));
  });
}

function pressKey(key: string) {
  const ta = getTextarea();
  act(() => {
    ta.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true }));
  });
}

describe('ChatInput redesigned @mention picker UI (A matrix + D search)', () => {
  it('renders family matrix with pinned in-thread bar and active nameplate on bare "@"', () => {
    renderInput();
    typeText('@');

    const menu = container.querySelector('[data-testid="chat-mention-menu"]');
    expect(menu).not.toBeNull();
    expect(menu?.getAttribute('data-mode')).toBe('browse');
    expect(menu?.getAttribute('data-layout')).toBe('matrix');

    const inThreadBar = container.querySelector('[data-testid="mention-in-thread-bar"]');
    expect(inThreadBar?.textContent).toContain('奶盖');
    expect(inThreadBar?.textContent).toContain('宪宪');

    // Family labels visible without scrolling
    expect(menu?.textContent).toContain('布偶');
    expect(menu?.textContent).toContain('缅因');
    expect(menu?.textContent).toContain('暹罗');
    expect(menu?.textContent).toContain('其他');

    // Default active nameplate shows most recent in-thread cat (gemini-neon)
    const nameplate = container.querySelector('[data-testid="mention-active-nameplate"]');
    expect(nameplate?.textContent).toContain('奶盖·烁烁');
    expect(nameplate?.textContent).toContain('做讲究审美的前端');
  });

  it('converges to D ranked search on "@ng" and inserts @gemini-neon on Enter', () => {
    renderInput();
    typeText('@ng');

    const menu = container.querySelector('[data-testid="chat-mention-menu"]');
    expect(menu?.getAttribute('data-mode')).toBe('search');
    expect(container.querySelector('[data-testid="mention-in-thread-bar"]')).toBeNull();
    expect(menu?.textContent).toContain('奶盖·烁烁');
    expect(menu?.textContent).toContain('拼音 ng');

    pressKey('Enter');
    expect(getTextarea().value).toBe('@gemini-neon ');
    expect(container.querySelector('[data-testid="chat-mention-menu"]')).toBeNull();
  });

  it('matches numeric model query "@6.2" cleanly without hijacking digits', () => {
    renderInput();
    typeText('@6.2');

    const menu = container.querySelector('[data-testid="chat-mention-menu"]');
    expect(menu?.getAttribute('data-mode')).toBe('search');
    expect(menu?.textContent).toContain('GPT-6.2 Sol');

    pressKey('Enter');
    expect(getTextarea().value).toBe('@codex62-sol ');
  });

  it('navigates across in-thread bar and family rows with ArrowRight / ArrowDown and updates nameplate', () => {
    renderInput();
    typeText('@');

    // Default index 0 = in-thread gemini-neon; ArrowRight -> in-thread opus55
    pressKey('ArrowRight');
    const nameplate = container.querySelector('[data-testid="mention-active-nameplate"]');
    expect(nameplate?.textContent).toContain('总设计、导演');

    // ArrowDown -> family row 0 col 1 = sonnet
    pressKey('ArrowDown');
    expect(nameplate?.textContent).toContain('审码验页');

    pressKey('Enter');
    expect(getTextarea().value).toBe('@sonnet ');
  });

  it('shows cloud provider badge when searching for cloud cat "@gpt-pro"', () => {
    renderInput();
    typeText('@gpt-pro');

    const menu = container.querySelector('[data-testid="chat-mention-menu"]');
    expect(menu?.textContent).toContain('via ChatGPT Pro');
  });
});
