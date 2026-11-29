import { flushComposerDraft } from '@/components/composer-draft-flush-registry';
import type { ComposerDraftInsert, OwnerComposerDraft, TrueRecallResponse } from '@/stores/chat-types';
import { apiFetch } from '@/utils/api-client';

export class TrueRecallRequestError extends Error {
  readonly status: number;
  readonly code?: string;
  readonly actualRevision?: number;

  constructor(status: number, body: Record<string, unknown>) {
    super(typeof body.error === 'string' ? body.error : '撤回并重新编辑失败，请重试');
    this.name = 'TrueRecallRequestError';
    this.status = status;
    this.code = typeof body.code === 'string' ? body.code : undefined;
    this.actualRevision = typeof body.actualRevision === 'number' ? body.actualRevision : undefined;
  }
}

export async function loadOwnerComposerDraft(
  threadId: string,
  signal?: AbortSignal,
): Promise<{ draft: OwnerComposerDraft | null; revision: number }> {
  const response = await apiFetch(
    `/api/threads/${threadId}/composer-draft`,
    signal ? { signal, method: 'GET' } : undefined,
  );
  const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok) throw new TrueRecallRequestError(response.status, body);
  return body as unknown as { draft: OwnerComposerDraft | null; revision: number };
}

export function hasComposerDraftContent(draft: OwnerComposerDraft | null): boolean {
  return Boolean(draft && (draft.text.trim() || draft.contentBlocks?.length || draft.replyTo));
}

type RecallInput = { threadId: string; messageId: string } & (
  | { confirmAppend: (draft: OwnerComposerDraft) => boolean }
  | { useLocalDraft: true }
);

interface InFlightRecall {
  messageId: string;
  request: Promise<TrueRecallResponse | null>;
}

const inFlightRecall = new Map<string, InFlightRecall>();

async function executeTrueRecall(input: RecallInput): Promise<TrueRecallResponse | null> {
  // PDL confirms against its local editor before calling. Classic flushes and confirms the server draft here.
  const clientSnapshot = 'confirmAppend' in input ? await flushComposerDraft(input.threadId) : undefined;
  const { draft, revision } = await loadOwnerComposerDraft(input.threadId);
  let merge: 'append' | 'replace' = 'replace';
  if ('confirmAppend' in input && draft && hasComposerDraftContent(draft)) {
    if (!input.confirmAppend(draft)) return null;
    merge = 'append';
  }
  const response = await apiFetch(`/api/messages/${input.messageId}/recall`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ threadId: input.threadId, expectedDraftRevision: revision, merge }),
  });
  const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  if (!response.ok) throw new TrueRecallRequestError(response.status, body);
  return { ...(body as unknown as TrueRecallResponse), ...(clientSnapshot ? { clientSnapshot } : {}) };
}

export async function requestTrueRecall(input: RecallInput): Promise<TrueRecallResponse | null> {
  // Every recall moves the same draft slot's revision. Serialize the whole
  // thread, not only duplicate controls for one source message.
  const key = input.threadId;
  const existing = inFlightRecall.get(key);
  if (existing) {
    await existing.request.catch(() => null);
    if (existing.messageId === input.messageId) return null;
    return requestTrueRecall(input);
  }
  const request = executeTrueRecall(input);
  const active = { messageId: input.messageId, request };
  inFlightRecall.set(key, active);
  try {
    return await request;
  } finally {
    if (inFlightRecall.get(key) === active) inFlightRecall.delete(key);
  }
}

export function composerInsertFromRecall(
  result: TrueRecallResponse,
  draftOwner: 'server' | 'local' = 'server',
): ComposerDraftInsert | null {
  const draft = result.draft;
  if (!draft) return null;
  const imageUrls = (draft.contentBlocks ?? []).flatMap((block) =>
    block.type === 'image' && block.url ? [block.url] : [],
  );
  const contextAttachments = (draft.contentBlocks ?? [])
    .filter((block) => block.type === 'context_attachment')
    .map((block) => block.attachment);
  const preservedBlocks = (draft.contentBlocks ?? []).filter(
    (block) => block.type !== 'image' && block.type !== 'context_attachment',
  );
  const insert: ComposerDraftInsert = {
    threadId: draft.threadId,
    text: draft.text,
    ...(imageUrls.length > 0 ? { imageUrls } : {}),
    ...(contextAttachments.length > 0 ? { contextAttachments } : {}),
    ...(draft.replyTo ? { replyToId: draft.replyTo } : {}),
  };
  if (draftOwner === 'local') {
    return preservedBlocks.length > 0 ? { ...insert, preservedBlocks } : insert;
  }
  return {
    ...insert,
    authoritative: true,
    serverRevision: draft.revision,
    preservedBlocks,
    ...(result.clientSnapshot ? { clientSnapshot: result.clientSnapshot } : {}),
    ...(result.insertedRange ? { selectionRange: result.insertedRange } : {}),
  };
}
