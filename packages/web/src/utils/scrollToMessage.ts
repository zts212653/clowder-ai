import { revealFoldedSourceAnchor } from './folded-source-navigation';

export const MOUNT_DEFERRED_MESSAGE_EVENT = 'cat-cafe:mount-deferred-message';
/** A jump opened this fold: its owner draws what it holds now (synchronously), before the jump measures or scrolls. */
export const OPEN_FOLD_FOR_NAVIGATION_EVENT = 'cat-cafe:open-fold-for-navigation';
export const MESSAGE_VIEWPORT_MOUNTED_EVENT = 'cat-cafe:message-viewport-mounted';
const MESSAGE_JUMP_FOCUS_DURATION_MS = 3200;
const messageJumpFocusTimers = new WeakMap<HTMLElement, number>();

export interface MessageScrollAnchor {
  messageId: string;
  viewportOffsetPx: number;
  /** Paragraph/tool header inside a long card; absent for collapsed/deferred cards. */
  blockIndex?: number;
  blockFingerprint?: string;
  blockViewportOffsetPx?: number;
  /** Explicit source card; independent of the first visible text paragraph. */
  richBlockId?: string;
  richBlockViewportOffsetPx?: number;
  /** Existing timeline-owner score bounds history lookup without retaining a body. */
  timelineOrderAt?: number;
}

export type TimelineScrollAnchor = { kind: 'bottom' } | { kind: 'message'; messageAnchor: MessageScrollAnchor };

function messageBoundaries(root: ParentNode): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>('[data-message-viewport-id]')];
}

const READING_BLOCK_SELECTOR = 'p, li, pre, blockquote, h1, h2, h3, h4, h5, h6, [data-reading-disclosure]';

function readingBlocks(boundary: HTMLElement): HTMLElement[] {
  return [...boundary.querySelectorAll<HTMLElement>(READING_BLOCK_SELECTOR)];
}

function readingBlockFingerprint(block: HTMLElement): string | undefined {
  const text = block.textContent?.replace(/\s+/g, ' ').trim().slice(0, 40);
  return text ? `${block.tagName.toLowerCase()}:${text}` : undefined;
}

function resolveReadingBlock(boundary: HTMLElement, anchor: MessageScrollAnchor): HTMLElement | undefined {
  if (anchor.blockIndex === undefined || !anchor.blockFingerprint) return undefined;
  const savedIndex = anchor.blockIndex;
  const blocks = readingBlocks(boundary);
  const indexed = blocks[savedIndex];
  if (indexed && readingBlockFingerprint(indexed) === anchor.blockFingerprint) return indexed;

  let nearest: HTMLElement | undefined;
  let nearestDistance = Number.POSITIVE_INFINITY;
  blocks.forEach((block, index) => {
    if (readingBlockFingerprint(block) !== anchor.blockFingerprint) return;
    const distance = Math.abs(index - savedIndex);
    if (distance < nearestDistance) {
      nearest = block;
      nearestDistance = distance;
    }
  });
  return nearest;
}

function anchorForBoundary(
  container: HTMLElement,
  boundary: HTMLElement,
  preferredBlock?: HTMLElement,
): MessageScrollAnchor | undefined {
  const messageId = boundary.dataset.messageViewportId;
  if (!messageId) return undefined;
  const viewport = container.getBoundingClientRect();
  const blocks = readingBlocks(boundary);
  const block =
    preferredBlock ??
    blocks.find((candidate) => {
      const rect = candidate.getBoundingClientRect();
      return rect.bottom > viewport.top && rect.top < viewport.bottom;
    });
  const blockIndex = block ? blocks.indexOf(block) : -1;
  const blockFingerprint = block ? readingBlockFingerprint(block) : undefined;
  return {
    messageId,
    viewportOffsetPx: boundary.getBoundingClientRect().top - viewport.top,
    ...(block && blockIndex >= 0 && blockFingerprint
      ? { blockIndex, blockFingerprint, blockViewportOffsetPx: block.getBoundingClientRect().top - viewport.top }
      : {}),
  };
}

