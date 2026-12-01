import type { SaveWorkTopicDeliveryInput } from '@cat-cafe/shared';
import { request, write } from './owner-api';
import type { WorkTopicActionResult } from './work-topic-models';
import { workTopicErrorResult } from './work-topic-models';

type ActionArgs = Record<string, unknown>;

const arg = (args: ActionArgs, key: string): string | undefined => {
  const value = args[key];
  return typeof value === 'string' && value.length > 0 ? value : undefined;
};

const bool = (args: ActionArgs, key: string): boolean | undefined =>
  typeof args[key] === 'boolean' ? (args[key] as boolean) : undefined;

export interface WorkTopicActionContext {
  readonly activeTopicId: string | null;
  readonly loadList: () => Promise<void>;
  readonly loadDetail: (topicId: string | null) => Promise<void>;
  readonly refresh: () => Promise<void>;
}

const MISSING_TOPIC: WorkTopicActionResult = { ok: false, message: '缺少主题 ID' };
const MISSING_THREAD: WorkTopicActionResult = { ok: false, message: '缺少主题或会话 ID' };
const MISSING_BINDING: WorkTopicActionResult = { ok: false, message: '缺少主题或目录绑定 ID' };

const topicPath = (topicId: string): string => `/api/work-topics/${encodeURIComponent(topicId)}`;

function retryableFailure(error: unknown, args: ActionArgs): WorkTopicActionResult {
  const result = workTopicErrorResult(error);
  const status = (error as { status?: number } | null)?.status;
  return status === undefined || status >= 500 ? { ...result, retry: args } : result;
}

async function createTopic(args: ActionArgs, ctx: WorkTopicActionContext): Promise<WorkTopicActionResult> {
  const title = arg(args, 'title');
  if (!title) return { ok: false, message: '缺少主题名称' };
  // The Host answers POST /api/work-topics with the WorkTopic itself.
  const created = await write<{ id?: string; topic?: { id?: string } }>('/api/work-topics', {
    title,
    ...(arg(args, 'objective') ? { objective: arg(args, 'objective') } : {}),
  });
  await ctx.loadList();
  const newId = created?.id ?? created?.topic?.id;
  if (newId) await ctx.loadDetail(newId);
  return { ok: true, ...(newId ? { details: { topicId: newId } } : {}) };
}

async function updateTopic(
  args: ActionArgs,
  topicId: string | null,
  ctx: WorkTopicActionContext,
): Promise<WorkTopicActionResult> {
  if (!topicId) return MISSING_TOPIC;
  await write(
    topicPath(topicId),
    {
      ...(arg(args, 'title') !== undefined ? { title: arg(args, 'title') } : {}),
      ...(arg(args, 'objective') !== undefined ? { objective: arg(args, 'objective') } : {}),
    },
    'PATCH',
  );
  await ctx.refresh();
  return { ok: true };
}

async function setStatus(
  status: 'active' | 'archived',
  topicId: string | null,
  ctx: WorkTopicActionContext,
): Promise<WorkTopicActionResult> {
  if (!topicId) return MISSING_TOPIC;
  await write(topicPath(topicId), { status }, 'PATCH');
  await ctx.refresh();
  return { ok: true };
}

async function bindDirectory(
  args: ActionArgs,
  topicId: string | null,
  ctx: WorkTopicActionContext,
): Promise<WorkTopicActionResult> {
  if (!topicId) return MISSING_TOPIC;
  const path = arg(args, 'path');
  if (!path) return { ok: false, message: '缺少目录路径' };
  const probe = await write(`${topicPath(topicId)}/directories`, {
    path,
    ...(arg(args, 'label') ? { label: arg(args, 'label') } : {}),
    ...(arg(args, 'subPath') ? { subPath: arg(args, 'subPath') } : {}),
  });
  await ctx.refresh();
  return { ok: true, ...(probe ? { details: probe as Record<string, unknown> } : {}) };
}

async function reconnectDirectory(
  args: ActionArgs,
  topicId: string | null,
  ctx: WorkTopicActionContext,
): Promise<WorkTopicActionResult> {
  const bindingId = arg(args, 'bindingId');
  if (!topicId || !bindingId) return MISSING_BINDING;
  await write(
    `${topicPath(topicId)}/directories/${encodeURIComponent(bindingId)}`,
    {
      ...(arg(args, 'path') !== undefined ? { path: arg(args, 'path') } : {}),
      ...(arg(args, 'label') !== undefined ? { label: arg(args, 'label') } : {}),
      subPath: args.subPath === null ? null : arg(args, 'subPath'),
    },
    'PATCH',
  );
  await ctx.refresh();
  return { ok: true };
}

async function unbindDirectory(
  args: ActionArgs,
  topicId: string | null,
  ctx: WorkTopicActionContext,
): Promise<WorkTopicActionResult> {
  const bindingId = arg(args, 'bindingId');
  if (!topicId || !bindingId) return MISSING_BINDING;
  await request(`${topicPath(topicId)}/directories/${encodeURIComponent(bindingId)}`, { method: 'DELETE' });
  await ctx.refresh();
  return { ok: true };
}

async function setDefaultDirectory(
  args: ActionArgs,
  topicId: string | null,
  ctx: WorkTopicActionContext,
): Promise<WorkTopicActionResult> {
  if (!topicId) return MISSING_TOPIC;
  await write(topicPath(topicId), { defaultBindingId: arg(args, 'bindingId') ?? null }, 'PATCH');
  await ctx.refresh();
  return { ok: true };
}

