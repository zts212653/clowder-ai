import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readdir, readFile, stat } from 'node:fs/promises';
import { basename, dirname } from 'node:path';
import type {
  WorkTopic,
  WorkTopicDelivery,
  WorkTopicDeliveryResponse,
  WorkTopicFileEntry,
  WorkTopicFilesResponse,
  WorkTopicWrittenTarget,
} from '@cat-cafe/shared';
import { WORK_TOPIC_DELIVERY_TITLE_MAX, WORK_TOPIC_ERROR_CODES } from '@cat-cafe/shared';
import { serializeWorkspaceMutation } from '../workspace/workspace-mutation-lock.js';
import { isDenylisted, resolveTopicPrivateFilesystemPath } from '../workspace/workspace-security.js';
import type { IWorkTopicStore } from './store/WorkTopicStore.js';
import { WorkTopicError } from './work-topic-errors.js';
import type { WorkTopicService } from './work-topic-service.js';

export interface SaveDeliveryInput {
  readonly contentBase64?: string;
  readonly relativePath?: string;
  readonly writtenTarget?: WorkTopicWrittenTarget;
  readonly idempotencyKey?: string;
  readonly title?: string;
  readonly mime?: string;
  readonly sourceThreadId?: string;
  readonly sourceMessageId?: string;
  readonly sourceWorkContentRef?: string;
  /** Resolved from the source work when the caller only names the contentRef. */
  readonly sourceWorkOwnerRevision?: number;
}

export interface TopicFileServiceDeps {
  readonly store: IWorkTopicStore;
  readonly service: WorkTopicService;
  readonly now?: () => number;
  readonly idFactory?: (prefix: string) => string;
}

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

/** `files/report.html` -> `files/report-2.html`; the original file is never overwritten. */
export function suggestNonConflictingName(relativePath: string, index = 2): string {
  const slash = Math.max(relativePath.lastIndexOf('/'), relativePath.lastIndexOf('\\'));
  const dot = relativePath.lastIndexOf('.');
  return dot > slash ? `${relativePath.slice(0, dot)}-${index}${relativePath.slice(dot)}` : `${relativePath}-${index}`;
}

/**
 * Topic-private file service.
 *
 * Every path first passes the owner check, then the existing F063 filesystem
 * guard (`resolveTopicPrivateFilesystemPath`: traversal, symlink escape, denylist).
 * Writes share the process-wide workspace mutation lock. Nothing here registers
 * a linked root or exposes the directory outside the topic API.
 */
export class TopicFileService {
  private readonly store: IWorkTopicStore;
  private readonly service: WorkTopicService;
  private readonly now: () => number;
  private readonly idFactory: (prefix: string) => string;

  constructor(deps: TopicFileServiceDeps) {
    this.store = deps.store;
    this.service = deps.service;
    this.now = deps.now ?? (() => Date.now());
    this.idFactory = deps.idFactory ?? ((prefix) => `${prefix}_${randomUUID()}`);
  }

  /** Owner check + lazy topic directory. Archived topics stay readable. */
  async resolveTopicRoot(userId: string, topicId: string): Promise<{ topic: WorkTopic; root: string }> {
    const topic = await this.service.requireTopic(userId, topicId, { allowArchived: true });
    const ensured = await this.service.ensureTopicDirectory(topic);
    return { topic: ensured.topic, root: ensured.spec.canonicalPath };
  }

  /** Explicit delivery ledger in reverse chronological order (owner already checked by the route). */
  async listDeliveries(topicId: string): Promise<WorkTopicDelivery[]> {
    return this.store.listDeliveries(topicId);
  }

  async listFiles(userId: string, topicId: string, relativePath?: string): Promise<WorkTopicFilesResponse> {
    const { root } = await this.resolveTopicRoot(userId, topicId);
    const requested = relativePath?.trim() ?? '';
    const target = await resolveTopicPrivateFilesystemPath(root, requested.length > 0 ? requested : '.');
    const entries = await readdir(target, { withFileTypes: true });
    const files: WorkTopicFileEntry[] = [];
    for (const entry of entries) {
      if (isDenylisted(entry.name)) continue;
      const absolute = await resolveTopicPrivateFilesystemPath(target, entry.name);
      const info = await stat(absolute).catch(() => null);
      if (!info) continue;
      files.push({
        name: entry.name,
        relativePath: requested.length > 0 ? `${requested.replace(/[\\/]+$/, '')}/${entry.name}` : entry.name,
        kind: info.isDirectory() ? 'directory' : 'file',
        size: info.isDirectory() ? 0 : info.size,
        modifiedAt: info.mtimeMs,
      });
    }
    files.sort((left, right) =>
      left.kind === right.kind ? left.name.localeCompare(right.name) : left.kind === 'directory' ? -1 : 1,
    );
    return { entries: files };
  }

  /** Returns the guarded absolute path; the route streams it (never a client-provided path). */
  async resolveFile(userId: string, topicId: string, relativePath: string): Promise<{ path: string; size: number }> {
    const { root } = await this.resolveTopicRoot(userId, topicId);
    const target = await resolveTopicPrivateFilesystemPath(root, relativePath);
    const info = await stat(target);
    if (!info.isFile()) throw new WorkTopicError(WORK_TOPIC_ERROR_CODES.INVALID_PATH, 'Not a file');
    return { path: target, size: info.size };
  }

