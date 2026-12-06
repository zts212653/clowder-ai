import { createHash } from 'node:crypto';
import {
  type CollectiveV1Artifact,
  type CollectiveV1PreparedSessionReturn,
  collectiveV1ArtifactSchema,
  collectiveV1SessionReturnSchema,
} from '@cat-cafe/shared';
import type { IMessageStore } from '../../../cats/services/stores/ports/MessageStore.js';
import { isThreadMessageVisibleToViewer } from '../../../cats/services/stores/visibility.js';
import { currentPluginOwnerRequestContext } from '../../carrier/plugin-owner-request-context.js';

export interface CollectiveSessionReturnSource {
  getThread(id: string): Promise<{ createdBy: string; deletedAt?: number | null } | null | undefined>;
  getMessage: IMessageStore['getById'];
}

function refuse(code: 'access_denied' | 'invalid_request' | 'unsupported_operation'): never {
  throw Object.assign(new Error(code), { code });
}

function authorizeReturn(pluginInstanceId: string, raw: string | Uint8Array) {
  const owner = currentPluginOwnerRequestContext(pluginInstanceId);
  const identity = owner?.requestIdentity;
  if (
    owner?.operation !== 'write' ||
    identity?.method !== 'POST' ||
    identity.contributionId !== 'collective-v1-return-artifact' ||
    identity.declaredPath !== 'v1/return-artifact' ||
    identity.path !== identity.declaredPath ||
    (typeof raw !== 'string' && !(raw instanceof Uint8Array)) ||
    createHash('sha256').update(raw).digest('hex') !== identity.bodyDigest
  )
    refuse('access_denied');
  return owner;
}

function returnSelection(raw: string | Uint8Array) {
  let value: unknown;
  try {
    value = JSON.parse(typeof raw === 'string' ? raw : Buffer.from(raw).toString('utf8'));
  } catch {
    refuse('invalid_request');
  }
  const result = collectiveV1SessionReturnSchema.safeParse(value);
  return result.success ? result.data : refuse('invalid_request');
}

async function readSelectedBlock(
  source: CollectiveSessionReturnSource,
  userId: string,
  selection: { threadId: string; messageId: string; blockId: string },
): Promise<CollectiveV1Artifact> {
  const message = await source.getMessage(selection.messageId);
  if (
    !message ||
    message.userId !== userId ||
    message.threadId !== selection.threadId ||
    !isThreadMessageVisibleToViewer(message, userId)
  )
    refuse('access_denied');
  const block = message.extra?.rich?.blocks.find((item) => item.id === selection.blockId);
  let artifact: CollectiveV1Artifact;
  if (block?.kind === 'html_widget') {
    artifact = { format: 'html', title: block.title || 'HTML', content: block.html };
  } else if (block?.kind === 'diff') {
    const title = block.filePath.split(/[\\/]/).at(-1) || 'PR Diff';
    artifact = { format: 'pr_diff', title, content: block.diff };
  } else {
    refuse('unsupported_operation');
  }
  const result = collectiveV1ArtifactSchema.safeParse(artifact);
  return result.success ? result.data : refuse('invalid_request');
}

export function createCollectiveSessionReturn(
  source: CollectiveSessionReturnSource,
  pluginInstanceId: string,
  assertCurrent: () => Promise<void>,
) {
  return async (raw: string | Uint8Array): Promise<CollectiveV1PreparedSessionReturn> => {
    const owner = authorizeReturn(pluginInstanceId, raw);
    const selection = returnSelection(raw);
    const { connectionId, sessionId, threadId } = selection;

    await owner.assertCurrent();
    await assertCurrent();
    const thread = await source.getThread(threadId);
    if (!thread || thread.deletedAt || (thread.createdBy !== owner.userId && thread.createdBy !== 'system'))
      refuse('access_denied');

    const artifact =
      'artifact' in selection ? selection.artifact : await readSelectedBlock(source, owner.userId, selection);
    await assertCurrent();
    await owner.assertCurrent();
    return { connectionId, sessionId, artifact: { ...artifact, sourceThreadLabel: '我的 Café' } };
  };
}