/** Project the top visible message into stable identity + viewport-relative geometry. */
export function captureMessageScrollAnchor(container: HTMLElement): MessageScrollAnchor | undefined {
  const viewport = container.getBoundingClientRect();
  const boundary = messageBoundaries(container).find((candidate) => {
    const rect = candidate.getBoundingClientRect();
    return rect.bottom > viewport.top && rect.top < viewport.bottom;
  });
  return boundary ? anchorForBoundary(container, boundary) : undefined;
}

/** A deliberate disclosure click makes the clicked control the reading focus before layout changes. */
export function captureMessageScrollAnchorForElement(
  container: HTMLElement,
  element: HTMLElement,
): MessageScrollAnchor | undefined {
  const boundary = element.closest<HTMLElement>('[data-message-viewport-id]');
  if (!boundary) return undefined;
  const visible = anchorForBoundary(container, boundary);
  return visible?.blockIndex === undefined
    ? anchorForBoundary(container, boundary, element.closest<HTMLElement>(READING_BLOCK_SELECTOR) ?? element)
    : visible;
}

/** The source locator must follow its card when content earlier in the same message reflows. */
export function captureMessageScrollAnchorForRichBlock(
  container: HTMLElement,
  element: HTMLElement,
): MessageScrollAnchor | undefined {
  if (!container.contains(element)) return;
  const boundary = element.closest<HTMLElement>('[data-message-viewport-id]');
  const messageId = boundary?.dataset.messageViewportId;
  const richBlockId = element.dataset.richBlockId;
  if (!boundary || !messageId || !richBlockId) return;
  const viewportTop = container.getBoundingClientRect().top;
  return {
    messageId,
    viewportOffsetPx: boundary.getBoundingClientRect().top - viewportTop,
    richBlockId,
    richBlockViewportOffsetPx: element.getBoundingClientRect().top - viewportTop,
  };
}

/** Capture one explicit navigation target without substituting another visible row. */
export function captureMessageScrollAnchorForMessage(
  container: HTMLElement,
  messageId: string,
): MessageScrollAnchor | undefined {
  const target = resolveMessageElements([messageId], container)[0];
  if (!target) return undefined;
  const boundary = target.closest<HTMLElement>('[data-message-viewport-id]') ?? target;
  // A message drawn inside another's row (a receipt folded into a reply) keeps its own place: what loads above it in
  // that row (the cards before it filling in) must not carry it away after a jump.
  const own = boundary.dataset.messageViewportId === messageId ? boundary : target;
  return {
    messageId,
    viewportOffsetPx: own.getBoundingClientRect().top - container.getBoundingClientRect().top,
  };
}

/** Mount deferred targets synchronously, then return their real message nodes in DOM order. */
export function resolveMessageElements(messageIds: Iterable<string>, root: ParentNode = document): HTMLElement[] {
  if (typeof document === 'undefined') return [];
  const targetIds = new Set(messageIds);
  if (targetIds.size === 0) return [];

  const mountedIds = new Set(
    [...root.querySelectorAll<HTMLElement>('[data-message-id]')]
      .map((candidate) => candidate.dataset.messageId)
      .filter((messageId): messageId is string => Boolean(messageId)),
  );
  const deferredIds = new Set([...targetIds].filter((messageId) => !mountedIds.has(messageId)));
  if (deferredIds.size > 0) {
    for (const placeholder of root.querySelectorAll<HTMLElement>('[data-deferred-message-id]')) {
      // A row also stands for the messages folded into it (memory receipts), listed as aliases.
      const ids = [
        placeholder.dataset.deferredMessageId,
        ...(placeholder.dataset.deferredMessageAliases?.split(' ') ?? []),
      ];
      if (ids.some((messageId) => messageId && deferredIds.has(messageId))) {
        placeholder.dispatchEvent(new Event(MOUNT_DEFERRED_MESSAGE_EVENT));
      }
    }
  }

  return [...root.querySelectorAll<HTMLElement>('[data-message-id]')].filter((candidate) => {
    const messageId = candidate.dataset.messageId;
    return messageId ? targetIds.has(messageId) : false;
  });
}

