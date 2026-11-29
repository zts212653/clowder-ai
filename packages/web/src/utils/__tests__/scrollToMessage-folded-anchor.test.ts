// @vitest-environment jsdom
import { afterEach, expect, it, vi } from 'vitest';
import {
  captureMessageScrollAnchor,
  captureMessageScrollAnchorForMessage,
  openEnclosingFold,
  restoreMessageScrollAnchor,
  scrollToMessage,
} from '../scrollToMessage';

// 小团团审 #7517 第二至六轮：阅读位置可以停在回执折叠（或其中「更正前」）里的段落上。恢复不开关折叠——开合是
// 主人的（显式跳转会打开）。折叠开着就落到那段；收着时那段量不到，就退回这条消息本身，不用零坐标写滚动位置。
const rect = (top: number, bottom: number) =>
  ({ top, bottom, height: bottom - top, left: 0, right: 100, width: 100, x: 0, y: top, toJSON: () => ({}) }) as DOMRect;
let viewport: HTMLDivElement;
afterEach(() => viewport.remove());

it('a reading position on a paragraph in a receipt fold lands when open, and holds the message when closed', () => {
  viewport = document.createElement('div');
  viewport.innerHTML =
    '<div data-message-viewport-id="reply"><div data-message-id="reply"><details data-memo-fold open><summary>记忆</summary>' +
    '<div data-message-id="receipt"><div data-rich-block-id="card"><p>上次读到的那段</p></div></div></details></div></div>';
  document.body.append(viewport);
  const boundary = viewport.querySelector<HTMLElement>('[data-message-viewport-id]') as HTMLElement;
  const fold = viewport.querySelector('details') as HTMLDetailsElement;
  const paragraph = viewport.querySelector('p') as HTMLElement;
  viewport.getBoundingClientRect = () => rect(0, 100);
  boundary.getBoundingClientRect = () => rect(-100, 200);
  paragraph.getBoundingClientRect = () => (fold.open ? rect(20, 40) : rect(0, 0));
  viewport.scrollTop = 100;
  const saved = captureMessageScrollAnchor(viewport);
  expect(saved?.blockFingerprint).toBe('p:上次读到的那段');
  fold.open = false;
  // closed: the hidden paragraph is not a coordinate; the message boundary holds its place, nothing scrolls or opens
  expect(restoreMessageScrollAnchor(viewport, saved as NonNullable<typeof saved>)).toBe(true);
  expect(viewport.scrollTop).toBe(100);
  expect(fold.open).toBe(false);
  // open again (the owner's or a jump's choice): it lands on the paragraph
  fold.open = true;
  viewport.scrollTop = 0;
  expect(restoreMessageScrollAnchor(viewport, saved as NonNullable<typeof saved>)).toBe(true);
  expect(viewport.scrollTop).toBe(0);
});

// 小团团审 #7517 第三、六轮：回执里「更正前」本身也是折叠，嵌在回执折叠里；只收起内层也藏住了那段。
it('a paragraph hidden by an inner fold is not measured, and no fold is opened', () => {
  viewport = document.createElement('div');
  viewport.innerHTML =
    '<div data-message-viewport-id="reply"><div data-message-id="reply"><details data-memo-fold open><summary>记忆</summary>' +
    '<div data-message-id="receipt"><div data-rich-block-id="card"><details data-old-content open><summary>更正前</summary>' +
    '<p>上次读到的旧内容</p></details></div></div></details></div></div>';
  document.body.append(viewport);
  const boundary = viewport.querySelector<HTMLElement>('[data-message-viewport-id]') as HTMLElement;
  const outer = viewport.querySelector('[data-memo-fold]') as HTMLDetailsElement;
  const inner = viewport.querySelector('[data-old-content]') as HTMLDetailsElement;
  const paragraph = viewport.querySelector('p') as HTMLElement;
  viewport.getBoundingClientRect = () => rect(0, 100);
  boundary.getBoundingClientRect = () => rect(-100, 200);
  paragraph.getBoundingClientRect = () => (outer.open && inner.open ? rect(20, 40) : rect(0, 0));
  viewport.scrollTop = 100;
  const saved = captureMessageScrollAnchor(viewport);
  expect(saved?.blockFingerprint).toBe('p:上次读到的旧内容');
  inner.open = false;
  // only the inner fold closed still hides the paragraph: hold the message, open nothing
  expect(restoreMessageScrollAnchor(viewport, saved as NonNullable<typeof saved>)).toBe(true);
  expect(viewport.scrollTop).toBe(100);
  expect([outer.open, inner.open]).toEqual([true, false]);
});

it('a target in a fold’s own title leaves that fold closed, but opens the folds around it', () => {
  viewport = document.createElement('div');
  viewport.innerHTML =
    '<details data-outer><summary>外</summary><details data-inner><summary><span>里面的标题</span></summary><p>内容</p></details></details>';
  document.body.append(viewport);
  openEnclosingFold(viewport.querySelector('span') as HTMLElement);
  expect((viewport.querySelector('[data-inner]') as HTMLDetailsElement).open).toBe(false);
  expect((viewport.querySelector('[data-outer]') as HTMLDetailsElement).open).toBe(true);
});

// 守望猫 #7523：普通链接跳到收进回复的第二张回执后，前面那张卡数据回来变高，会把它往下挤；跳转记下的位置得是回执
// 自己的，布局校正才会把它对回原处（只对齐外层回复的话，它会漂出视野）。
it('a jump to a receipt inside a reply keeps the receipt itself in place as the cards above it fill in', () => {
  viewport = document.createElement('div');
  viewport.innerHTML =
    '<div data-message-viewport-id="reply"><div data-message-id="reply"><details data-memo-fold><summary>记忆</summary>' +
    '<div data-message-id="m1">卡 1</div><div data-message-id="m2">卡 2</div></details></div></div>';
  document.body.append(viewport);
  viewport.scrollTop = 400;
  viewport.getBoundingClientRect = () => rect(0, 500);
  let grown = 0;
  const boundary = viewport.querySelector<HTMLElement>('[data-message-viewport-id]') as HTMLElement;
  const fold = viewport.querySelector('details') as HTMLDetailsElement;
  const second = viewport.querySelector<HTMLElement>('[data-message-id="m2"]') as HTMLElement;
  boundary.getBoundingClientRect = () => rect(300 - viewport.scrollTop, 1100 + grown - viewport.scrollTop);
  second.getBoundingClientRect = () =>
    fold.open ? rect(580 + grown - viewport.scrollTop, 660 + grown - viewport.scrollTop) : rect(0, 0);
  second.scrollIntoView = vi.fn();
  expect(scrollToMessage('m2', viewport, 'instant', false)).toBe(true);
  const saved = captureMessageScrollAnchorForMessage(viewport, 'm2');
  expect(saved).toEqual({ messageId: 'm2', viewportOffsetPx: 180 });
  // the first card's data arrives and it grows by 200px: the correction puts the second receipt back
  grown = 200;
  expect(restoreMessageScrollAnchor(viewport, saved as NonNullable<typeof saved>)).toBe(true);
  expect(second.getBoundingClientRect().top).toBe(180);
  // closed again by hand: no place to measure, so nothing scrolls
  fold.open = false;
  const before = viewport.scrollTop;
  expect(restoreMessageScrollAnchor(viewport, saved as NonNullable<typeof saved>)).toBe(false);
  expect(viewport.scrollTop).toBe(before);
});