  /**
   * Two-phase "save to work topic":
   * phase 1 writes the file with `wx` (never overwriting), phase 2 appends the
   * delivery ledger. A ledger failure returns the written receipt so the retry
   * only appends the ledger instead of writing a second file.
   */
  async saveDelivery(
    userId: string,
    topicId: string,
    input: SaveDeliveryInput,
    savedBy?: { kind: 'human' | 'cat'; actorId: string },
  ): Promise<WorkTopicDeliveryResponse> {
    // Writing is a mutation: an archived topic stays readable but must not accept
    // new deliveries until it is restored.
    const activeTopic = await this.service.requireTopic(userId, topicId);
    const { topic, root } = await this.resolveTopicRoot(userId, activeTopic.id);
    if (input.idempotencyKey) {
      const existing = await this.store.getDeliveryByIdempotencyKey(topic.id, input.idempotencyKey);
      if (existing) return { delivery: existing, replayed: true };
    }
    if (input.writtenTarget) {
      return this.registerDelivery(userId, topic, root, input, input.writtenTarget, savedBy);
    }

    const relativePath = input.relativePath;
    if (!relativePath || input.contentBase64 === undefined) {
      throw new WorkTopicError(WORK_TOPIC_ERROR_CODES.INVALID_PATH, 'relativePath and content are required');
    }
    const target = await resolveTopicPrivateFilesystemPath(root, relativePath);
    const bytes = Buffer.from(input.contentBase64, 'base64');
    const written = await serializeWorkspaceMutation(async () => {
      if (await exists(target)) {
        throw new WorkTopicError(WORK_TOPIC_ERROR_CODES.FILE_EXISTS, 'File already exists', {
          suggestedRelativePath: await this.suggestName(root, relativePath),
        });
      }
      await mkdir(dirname(target), { recursive: true });
      const handle = await open(target, 'wx');
      try {
        await handle.writeFile(bytes);
      } finally {
        await handle.close();
      }
      return { sha256: createHash('sha256').update(bytes).digest('hex'), size: bytes.byteLength };
    });
    return this.registerDelivery(userId, topic, root, input, { relativePath, ...written }, savedBy);
  }

  private async suggestName(root: string, relativePath: string): Promise<string> {
    for (let index = 2; index < 100; index += 1) {
      const candidate = suggestNonConflictingName(relativePath, index);
      const absolute = await resolveTopicPrivateFilesystemPath(root, candidate).catch(() => null);
      if (absolute && !(await exists(absolute))) return candidate;
    }
    return suggestNonConflictingName(relativePath, 100);
  }

  private async registerDelivery(
    userId: string,
    topic: WorkTopic,
    root: string,
    input: SaveDeliveryInput,
    writtenTarget: WorkTopicWrittenTarget,
    savedBy?: { kind: 'human' | 'cat'; actorId: string },
  ): Promise<WorkTopicDeliveryResponse> {
    const absolute = await resolveTopicPrivateFilesystemPath(root, writtenTarget.relativePath);
    const info = await stat(absolute).catch(() => null);
    if (!info?.isFile()) {
      throw new WorkTopicError(WORK_TOPIC_ERROR_CODES.INVALID_PATH, 'Written file is no longer available');
    }
    const sha256 = createHash('sha256')
      .update(await readFile(absolute))
      .digest('hex');
    if (sha256 !== writtenTarget.sha256 || info.size !== writtenTarget.size) {
      throw new WorkTopicError(
        WORK_TOPIC_ERROR_CODES.INVALID_PATH,
        'Written file does not match the supplied receipt',
        { relativePath: writtenTarget.relativePath },
      );
    }
    const delivery: WorkTopicDelivery = {
      deliveryId: this.idFactory('wtdel'),
      topicId: topic.id,
      ownerUserId: userId,
      ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
      savedBy: savedBy ?? { kind: 'human', actorId: userId },
      target: { kind: 'topic-file', relativePath: writtenTarget.relativePath, sha256, size: info.size },
      title: (input.title ?? basename(writtenTarget.relativePath)).slice(0, WORK_TOPIC_DELIVERY_TITLE_MAX),
      mime: input.mime ?? 'application/octet-stream',
      ...(input.sourceThreadId ? { sourceThreadId: input.sourceThreadId } : {}),
      ...(input.sourceMessageId ? { sourceMessageId: input.sourceMessageId } : {}),
      ...(input.sourceWorkContentRef ? { sourceWorkContentRef: input.sourceWorkContentRef } : {}),
      ...(input.sourceWorkOwnerRevision !== undefined
        ? { sourceWorkOwnerRevision: input.sourceWorkOwnerRevision }
        : {}),
      createdAt: this.now(),
    };
    try {
      // The store claims the idempotency key atomically, so two parallel retries
      // with the same receipt resolve to one delivery and one card.
      const claimed = await this.store.claimDelivery(delivery);
      return { delivery: claimed.delivery, replayed: !claimed.created };
    } catch {
      throw new WorkTopicError(
        WORK_TOPIC_ERROR_CODES.DELIVERY_REGISTRATION_PENDING,
        'File was written but the delivery ledger entry is pending; retry registration with writtenTarget',
        { writtenTarget },
      );
    }
  }
}