/** The existing scroll writer accepts the browser's one-pixel quantization; confirmation uses the same contract. */
export function matchesMessageScrollAnchor(container: HTMLElement, anchor: MessageScrollAnchor): boolean {
  const target = resolveReadingAnchor(container, anchor);
  return (
    target !== undefined &&
    Math.abs(target.node.getBoundingClientRect().top - container.getBoundingClientRect().top - target.offset) <= 1
  );
}

/**
 * A card by its block id, looked up in the whole row that draws the message: receipts folded in place draw several
 * messages in one row, and a card position names the row (captureMessageScrollAnchorForRichBlock), not the receipt.
 */
export function cardInRow(message: HTMLElement, blockId: string): HTMLElement | undefined {
  const row = message.closest<HTMLElement>('[data-message-viewport-id]') ?? message;
  return [...row.querySelectorAll<HTMLElement>('[data-rich-block-id]')].find(
    (candidate) => candidate.dataset.richBlockId === blockId,
  );
}

/**
 * A message, card or paragraph folded into a reply (memory receipts) can sit inside closed <details>, one inside
 * another (a receipt's own "before the correction" section): open every one around it before anything is measured or
 * scrolled, so the target has a size to land on.
 */
export function openEnclosingFold(node: Element): void {
  for (const fold of foldsHiding(node)) {
    fold.open = true;
    fold.dispatchEvent(new Event(OPEN_FOLD_FOR_NAVIGATION_EVENT));
  }
}

/** The closed <details> around a node that hide it (a node in a fold's own <summary> shows while it is closed). */
function foldsHiding(node: Element): HTMLDetailsElement[] {
  const hiding: HTMLDetailsElement[] = [];
  for (let fold = node.parentElement?.closest('details'); fold; fold = fold.parentElement?.closest('details'))
    if (!fold.open && !fold.querySelector(':scope > summary')?.contains(node)) hiding.push(fold);
  return hiding;
}

/**
 * Both restoration and its receipt must measure the same surviving paragraph or message boundary. Restoring never
 * opens or closes a fold: whether a fold is open is the owner's (explicit jumps open it). A card or paragraph a closed
 * fold hides has no size to measure, so a card does not resolve and a paragraph gives way to its message boundary.
 */
function resolveReadingAnchor(container: HTMLElement, anchor: MessageScrollAnchor) {
  const target = resolveMessageElements([anchor.messageId], container)[0];
  if (!target) return;
  if (anchor.richBlockId !== undefined) {
    const node = cardInRow(target, anchor.richBlockId);
    if (!node || node.getBoundingClientRect().height <= 0 || anchor.richBlockViewportOffsetPx === undefined) return;
    return { node, offset: anchor.richBlockViewportOffsetPx };
  }
  const boundary = target.closest<HTMLElement>('[data-message-viewport-id]') ?? target;
  // Saved at its own place (captureMessageScrollAnchorForMessage); while a closed fold hides it there is no place.
  if (boundary !== target && boundary.dataset.messageViewportId !== anchor.messageId && anchor.blockIndex === undefined)
    return foldsHiding(target).length > 0 ? undefined : { node: target, offset: anchor.viewportOffsetPx };
  const found = resolveReadingBlock(boundary, anchor);
  const block = found && foldsHiding(found).length === 0 ? found : undefined;
  return {
    node: block ?? boundary,
    offset: block ? (anchor.blockViewportOffsetPx ?? anchor.viewportOffsetPx) : anchor.viewportOffsetPx,
  };
}

