export interface ChatThreadLinkTarget {
  threadId: string;
  messageId?: string;
  blockId?: string;
}

export function chatThreadMessageActionRef({ threadId, messageId, blockId }: ChatThreadLinkTarget): string | null {
  if (!messageId) return null;
  return `message:${threadId}:${messageId}${blockId ? `#${blockId}` : ''}`;
}

/** App navigation stays separate from filesystem references and producer actions. */
export function resolveChatThreadHref(href: string | undefined): ChatThreadLinkTarget | null {
  const match = href?.match(/^\/thread\/([^/?#]+)(?:\?([^#]*))?$/);
  if (!match) return null;
  let threadId: string;
  try {
    threadId = decodeURIComponent(match[1]);
  } catch {
    return null;
  }
  // Match the existing cold-link route grammar; real IDs include the default lobby and ensured system threads.
  const coordinate = /^[A-Za-z0-9_-]{1,200}$/;
  if (!coordinate.test(threadId)) return null;
  if (match[2] === undefined) return { threadId };
  const query = new URLSearchParams(match[2]);
  const messageId = query.get('message');
  const blockId = query.get('block');
  if (
    !messageId ||
    !coordinate.test(messageId) ||
    query.getAll('message').length !== 1 ||
    query.getAll('block').length > 1 ||
    (blockId !== null && !coordinate.test(blockId)) ||
    [...query.keys()].some((key) => key !== 'message' && key !== 'block')
  )
    return null;
  return { threadId, messageId, ...(blockId === null ? {} : { blockId }) };
}