async function createThread(
  args: ActionArgs,
  topicId: string | null,
  ctx: WorkTopicActionContext,
): Promise<WorkTopicActionResult> {
  if (!topicId) return MISSING_TOPIC;
  const payload = {
    workTopicId: topicId,
    directoryBindingId: arg(args, 'directoryBindingId'),
    title: arg(args, 'title'),
    idempotencyKey: arg(args, 'idempotencyKey') ?? crypto.randomUUID(),
  };
  try {
    const thread = await write<{ id: string; projectPath: string }>('/api/threads', payload);
    await ctx.refresh();
    return { ok: true, details: { threadId: thread.id, projectPath: thread.projectPath } };
  } catch (error) {
    const failure = retryableFailure(error, payload);
    if (failure.code === 'DIRECTORY_UNAVAILABLE' || failure.code === 'DEFAULT_DIRECTORY_UNAVAILABLE') {
      await ctx.refresh();
    }
    return failure;
  }
}

async function attachThread(
  args: ActionArgs,
  topicId: string | null,
  ctx: WorkTopicActionContext,
): Promise<WorkTopicActionResult> {
  const threadId = arg(args, 'threadId');
  if (!topicId || !threadId) return MISSING_THREAD;
  await write(`${topicPath(topicId)}/threads`, {
    threadId,
    ...(bool(args, 'confirmTransfer') ? { confirmTransfer: true } : {}),
  });
  await ctx.refresh();
  return { ok: true };
}

async function detachThread(
  args: ActionArgs,
  topicId: string | null,
  ctx: WorkTopicActionContext,
): Promise<WorkTopicActionResult> {
  const threadId = arg(args, 'threadId');
  if (!topicId || !threadId) return MISSING_THREAD;
  await request(`${topicPath(topicId)}/threads/${encodeURIComponent(threadId)}`, { method: 'DELETE' });
  await ctx.refresh();
  return { ok: true };
}

async function createFromGroup(args: ActionArgs, ctx: WorkTopicActionContext): Promise<WorkTopicActionResult> {
  const groupId = arg(args, 'groupId');
  const title = arg(args, 'title');
  if (!groupId || !title) return { ok: false, message: '缺少分组或主题名称' };
  const result = await write<{ topic?: { id?: string } | null }>('/api/work-topics/from-attention-group', {
    groupId,
    title,
    ...(arg(args, 'objective') ? { objective: arg(args, 'objective') } : {}),
    ...(bool(args, 'dryRun') ? { dryRun: true } : {}),
  });
  if (bool(args, 'dryRun')) return { ok: true, details: (result ?? {}) as Record<string, unknown> };
  await ctx.loadList();
  const newId = result?.topic?.id;
  if (newId) await ctx.loadDetail(newId);
  return { ok: true, ...(newId ? { details: { topicId: newId } } : {}) };
}

async function saveDelivery(args: ActionArgs, topicId: string | null): Promise<WorkTopicActionResult> {
  if (!topicId) return MISSING_TOPIC;
  const writtenTarget = args.writtenTarget as SaveWorkTopicDeliveryInput['writtenTarget'];
  const payload = {
    contentBase64: writtenTarget === undefined ? arg(args, 'contentBase64') : undefined,
    relativePath: writtenTarget === undefined ? arg(args, 'relativePath') : undefined,
    writtenTarget,
    sourceWorkContentRef: arg(args, 'sourceWorkContentRef'),
    sourceThreadId: arg(args, 'sourceThreadId'),
    sourceMessageId: arg(args, 'sourceMessageId'),
    title: arg(args, 'title'),
    mime: arg(args, 'mime'),
    idempotencyKey: arg(args, 'idempotencyKey') ?? crypto.randomUUID(),
  } satisfies SaveWorkTopicDeliveryInput;
  try {
    const delivery = await write(`${topicPath(topicId)}/deliveries`, payload);
    return { ok: true, details: delivery };
  } catch (error) {
    const retry = { ...payload, workTopicId: topicId };
    const result = retryableFailure(error, retry);
    const receipt = result.details?.writtenTarget;
    if (result.code === 'DELIVERY_REGISTRATION_PENDING' && receipt) {
      return {
        ...result,
        retry: { ...retry, contentBase64: undefined, relativePath: undefined, writtenTarget: receipt },
      };
    }
    return result;
  }
}

/** One dispatch table keeps the hook thin while each action stays reviewable. */
export async function runWorkTopicAction(
  name: string,
  args: ActionArgs,
  ctx: WorkTopicActionContext,
): Promise<WorkTopicActionResult> {
  const topicId = arg(args, 'workTopicId') ?? arg(args, 'topicId') ?? ctx.activeTopicId;
  try {
    switch (name) {
      case 'wtRead':
        await ctx.refresh();
        return { ok: true };
      case 'wtCreate':
        return await createTopic(args, ctx);
      case 'wtUpdate':
        return await updateTopic(args, topicId, ctx);
      case 'wtArchive':
        return await setStatus('archived', topicId, ctx);
      case 'wtRestore':
        return await setStatus('active', topicId, ctx);
      case 'wtBindDir':
        return await bindDirectory(args, topicId, ctx);
      case 'wtReconnectDir':
        return await reconnectDirectory(args, topicId, ctx);
      case 'wtUnbindDir':
        return await unbindDirectory(args, topicId, ctx);
      case 'wtSetDefaultDir':
        return await setDefaultDirectory(args, topicId, ctx);
      case 'wtCreateThread':
        return await createThread(args, topicId, ctx);
      case 'wtAttachThread':
        return await attachThread(args, topicId, ctx);
      case 'wtDetachThread':
        return await detachThread(args, topicId, ctx);
      case 'wtCreateFromGroup':
        return await createFromGroup(args, ctx);
      case 'wtSaveDelivery':
        return await saveDelivery(args, topicId);
      default:
        return { ok: false, message: `未知的工作主题动作: ${name}` };
    }
  } catch (error) {
    return workTopicErrorResult(error);
  }
}