/** Reapply a saved message anchor after placeholder or content geometry changes. */
export function restoreMessageScrollAnchor(container: HTMLElement, anchor: MessageScrollAnchor): boolean {
  const target = resolveReadingAnchor(container, anchor);
  if (!target) return false;
  const anchorNode = target.node;
  const desiredOffset = target.offset;
  const currentOffset = anchorNode.getBoundingClientRect().top - container.getBoundingClientRect().top;
  const targetTop = Math.max(0, container.scrollTop + currentOffset - desiredOffset);
  // Even an unchanged scrollTop assignment can cancel an ongoing native
  // keyboard/wheel animation. An aligned anchor needs no new scroll operation.
  if (Math.abs(container.scrollTop - targetTop) > 1) container.scrollTop = targetTop;
  // A mounted row can still sit behind a temporarily short layout. Do not
  // declare restoration complete when the browser clamps the requested offset.
  const restoredOffset = anchorNode.getBoundingClientRect().top - container.getBoundingClientRect().top;
  return Math.abs(container.scrollTop - targetTop) <= 1 && Math.abs(restoredOffset - desiredOffset) <= 1;
}

/** Start one complete message-jump interval, scoped to this exact activation. */
export function highlightMessage(messageId: string, root: ParentNode = document): (() => void) | undefined {
  const el = resolveMessageElements([messageId], root)[0];
  return el ? markMessageJumpTarget(el) : undefined;
}

/** Restore the user's viewing intent after the same messages change timeline order. */
export function restoreTimelineScrollAnchor(container: HTMLElement, anchor: TimelineScrollAnchor): boolean {
  if (anchor.kind === 'bottom') {
    container.scrollTop = Math.max(0, container.scrollHeight - container.clientHeight);
    return true;
  }
  return restoreMessageScrollAnchor(container, anchor.messageAnchor);
}

/** Give every message-navigation path the same temporary, presentation-only target marker. */
export function markMessageJumpTarget(node: HTMLElement): () => void {
  const existingTimer = messageJumpFocusTimers.get(node);
  if (existingTimer !== undefined) window.clearTimeout(existingTimer);

  node.dataset.messageJumpFocus = 'true';
  const timer = window.setTimeout(() => {
    delete node.dataset.messageJumpFocus;
    messageJumpFocusTimers.delete(node);
  }, MESSAGE_JUMP_FOCUS_DURATION_MS);
  messageJumpFocusTimers.set(node, timer);
  return () => {
    if (messageJumpFocusTimers.get(node) !== timer) return;
    window.clearTimeout(timer);
    messageJumpFocusTimers.delete(node);
    delete node.dataset.messageJumpFocus;
  };
}

/**
 * Scroll to a message by ID with smooth animation and temporary highlight.
 * Returns true when the target element was found (so callers can retry on a
 * raf loop until the message DOM has rendered after a thread switch).
 */
export function scrollToMessage(
  messageId: string,
  root: ParentNode = document,
  behavior: ScrollBehavior = 'smooth',
  highlight = true,
): boolean {
  const el = resolveMessageElements([messageId], root)[0];
  if (!el) return false;

  revealFoldedSourceAnchor(el);
  openEnclosingFold(el);
  // The owner passes its reading viewport. Default-document callers use the
  // nearest scrolling ancestor, so a tall reply never hides its author header.
  let viewport = root instanceof HTMLElement ? root : el.parentElement;
  while (viewport && !(root instanceof HTMLElement) && !/(auto|scroll)/.test(getComputedStyle(viewport).overflowY))
    viewport = viewport.parentElement;
  const viewportHeight = viewport?.clientHeight ?? document.documentElement.clientHeight;
  const block = el.getBoundingClientRect().height > viewportHeight && viewportHeight > 0 ? 'start' : 'center';
  el.scrollIntoView({ behavior, block });

  if (highlight) markMessageJumpTarget(el);
  return true;
}
