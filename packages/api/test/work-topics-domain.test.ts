import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, stat, symlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import type { GlobalArtifactDTO, ThreadArtifactDTO, WorkTopicDelivery } from '@cat-cafe/shared';
import type { StoredMessage } from '../src/domains/cats/services/stores/ports/MessageStore.js';
import { ThreadStore } from '../src/domains/cats/services/stores/ports/ThreadStore.js';
import { MemoryWorkTopicStore } from '../src/domains/work-topics/store/MemoryWorkTopicStore.js';
import {
  buildAgentContextSnapshot,
  formatWorkTopicAgentContext,
} from '../src/domains/work-topics/work-topic-agent-context.js';
import { checkStartThread } from '../src/domains/work-topics/work-topic-directory-probe.js';
import { WorkTopicError } from '../src/domains/work-topics/work-topic-errors.js';
import { WorkTopicService } from '../src/domains/work-topics/work-topic-service.js';
import { enrichDeliverySource } from '../src/domains/work-topics/work-topic-source-work.js';
import { createTopicThread, planThreadCreation } from '../src/domains/work-topics/work-topic-thread-create.js';
import {
  computeWorkTopicWorksScope,
  encodeWorkTopicWorksCursor,
  mergeWorkTopicWorks,
  type WorkTopicWorkCard,
  workTopicCardKey,
} from '../src/domains/work-topics/work-topic-works.js';
import {
  readWorkTopicRecentWorks,
  readWorkTopicWorksPage,
  type WorkTopicWorksPageResponse,
} from '../src/domains/work-topics/work-topic-works-read.js';
import { findSourceWorkAcrossTopic, projectAllMessageArtifacts } from '../src/routes/work-topic-source-lookup.js';

const WORKSPACE = { ok: true as const };

function makeArtifact(contentRef: string, createdAt: number): GlobalArtifactDTO {
  return {
    type: 'file',
    name: `${contentRef}.txt`,
    catId: 'cat',
    createdAt,
    sourceMessageId: null,
    threadId: `thread_${contentRef}`,
    threadTitle: 't',
    work: { contentRef, ownerRevision: 1, currentOwnerRevision: 1 },
  };
}

function makeDelivery(input: { topicId: string; contentRef?: string; createdAt: number }): WorkTopicDelivery {
  return {
    deliveryId: `wtdel_${input.contentRef ?? 'solo'}_${input.createdAt}`,
    topicId: input.topicId,
    ownerUserId: 'user-a',
    savedBy: { kind: 'human', actorId: 'user-a' },
    target: { kind: 'topic-file', relativePath: 'files/a.txt', sha256: 'a'.repeat(64), size: 1 },
    title: 'a.txt',
    mime: 'text/plain',
    createdAt: input.createdAt,
    ...(input.contentRef ? { sourceWorkContentRef: input.contentRef } : {}),
  };
}

/** Junction-based redirect of `<root>/topics` must be rejected, not adopted. */
async function assertJunctionTopicRootRejected(): Promise<void> {
  const linkedRoot = await mkdtemp(join(tmpdir(), 'wt-link-'));
  const linkTarget = await mkdtemp(join(tmpdir(), 'wt-link-target-'));
  try {
    try {
      await symlink(linkTarget, join(linkedRoot, 'topics'), 'junction');
    } catch {
      return; // junction creation is not permitted on this host: nothing to assert
    }
    const linked = makeService(new ThreadStore(), linkedRoot);
    const linkedTopic = await linked.service.createTopic('user-a', { title: 't' });
    await assert.rejects(
      () => linked.service.ensureTopicDirectory(linkedTopic),
      (error: unknown) => (error as { code?: string }).code === 'INVALID_PATH',
    );
    // Identity is proven before anything is written: no topic directory may appear
    // behind the redirected root.
    await assert.rejects(() => stat(join(linkTarget, linkedTopic.id)));
  } finally {
    await rm(join(linkedRoot, 'topics'), { force: true }).catch(() => undefined);
    await rm(linkedRoot, { recursive: true, force: true });
    await rm(linkTarget, { recursive: true, force: true });
  }
}
/** Walk every page of a topic and record the largest cursor the API would return. */
interface WalkCursor {
  phase?: 'deliveries' | 'works';
  deliveryAfter?: WorkTopicDeliveryPosition;
  artifactCursor?: string;
  offset: number;
  ledgerToken?: string;
}

function nextWalkCursor(page: WorkTopicWorksPageResponse): WalkCursor {
  const next = page.next;
  if (!next) return { offset: 0 };
  return {
    phase: next.phase,
    ...(next.deliveryAfter ? { deliveryAfter: next.deliveryAfter } : {}),
    ...(next.artifactCursor ? { artifactCursor: next.artifactCursor } : {}),
    offset: next.offset ?? 0,
    ...(next.ledgerToken ? { ledgerToken: next.ledgerToken } : {}),
  };
}

function cursorLength(page: WorkTopicWorksPageResponse): number {
  const next = page.next;
  if (!next) return 0;
  return encodeWorkTopicWorksCursor({
    scope: page.scope,
    phase: next.phase,
    ...(next.deliveryAfter ? { deliveryAfter: next.deliveryAfter } : {}),
    ...(next.artifactCursor ? { artifactCursor: next.artifactCursor } : {}),
    ...(next.offset !== undefined ? { offset: next.offset } : {}),
    ...(next.ledgerToken ? { ledgerToken: next.ledgerToken } : {}),
  }).length;
}

/** Walk every page of a topic and record the largest cursor the API would return. */
async function walkTopicPages(
  service: WorkTopicService,
  store: MemoryWorkTopicStore,
  reader: (cursor?: string) => Promise<{ artifacts: GlobalArtifactDTO[]; nextCursor?: string; complete: boolean }>,
  topicId: string,
  pageSize: number,
): Promise<{ cards: WorkTopicWorkCard[]; maxCursorLength: number }> {
  const cards: WorkTopicWorkCard[] = [];
  let cursor: WalkCursor = { offset: 0 };
  let maxCursorLength = 0;
  for (let guard = 0; guard < 60; guard++) {
    const page = await readWorkTopicWorksPage({
      userId: 'user-a',
      workTopicId: topicId,
      pageSize,
      ...(cursor.phase ? { phase: cursor.phase } : {}),
      ...(cursor.deliveryAfter ? { deliveryAfter: cursor.deliveryAfter } : {}),
      ...(cursor.artifactCursor ? { artifactCursor: cursor.artifactCursor } : {}),
      ...(cursor.ledgerToken ? { ledgerToken: cursor.ledgerToken } : {}),
      offset: cursor.offset,
      workTopicService: service,
      workTopicStore: store,
      readArtifactPage: async (cursorPath) => {
        const history = await reader(cursorPath);
        return { ...history, workLineage: 'resolved' as const };
      },
    });
    cards.push(...page.cards);
    if (!page.next) break;
    maxCursorLength = Math.max(maxCursorLength, cursorLength(page));
    cursor = nextWalkCursor(page);
  }
  return { cards, maxCursorLength };
}
const cardIdentity = (card: WorkTopicWorkCard): string => workTopicCardKey(card);

/** One bounded history page; the reader is stable across calls. */
function singlePageReader(artifacts: GlobalArtifactDTO[]) {
  return async () => ({ artifacts, complete: true, workLineage: 'resolved' as const });
}

/** Bounded history paged by opaque cursors (page index encoded in the cursor). */
function pagedReader(pages: GlobalArtifactDTO[][]) {
  return async (cursor?: string) => {
    const index = cursor ? Number.parseInt(cursor.replace('page-', ''), 10) : 0;
    const next = index + 1 < pages.length ? `page-${index + 1}` : undefined;
    return {
      artifacts: pages[index] ?? [],
      ...(next ? { nextCursor: next } : {}),
      complete: !next,
      workLineage: 'resolved' as const,
    };
  };
}

function makeStore(threadStore: ThreadStore) {
  // Production parity: the store owns the reverse projection (single-threaded in
  // memory, one Lua change in Redis), so a failure cannot desynchronize them.
  return new MemoryWorkTopicStore({
    project: (threadId, workTopicId) => threadStore.updateWorkTopicId(threadId, workTopicId),
    readProjection: (threadId) => threadStore.get(threadId)?.workTopicId ?? null,
  });
}

function makeService(threadStore: ThreadStore, workspacePath: string, store = makeStore(threadStore)) {
  const service = new WorkTopicService({
    store,
    threadStore,
    now: () => 1_000,
    idFactory: (() => {
      let counter = 0;
      return (prefix: string) => {
        counter += 1;
        return `${prefix}_test${counter}`;
      };
    })(),
    resolveWorkspaceRoot: async () => ({ ...WORKSPACE, path: workspacePath }),
    // Directory probes are unit-tested separately; here admission is injected.
    probeDeps: {
      checkStartThread: async (path: string) => ({ ok: true as const, path }),
      resolveBrowseWorktree: async () => undefined,
    },
  });
  return { store, service };
}

describe('work topic domain', () => {
  it('refuses a topic-selected runtime directory instead of redirecting to a different cwd', async (t) => {
    const root = await mkdtemp(join(tmpdir(), 'wt-no-remap-'));
    const runtime = join(root, 'runtime');
    const workspace = join(root, 'workspace');
    await Promise.all([mkdir(runtime), mkdir(workspace)]);
    const env = {
      CAT_CAFE_RUNTIME_ROOT: runtime,
      CAT_CAFE_WORKSPACE_ROOT: workspace,
      PROJECT_ALLOWED_ROOTS: workspace,
    };
    const previous = Object.keys(env).map((key) => [key, process.env[key]] as const);
    t.after(async () => {
      for (const [key, value] of previous) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await rm(root, { recursive: true, force: true });
    });
    Object.assign(process.env, env);
    assert.deepEqual(await checkStartThread(runtime), { ok: false, reason: 'runtime_read_only' });
    assert.deepEqual(await checkStartThread(workspace), { ok: true, path: await realpath(workspace) });
  });
  let workspace = '';

  before(async () => {
    workspace = await mkdtemp(join(tmpdir(), 'wt-domain-'));
  });
  after(async () => {
    await rm(workspace, { recursive: true, force: true });
  });

  it('rejects unknown and foreign topics with the same 404', async () => {
    const threadStore = new ThreadStore();
    const { service } = makeService(threadStore, workspace);
    const topic = await service.createTopic('user-a', { title: 't' });
    await assert.rejects(
      () => service.requireTopic('user-b', topic.id, { allowArchived: true }),
      (error: unknown) => error instanceof WorkTopicError && error.statusCode === 404,
    );
    await assert.rejects(
      () => service.requireTopic('user-a', 'wtopic_missing', { allowArchived: true }),
      (error: unknown) => error instanceof WorkTopicError && error.statusCode === 404,
    );
  });

  it('increments membershipVersion only on real membership changes', async () => {
    const threadStore = new ThreadStore();
    const { store, service } = makeService(threadStore, workspace);
    const topic = await service.createTopic('user-a', { title: 't' });
    const thread = threadStore.create('user-a', 'conversation');
    await service.registerThreadMembership({ userId: 'user-a', topicId: topic.id, threadId: thread.id, joinedAt: 1 });
    const afterAdd = await store.getMembershipVersion(topic.id);
    assert.equal(afterAdd, 1);
    await service.registerThreadMembership({ userId: 'user-a', topicId: topic.id, threadId: thread.id, joinedAt: 2 });
    assert.equal(await store.getMembershipVersion(topic.id), afterAdd);
    await service.detachThread('user-a', topic.id, thread.id);
    assert.equal(await store.getMembershipVersion(topic.id), afterAdd + 1);
    assert.equal((await threadStore.get(thread.id))?.workTopicId, undefined);
  });

  it('deduplicates directory bindings by canonical path and never deletes files', async () => {
    const threadStore = new ThreadStore();
    const { service, store } = makeService(threadStore, workspace);
    const topic = await service.createTopic('user-a', { title: 't' });
    await service.bindDirectory('user-a', topic.id, { path: workspace, label: 'workspace' });
    await assert.rejects(
      () => service.bindDirectory('user-a', topic.id, { path: `${workspace}/./`, label: 'dup' }),
      (error: unknown) => error instanceof WorkTopicError && error.code === 'DIRECTORY_DUPLICATE',
    );
    const bindings = await store.listDirectories(topic.id);
    assert.equal(bindings.length, 1);
    const first = bindings[0];
    assert.ok(first);
    await service.unbindDirectory('user-a', topic.id, first.bindingId);
    assert.equal((await store.listDirectories(topic.id)).length, 0);
  });

  it('requires transfer confirmation when the conversation already belongs to another topic', async () => {
    const threadStore = new ThreadStore();
    const { service } = makeService(threadStore, workspace);
    const first = await service.createTopic('user-a', { title: 'first' });
    const second = await service.createTopic('user-a', { title: 'second' });
    const thread = threadStore.create('user-a', 'conversation');
    await service.attachThread('user-a', first.id, thread.id);
    await assert.rejects(
      () => service.attachThread('user-a', second.id, thread.id),
      (error: unknown) => error instanceof WorkTopicError && error.code === 'TRANSFER_CONFIRMATION_REQUIRED',
    );
    await service.attachThread('user-a', second.id, thread.id, { confirmTransfer: true });
    assert.equal((await threadStore.get(thread.id))?.workTopicId, second.id);
  });

  it('never injects agent context for archived, foreign, or ungrouped conversations', async () => {
    const threadStore = new ThreadStore();
    const { service } = makeService(threadStore, workspace);
    const topic = await service.createTopic('user-a', { title: 't', objective: 'ship it' });
    const repo = join(workspace, 'repo-one');
    await mkdir(repo, { recursive: true });
    const thread = threadStore.create('user-a', 'conversation', repo);
    await service.attachThread('user-a', topic.id, thread.id);

    const attached = await threadStore.get(thread.id);
    assert.ok(attached);
    const context = await service.buildAgentContext('user-a', attached);
    assert.equal(context?.title, 't');
    assert.equal(context?.objective, 'ship it');
    // The reported cwd is the validated real path, never the stored raw string.
    assert.equal(context?.currentThreadWorkingDirectory, await realpath(repo));

    assert.equal(await service.buildAgentContext('user-b', attached), null);
    await service.updateTopic('user-a', topic.id, { status: 'archived' });
    assert.equal(await service.buildAgentContext('user-a', attached), null);
    const ungrouped = threadStore.create('user-a', 'other');
    assert.equal(await service.buildAgentContext('user-a', ungrouped), null);
  });

  it('formats a bounded, single-boundary agent context block', async () => {
    const text = formatWorkTopicAgentContext({
      topicId: 'wtopic_x',
      title: 'line1\nline2 `tick`',
      objective: 'objective',
      currentThreadWorkingDirectory: '/repo/one',
      boundDirectories: [
        { label: 'one', path: '/repo/one', isCurrentCwd: true },
        { label: 'two', path: '/repo/two', isCurrentCwd: false },
      ],
    });
    assert.match(text, /工作主题：line1 line2/);
    assert.match(text, /当前会话唯一执行工作目录为 \/repo\/one/);
    assert.match(text, /one：\/repo\/one（当前目录）/);
    assert.match(text, /two：\/repo\/two/);
    assert.equal(text.split('\n').filter((line) => line.includes('边界：')).length, 1);
  });

  it('caps the agent context at 12 directories', async () => {
    const bindings = Array.from({ length: 20 }, (_, index) => ({
      bindingId: `wtbind_${index}`,
      topicId: 'wtopic_x',
      label: `dir-${index}`,
      canonicalPath: `/repo/${index}`,
      createdAt: 0,
      updatedAt: 0,
    }));
    const snapshot = await buildAgentContextSnapshot({
      topic: {
        id: 'wtopic_x',
        ownerUserId: 'u',
        title: 't',
        status: 'active',
        membershipVersion: 0,
        createdAt: 0,
        updatedAt: 0,
      },
      bindings,
      currentThreadWorkingDirectory: '/repo/0',
    });
    assert.equal(snapshot.boundDirectories.length, 12);
  });

  it('creates a conversation in the lazily created topic directory and replays by ticket', async () => {
    const threadStore = new ThreadStore();
    const { store, service } = makeService(threadStore, workspace);
    const topic = await service.createTopic('user-a', { title: 't' });
    const idempotencyKey = '2f1c3d0c-9f6c-4c1b-9f33-1b1c9d2f0a11';

    const created = await createTopicThread(
      { userId: 'user-a', workTopicId: topic.id, idempotencyKey, title: 'first' },
      { service, store, threadStore },
    );
    assert.equal(created.kind, 'created');
    if (created.kind !== 'created') return;
    const expected = await realpath(join(workspace, 'topics', topic.id));
    assert.equal(created.thread.projectPath, expected);
    assert.equal(created.thread.workTopicId, topic.id);
    assert.deepEqual(await store.listMembers('user-a', topic.id), [created.thread.id]);
    const persisted = await threadStore.get(created.thread.id);
    assert.equal(persisted?.workTopicId, topic.id);

    // Changing the topic default afterwards must not rewrite the frozen path.
    await service.bindDirectory('user-a', topic.id, { path: workspace, label: 'ws' });
    const bindings = await store.listDirectories(topic.id);
    const defaultBinding = bindings[0];
    assert.ok(defaultBinding);
    await service.updateTopic('user-a', topic.id, { defaultBindingId: defaultBinding.bindingId });

    const replay = await createTopicThread(
      { userId: 'user-a', workTopicId: topic.id, idempotencyKey, title: 'first' },
      { service, store, threadStore },
    );
    assert.equal(replay.kind, 'replayed');
    if (replay.kind === 'replayed') {
      assert.equal(replay.thread.id, created.thread.id);
      assert.equal(replay.thread.projectPath, expected);
    }
  });

  it('rejects an idempotency key that points at another topic', async () => {
    const threadStore = new ThreadStore();
    const { store, service } = makeService(threadStore, workspace);
    const first = await service.createTopic('user-a', { title: 'first' });
    const second = await service.createTopic('user-a', { title: 'second' });
    const idempotencyKey = '9c1b0f8e-1c2d-4e3f-8a9b-0c1d2e3f4a55';
    await createTopicThread(
      { userId: 'user-a', workTopicId: first.id, idempotencyKey },
      { service, store, threadStore },
    );
    await assert.rejects(
      () =>
        createTopicThread(
          { userId: 'user-a', workTopicId: second.id, idempotencyKey },
          { service, store, threadStore },
        ),
      (error: unknown) => error instanceof WorkTopicError && error.code === 'IDEMPOTENCY_CONFLICT',
    );
  });

  it('refuses to create conversations in an archived topic', async () => {
    const threadStore = new ThreadStore();
    const { store, service } = makeService(threadStore, workspace);
    const topic = await service.createTopic('user-a', { title: 't' });
    await service.updateTopic('user-a', topic.id, { status: 'archived' });
    await assert.rejects(
      () => planThreadCreation({ userId: 'user-a', workTopicId: topic.id }, { service, store }),
      (error: unknown) => error instanceof WorkTopicError && error.code === 'TOPIC_ARCHIVED',
    );
  });

  it('uses the explicit binding and fails loudly when a default binding is unavailable', async () => {
    const threadStore = new ThreadStore();
    const { store, service } = makeService(threadStore, workspace);
    const topic = await service.createTopic('user-a', { title: 't' });
    const probe = await service.bindDirectory('user-a', topic.id, { path: workspace, label: 'ws' });

    const explicit = await planThreadCreation(
      { userId: 'user-a', workTopicId: topic.id, directoryBindingId: probe.binding.bindingId },
      { service, store },
    );
    assert.equal(explicit.projectPath, workspace);
    assert.equal(explicit.bindingId, probe.binding.bindingId);

    await service.updateTopic('user-a', topic.id, { defaultBindingId: probe.binding.bindingId });
    await assert.rejects(
      () =>
        planThreadCreation(
          { userId: 'user-a', workTopicId: topic.id },
          { service, store, checkStart: async () => ({ ok: false as const, reason: 'missing' as const }) },
        ),
      (error: unknown) => error instanceof WorkTopicError && error.code === 'DEFAULT_DIRECTORY_UNAVAILABLE',
    );
  });

  it('merges a delivery into the matching conversation work card only by contentRef', async () => {
    const artifact = {
      type: 'image',
      catId: 'cat',
      createdAt: 1,
      threadId: 'thread_1',
      name: 'report.html',
      work: { contentRef: 'work:abc', ownerRevision: 2 },
    } as unknown as Parameters<typeof mergeWorkTopicWorks>[0][number];
    const delivery = {
      deliveryId: 'wtdel_1',
      topicId: 'wtopic_1',
      ownerUserId: 'user-a',
      savedBy: { kind: 'human' as const, actorId: 'user-a' },
      target: { kind: 'topic-file' as const, relativePath: 'files/report.html', sha256: 'a'.repeat(64), size: 1 },
      title: 'report.html',
      mime: 'text/html',
      sourceWorkContentRef: 'work:abc',
      createdAt: 5,
    };
    const unrelated = { ...delivery, deliveryId: 'wtdel_2', sourceWorkContentRef: 'work:other' };
    const cards = mergeWorkTopicWorks([artifact], [delivery, unrelated]);
    assert.equal(cards.length, 2);
    assert.deepEqual(cards.map((card) => card.kind).sort(), ['merged', 'topic-delivery']);
    const merged = cards.find((card) => card.kind === 'merged');
    assert.equal(merged?.kind === 'merged' ? merged.delivery.deliveryId : undefined, 'wtdel_1');
    const standalone = cards.find((card) => card.kind === 'topic-delivery');
    assert.equal(standalone?.kind === 'topic-delivery' ? standalone.delivery.deliveryId : undefined, 'wtdel_2');
  });

  it('changes the works cursor scope when membership changes', () => {
    const before = computeWorkTopicWorksScope({ userId: 'u', workTopicId: 'wtopic_1', membershipVersion: 1 });
    const after = computeWorkTopicWorksScope({ userId: 'u', workTopicId: 'wtopic_1', membershipVersion: 2 });
    assert.notEqual(before, after);
    assert.equal(before, computeWorkTopicWorksScope({ userId: 'u', workTopicId: 'wtopic_1', membershipVersion: 1 }));
  });

  it('starts the conversation in the binding sub-directory, not the repository root', async () => {
    const threadStore = new ThreadStore();
    const { store, service } = makeService(threadStore, workspace);
    const topic = await service.createTopic('user-a', { title: 't' });
    const repo = join(workspace, 'repo');
    const moduleDir = join(repo, 'module');
    await mkdir(moduleDir, { recursive: true });

    const probed = await service.bindDirectory('user-a', topic.id, { path: repo, subPath: 'module' });
    assert.equal(probed.canStartThread, true);
    await service.updateTopic('user-a', topic.id, { defaultBindingId: probed.binding.bindingId });
    const plan = await planThreadCreation(
      { userId: 'user-a', workTopicId: topic.id },
      { service, store, checkStart: async (path) => ({ ok: true, path }) },
    );
    assert.equal(plan.projectPath, await realpath(moduleDir));
  });

  it('recovers a partial commit from the owned thread and never loses its directory', async () => {
    const threadStore = new ThreadStore();
    const { store, service } = makeService(threadStore, workspace);
    const topic = await service.createTopic('user-a', { title: 't' });
    const idempotencyKey = '4a1c7b9e-2d3f-4a5b-8c9d-0e1f2a3b4c55';
    const originalPath = await realpath(join(workspace, 'topics', topic.id));

    const originalPut = store.putThreadCreateTicket.bind(store);
    store.putThreadCreateTicket = async () => {
      throw new Error('ticket store down');
    };
    await assert.rejects(() =>
      createTopicThread({ userId: 'user-a', workTopicId: topic.id, idempotencyKey }, { service, store, threadStore }),
    );
    store.putThreadCreateTicket = originalPut;

    // A partial commit must not lose the first attempt's directory decision even
    // if the topic default changes before the retry.
    const binding = await service.bindDirectory('user-a', topic.id, { path: workspace, label: 'ws' });
    await service.updateTopic('user-a', topic.id, { defaultBindingId: binding.binding.bindingId });

    const retried = await createTopicThread(
      { userId: 'user-a', workTopicId: topic.id, idempotencyKey },
      { service, store, threadStore },
    );
    assert.equal(retried.kind, 'replayed');
    if (retried.kind !== 'replayed') return;
    assert.equal(retried.thread.projectPath, originalPath);
    assert.deepEqual(await store.listMembers('user-a', topic.id), [retried.thread.id]);
    const ticket = await store.getThreadCreateTicket('user-a', idempotencyKey);
    assert.equal(ticket?.resolvedProjectPath, retried.thread.projectPath);
    assert.equal(ticket?.state, 'committed');
  });

  it('recovers a partial commit even after the original binding was removed', async () => {
    const threadStore = new ThreadStore();
    const { store, service } = makeService(threadStore, workspace);
    const topic = await service.createTopic('user-a', { title: 't' });
    const repo = join(workspace, 'repo-explicit');
    await mkdir(repo, { recursive: true });
    const binding = await service.bindDirectory('user-a', topic.id, { path: repo, label: 'explicit' });
    const idempotencyKey = '6b2d8c0f-3e4a-4b6c-9d0e-1f2a3b4c5d66';

    const originalPut = store.putThreadCreateTicket.bind(store);
    store.putThreadCreateTicket = async () => {
      throw new Error('ticket store down');
    };
    await assert.rejects(() =>
      createTopicThread(
        { userId: 'user-a', workTopicId: topic.id, directoryBindingId: binding.binding.bindingId, idempotencyKey },
        { service, store, threadStore },
      ),
    );
    store.putThreadCreateTicket = originalPut;
    // Rebinding before the retry must not silently adopt the new directory.
    const other = join(workspace, 'repo-other');
    await mkdir(other, { recursive: true });
    const otherBinding = await service.bindDirectory('user-a', topic.id, { path: other, label: 'other' });
    await assert.rejects(
      () =>
        createTopicThread(
          {
            userId: 'user-a',
            workTopicId: topic.id,
            directoryBindingId: otherBinding.binding.bindingId,
            idempotencyKey,
          },
          { service, store, threadStore },
        ),
      (error: unknown) => (error as { code?: string }).code === 'IDEMPOTENCY_CONFLICT',
    );
    await service.unbindDirectory('user-a', topic.id, binding.binding.bindingId);

    // The original binding is gone; resolving directories again would 404. The
    // owned thread still carries the frozen decision.
    const retried = await createTopicThread(
      { userId: 'user-a', workTopicId: topic.id, idempotencyKey },
      { service, store, threadStore },
    );
    assert.equal(retried.kind, 'replayed');
    if (retried.kind !== 'replayed') return;
    assert.equal(retried.thread.projectPath, await realpath(repo));
  });

  it('replays a committed ticket read-only and never re-adds a detached conversation', async () => {
    const threadStore = new ThreadStore();
    const { store, service } = makeService(threadStore, workspace);
    const topic = await service.createTopic('user-a', { title: 't' });
    const idempotencyKey = '8c3e9d10-4f5b-4c7d-8e1f-2a3b4c5d6e77';
    const first = await createTopicThread(
      { userId: 'user-a', workTopicId: topic.id, idempotencyKey },
      { service, store, threadStore },
    );
    assert.equal(first.kind, 'created');
    if (first.kind !== 'created') return;
    await service.detachThread('user-a', topic.id, first.thread.id);
    assert.deepEqual(await store.listMembers('user-a', topic.id), []);

    const replay = await createTopicThread(
      { userId: 'user-a', workTopicId: topic.id, idempotencyKey },
      { service, store, threadStore },
    );
    assert.equal(replay.kind, 'replayed');
    if (replay.kind !== 'replayed') return;
    assert.equal(replay.thread.id, first.thread.id);
    // The user's later action wins: replay must not resurrect membership.
    assert.deepEqual(await store.listMembers('user-a', topic.id), []);
    assert.equal((await threadStore.get(first.thread.id))?.workTopicId, undefined);
  });

  it('rejects a stale transfer from a source topic that no longer owns the conversation', async () => {
    const threadStore = new ThreadStore();
    const { store, service } = makeService(threadStore, workspace);
    const first = await service.createTopic('user-a', { title: 'first' });
    const second = await service.createTopic('user-a', { title: 'second' });
    const third = await service.createTopic('user-a', { title: 'third' });
    const thread = threadStore.create('user-a', 'conversation');
    await service.attachThread('user-a', first.id, thread.id);
    await service.attachThread('user-a', second.id, thread.id, { confirmTransfer: true });

    // A parallel transfer that still believes the conversation is in `first`.
    const stale = await store.transferMember({
      userId: 'user-a',
      threadId: thread.id,
      fromTopicId: first.id,
      toTopicId: third.id,
      at: Date.now(),
    });
    assert.deepEqual(stale.ok, false);
    assert.equal(stale.ok === false ? stale.reason : '', 'transfer_stale');
    assert.deepEqual(await store.listMembers('user-a', third.id), []);
    assert.deepEqual(await store.listMembers('user-a', second.id), [thread.id]);
    assert.equal((await threadStore.get(thread.id))?.workTopicId, second.id);
  });

  it('never rolls membershipVersion back when an older topic snapshot is saved', async () => {
    const threadStore = new ThreadStore();
    const { store, service } = makeService(threadStore, workspace);
    const topic = await service.createTopic('user-a', { title: 't' });
    const staleSnapshot = await store.getTopic(topic.id);
    assert.ok(staleSnapshot);
    const thread = threadStore.create('user-a', 'conversation');
    await service.registerThreadMembership({
      userId: 'user-a',
      topicId: topic.id,
      threadId: thread.id,
      joinedAt: Date.now(),
    });
    assert.equal(await store.getMembershipVersion(topic.id), 1);

    await store.saveTopic({ ...staleSnapshot, title: 'renamed', membershipVersion: 0 });
    assert.equal(await store.getMembershipVersion(topic.id), 1);
    assert.equal((await store.getTopic(topic.id))?.title, 'renamed');
  });

  it('never leaves two ownerships when the projection write fails mid-transfer', async () => {
    const threadStore = new ThreadStore();
    let failProjection = false;
    const store = new MemoryWorkTopicStore({
      project: (threadId, workTopicId) => {
        if (failProjection && workTopicId !== null) throw new Error('projection down');
        threadStore.updateWorkTopicId(threadId, workTopicId);
      },
      readProjection: (threadId) => threadStore.get(threadId)?.workTopicId ?? null,
    });
    const { service } = makeService(threadStore, workspace, store);
    const first = await service.createTopic('user-a', { title: 'first' });
    const second = await service.createTopic('user-a', { title: 'second' });
    const thread = threadStore.create('user-a', 'conversation');
    await service.attachThread('user-a', first.id, thread.id);

    failProjection = true;
    await assert.rejects(
      () => service.attachThread('user-a', second.id, thread.id, { confirmTransfer: true }),
      /projection down/,
    );
    // Nothing moved: still owned by the first topic in both projections.
    assert.deepEqual(await store.listMembers('user-a', first.id), [thread.id]);
    assert.deepEqual(await store.listMembers('user-a', second.id), []);
    assert.equal((await threadStore.get(thread.id))?.workTopicId, first.id);

    failProjection = false;
    await service.attachThread('user-a', second.id, thread.id, { confirmTransfer: true });
    assert.deepEqual(await store.listMembers('user-a', first.id), []);
    assert.deepEqual(await store.listMembers('user-a', second.id), [thread.id]);
    assert.equal((await threadStore.get(thread.id))?.workTopicId, second.id);
  });

  it('rejects a works cursor from a different membership scope', async () => {
    const threadStore = new ThreadStore();
    const { store, service } = makeService(threadStore, workspace);
    const topic = await service.createTopic('user-a', { title: 't' });
    const readRecent = async () => ({ artifacts: [], total: 0, workLineage: 'resolved' as const, complete: true });
    await assert.rejects(
      () =>
        readWorkTopicRecentWorks({
          userId: 'user-a',
          workTopicId: topic.id,
          limit: 3,
          scope: 'stale-scope',
          workTopicService: service,
          workTopicStore: store,
          readRecent,
        }),
      (error: unknown) => error instanceof WorkTopicError && error.code === 'CURSOR_SCOPE_CHANGED',
    );
    const scope = computeWorkTopicWorksScope({
      userId: 'user-a',
      workTopicId: topic.id,
      membershipVersion: await store.getMembershipVersion(topic.id),
    });
    const ok = await readWorkTopicRecentWorks({
      userId: 'user-a',
      workTopicId: topic.id,
      limit: 3,
      scope,
      workTopicService: service,
      workTopicStore: store,
      readRecent,
    });
    assert.equal(ok.cards.length, 0);
    assert.equal(ok.scope, scope);
  });

  it('never renders a projectPath sentinel as the current directory', async () => {
    const threadStore = new ThreadStore();
    const { service } = makeService(threadStore, workspace);
    const topic = await service.createTopic('user-a', { title: 't' });
    const legacy = threadStore.create('user-a', 'legacy');
    await service.attachThread('user-a', topic.id, legacy.id);
    const attached = await threadStore.get(legacy.id);
    assert.ok(attached);
    const context = await service.buildAgentContext('user-a', attached);
    assert.ok(context);
    assert.notEqual(context.currentThreadWorkingDirectory, 'default');
    const rendered = formatWorkTopicAgentContext(context);
    assert.doesNotMatch(rendered, /工作目录：default/);
  });

  it('uses the frozen cwd supplied by the caller instead of re-deriving it', async () => {
    const threadStore = new ThreadStore();
    const { service } = makeService(threadStore, workspace);
    const topic = await service.createTopic('user-a', { title: 't' });
    const legacy = threadStore.create('user-a', 'legacy');
    await service.attachThread('user-a', topic.id, legacy.id);
    const attached = await threadStore.get(legacy.id);
    assert.ok(attached);

    const frozen = await service.buildAgentContext('user-a', attached, {
      frozenWorkingDirectory: '/frozen/turn-dir',
    });
    assert.equal(frozen?.currentThreadWorkingDirectory, '/frozen/turn-dir');
    const unknown = await service.buildAgentContext('user-a', attached, { frozenWorkingDirectory: null });
    assert.equal(unknown?.currentThreadWorkingDirectory, null);
  });

  it('shows a delivered work exactly once, as its ledger card', async () => {
    const { store, service } = makeService(new ThreadStore(), workspace);
    const topic = await service.createTopic('user-a', { title: 't' });
    const artifacts = Array.from({ length: 25 }, (_, index) => makeArtifact(`work-${index}`, 1_000 + index));
    // The delivery names one work: it must appear once, in the delivery lane, and
    // that work must never surface again as a session-work card.
    await store.claimDelivery(makeDelivery({ topicId: topic.id, contentRef: 'work-0', createdAt: 1_000 }));
    const walked = await walkTopicPages(service, store, singlePageReader(artifacts), topic.id, 20);

    assert.equal(walked.cards.length, 25);
    assert.equal(new Set(walked.cards.map(cardIdentity)).size, 25);
    assert.equal(walked.cards.filter((card) => card.kind === 'topic-delivery').length, 1);
    assert.equal(walked.cards.filter((card) => card.kind === 'thread-work').length, 24);
  });

  it('reaches works older than the first window instead of stopping at complete:false', async () => {
    const { store, service } = makeService(new ThreadStore(), workspace);
    const topic = await service.createTopic('user-a', { title: 't' });
    const all = Array.from({ length: 33 }, (_, index) => makeArtifact(`deep-${index}`, 10_000 - index));
    const pages = [all.slice(0, 20), all.slice(20, 32), all.slice(32)];
    const walked = await walkTopicPages(service, store, pagedReader(pages), topic.id, 5);
    assert.equal(walked.cards.length, 33);
    assert.equal(new Set(walked.cards.map(cardIdentity)).size, 33);
    assert.equal(
      walked.cards.some((card) => cardIdentity(card) === 'c:deep-32'),
      true,
    );
  });

  it('survives empty batches and reaches works that only exist in a later batch', async () => {
    const { store, service } = makeService(new ThreadStore(), workspace);
    const topic = await service.createTopic('user-a', { title: 't' });
    const pages: GlobalArtifactDTO[][] = [[], [], [], [], [], [], [makeArtifact('late', 10)]];
    const reader = pagedReader(pages);

    const first = await readWorkTopicWorksPage({
      userId: 'user-a',
      workTopicId: topic.id,
      pageSize: 5,
      workTopicService: service,
      workTopicStore: store,
      readArtifactPage: reader,
    });
    assert.equal(first.cards.length, 0);
    assert.equal(first.complete, false);
    assert.ok(first.next, 'an empty window must still hand back a continuation');

    const walked = await walkTopicPages(service, store, reader, topic.id, 5);
    assert.equal(walked.cards.length, 1);
    assert.equal(cardIdentity(walked.cards[0] as WorkTopicWorkCard), 'c:late');
  });

  it('never drops a work that arrives in a later batch with a newer timestamp', async () => {
    const { store, service } = makeService(new ThreadStore(), workspace);
    const topic = await service.createTopic('user-a', { title: 't' });
    const pages: GlobalArtifactDTO[][] = [
      [makeArtifact('old-1', 100)],
      [makeArtifact('old-2', 90)],
      [makeArtifact('old-3', 80)],
      [makeArtifact('old-4', 70)],
      [makeArtifact('old-5', 60)],
      [makeArtifact('newest', 500)],
    ];
    const walked = await walkTopicPages(service, store, pagedReader(pages), topic.id, 5);
    assert.deepEqual(
      walked.cards.map(cardIdentity).sort(),
      ['c:newest', 'c:old-1', 'c:old-2', 'c:old-3', 'c:old-4', 'c:old-5'].sort(),
    );
  });

  it('never drops a same-timestamp tie across a page boundary', async () => {
    const { store, service } = makeService(new ThreadStore(), workspace);
    const topic = await service.createTopic('user-a', { title: 't' });
    const walked = await walkTopicPages(
      service,
      store,
      singlePageReader([makeArtifact('a.pdf', 5_000), makeArtifact('Z.pdf', 5_000)]),
      topic.id,
      1,
    );
    assert.deepEqual(walked.cards.map(cardIdentity).sort(), ['c:Z.pdf', 'c:a.pdf']);
  });

  it('keeps every page cursor usable for 81 delivered works', async () => {
    const { store, service } = makeService(new ThreadStore(), workspace);
    const topic = await service.createTopic('user-a', { title: 't' });
    for (let index = 0; index < 81; index++) {
      await store.claimDelivery(
        makeDelivery({ topicId: topic.id, contentRef: `deliv-${index}`, createdAt: 10_000 - index }),
      );
    }
    const walked = await walkTopicPages(service, store, singlePageReader([]), topic.id, 20);
    assert.equal(walked.cards.length, 81);
    assert.equal(new Set(walked.cards.map(cardIdentity)).size, 81);
    assert.ok(walked.maxCursorLength > 0);
    assert.ok(walked.maxCursorLength < 4096, `cursor exceeded the request limit: ${walked.maxCursorLength}`);
  });

  it('finishes 161 deliveries whose source conversations were moved out', async () => {
    const { store, service } = makeService(new ThreadStore(), workspace);
    const topic = await service.createTopic('user-a', { title: 't' });
    for (let index = 0; index < 161; index++) {
      await store.claimDelivery(
        makeDelivery({ topicId: topic.id, contentRef: `gone-${index}`, createdAt: 20_000 - index }),
      );
    }
    // Track A is empty: every delivered work's conversation left the topic.
    const walked = await walkTopicPages(service, store, singlePageReader([]), topic.id, 20);
    assert.equal(walked.cards.length, 161);
    assert.equal(new Set(walked.cards.map(cardIdentity)).size, 161);
    assert.ok(walked.maxCursorLength < 4096);
  });

  it('finishes 161 deliveries whose source works are still in the topic', async () => {
    const { store, service } = makeService(new ThreadStore(), workspace);
    const topic = await service.createTopic('user-a', { title: 't' });
    const artifacts = Array.from({ length: 161 }, (_, index) => makeArtifact(`kept-${index}`, 20_000 - index));
    for (let index = 0; index < 161; index++) {
      await store.claimDelivery(
        makeDelivery({ topicId: topic.id, contentRef: `kept-${index}`, createdAt: 20_000 - index }),
      );
    }
    const walked = await walkTopicPages(service, store, singlePageReader(artifacts), topic.id, 20);
    // Delivered works are suppressed in the works lane: 161 cards, no duplicates.
    assert.equal(walked.cards.length, 161);
    assert.equal(new Set(walked.cards.map(cardIdentity)).size, 161);
    assert.equal(
      walked.cards.every((card) => card.kind === 'topic-delivery'),
      true,
    );
    assert.ok(walked.maxCursorLength < 4096);
  });

  it('continues multi-page deliveries without repeating cards', async () => {
    const { store, service } = makeService(new ThreadStore(), workspace);
    const topic = await service.createTopic('user-a', { title: 't' });
    for (let index = 1; index <= 21; index++) {
      await store.claimDelivery(
        makeDelivery({ topicId: topic.id, contentRef: `page-${index}`, createdAt: index * 100 }),
      );
    }
    const walked = await walkTopicPages(service, store, singlePageReader([]), topic.id, 20);
    assert.equal(walked.cards.length, 21);
    assert.equal(new Set(walked.cards.map(cardIdentity)).size, 21);
  });

  it('invalidates the delivery cursor when the ledger changes between pages', async () => {
    const { store, service } = makeService(new ThreadStore(), workspace);
    const topic = await service.createTopic('user-a', { title: 't' });
    for (let index = 1; index <= 21; index++) {
      await store.claimDelivery(
        makeDelivery({ topicId: topic.id, contentRef: `page-${index}`, createdAt: index * 100 }),
      );
    }
    const reader = singlePageReader([]);
    const first = await readWorkTopicWorksPage({
      userId: 'user-a',
      workTopicId: topic.id,
      pageSize: 20,
      workTopicService: service,
      workTopicStore: store,
      readArtifactPage: reader,
    });
    assert.equal(first.cards.length, 20);
    const ledgerToken = first.next?.ledgerToken;
    assert.ok(ledgerToken, 'the delivery page must carry the ledger snapshot');

    // A new delivery lands between pages: the fixed snapshot no longer matches, so
    // the old cursor is invalidated instead of silently skipping the new card.
    await store.claimDelivery(makeDelivery({ topicId: topic.id, contentRef: 'inserted', createdAt: 10_000 }));
    await assert.rejects(
      () =>
        readWorkTopicWorksPage({
          userId: 'user-a',
          workTopicId: topic.id,
          pageSize: 20,
          phase: 'deliveries',
          ...(first.next?.deliveryAfter ? { deliveryAfter: first.next.deliveryAfter } : {}),
          ledgerToken,
          workTopicService: service,
          workTopicStore: store,
          readArtifactPage: reader,
        }),
      (error: unknown) => (error as { code?: string }).code === 'CURSOR_SCOPE_CHANGED',
    );
  });
  it('resolves the source jump and saved version for a contentRef-only save', async () => {
    const enriched = await enrichDeliverySource({ sourceWorkContentRef: 'work-ref' }, async () => ({
      status: 'found' as const,
      coordinates: { threadId: 'thread_src', messageId: 'message_src', ownerRevision: 7 },
    }));
    assert.equal(enriched.sourceThreadId, 'thread_src');
    assert.equal(enriched.sourceMessageId, 'message_src');
    assert.equal(enriched.sourceWorkOwnerRevision, 7);

    // Complete coordinates are never overwritten.
    const kept = await enrichDeliverySource(
      {
        sourceWorkContentRef: 'work-ref',
        sourceThreadId: 'thread_own',
        sourceMessageId: 'message_own',
        sourceWorkOwnerRevision: 3,
      },
      async () => ({
        status: 'found' as const,
        coordinates: { threadId: 'thread_other', messageId: 'message_other', ownerRevision: 9 },
      }),
    );
    assert.equal(kept.sourceThreadId, 'thread_own');
    assert.equal(kept.sourceMessageId, 'message_own');
    assert.equal(kept.sourceWorkOwnerRevision, 3);
  });
  it('recovers a partial commit when the original binding was reconnected elsewhere', async () => {
    const threadStore = new ThreadStore();
    const { store, service } = makeService(threadStore, workspace);
    const topic = await service.createTopic('user-a', { title: 't' });
    const original = join(workspace, 'repo-orig');
    const moved = join(workspace, 'repo-moved');
    await mkdir(original, { recursive: true });
    await mkdir(moved, { recursive: true });
    const binding = await service.bindDirectory('user-a', topic.id, { path: original, label: 'orig' });
    const idempotencyKey = 'c2d3e4f5-a6b7-4c80-9d1e-4f5a6b7c8d11';

    const originalPut = store.putThreadCreateTicket.bind(store);
    store.putThreadCreateTicket = async () => {
      throw new Error('ticket store down');
    };
    await assert.rejects(() =>
      createTopicThread(
        { userId: 'user-a', workTopicId: topic.id, directoryBindingId: binding.binding.bindingId, idempotencyKey },
        { service, store, threadStore },
      ),
    );
    store.putThreadCreateTicket = originalPut;

    // The thread persisted the first request's binding id; reconnecting that
    // binding must not turn the very same request into a conflict.
    await service.updateDirectory('user-a', topic.id, binding.binding.bindingId, { path: moved });
    const retried = await createTopicThread(
      { userId: 'user-a', workTopicId: topic.id, directoryBindingId: binding.binding.bindingId, idempotencyKey },
      { service, store, threadStore },
    );
    assert.equal(retried.kind, 'replayed');
    if (retried.kind !== 'replayed') return;
    assert.equal(retried.thread.projectPath, await realpath(original));
    assert.equal(retried.thread.workTopicBindingId, binding.binding.bindingId);
  });

  it('replays an identical request after the binding was reconnected to a new directory', async () => {
    const threadStore = new ThreadStore();
    const { store, service } = makeService(threadStore, workspace);
    const topic = await service.createTopic('user-a', { title: 't' });
    const first = join(workspace, 'repo-original');
    const second = join(workspace, 'repo-reconnected');
    await mkdir(first, { recursive: true });
    await mkdir(second, { recursive: true });
    const binding = await service.bindDirectory('user-a', topic.id, { path: first, label: 'repo' });
    const idempotencyKey = '9e5a1b2c-3d4e-4f50-8a6b-2c3d4e5f6a99';
    const created = await createTopicThread(
      { userId: 'user-a', workTopicId: topic.id, directoryBindingId: binding.binding.bindingId, idempotencyKey },
      { service, store, threadStore },
    );
    assert.equal(created.kind, 'created');

    // Same binding id, now pointing elsewhere: the REQUEST is unchanged, so the
    // frozen original path must be replayed instead of rejected.
    await service.updateDirectory('user-a', topic.id, binding.binding.bindingId, { path: second });
    const replay = await createTopicThread(
      { userId: 'user-a', workTopicId: topic.id, directoryBindingId: binding.binding.bindingId, idempotencyKey },
      { service, store, threadStore },
    );
    assert.equal(replay.kind, 'replayed');
    if (created.kind !== 'created' || replay.kind !== 'replayed') return;
    assert.equal(replay.thread.id, created.thread.id);
    assert.equal(replay.thread.projectPath, created.thread.projectPath);
  });

  it('never lets a late request reopen a committed ticket or re-add a detached conversation', async () => {
    const threadStore = new ThreadStore();
    const { store, service } = makeService(threadStore, workspace);
    const topic = await service.createTopic('user-a', { title: 't' });
    const thread = threadStore.create('user-a', 'conversation');
    const idempotencyKey = 'b1c2d3e4-f5a6-4b70-8c9d-3e4f5a6b7c00';
    const committedTicket = {
      threadId: thread.id,
      workTopicId: topic.id,
      requestedBindingId: null,
      resolvedProjectPath: '/repo/frozen',
      state: 'committed' as const,
    };
    assert.equal(await store.putThreadCreateTicket('user-a', idempotencyKey, committedTicket), true);
    // A late request may not regress the ticket.
    assert.equal(
      await store.putThreadCreateTicket('user-a', idempotencyKey, { ...committedTicket, state: 'pending' }),
      false,
    );
    // ...and its membership write is skipped instead of re-adding the conversation.
    const late = await service.registerThreadMembership({
      userId: 'user-a',
      topicId: topic.id,
      threadId: thread.id,
      joinedAt: Date.now(),
      commitTicket: { userId: 'user-a', idempotencyKey, ticket: committedTicket },
    });
    assert.equal(late.ok && late.ticketAlreadyCommitted, true);
    assert.deepEqual(await store.listMembers('user-a', topic.id), []);
    assert.equal((await threadStore.get(thread.id))?.workTopicId, undefined);
  });

  it('refuses a replay whose requested binding now resolves to another directory', async () => {
    const threadStore = new ThreadStore();
    const { store, service } = makeService(threadStore, workspace);
    const topic = await service.createTopic('user-a', { title: 't' });
    const first = join(workspace, 'repo-a');
    const second = join(workspace, 'repo-b');
    await mkdir(first, { recursive: true });
    await mkdir(second, { recursive: true });
    const bindingA = await service.bindDirectory('user-a', topic.id, { path: first, label: 'a' });
    const bindingB = await service.bindDirectory('user-a', topic.id, { path: second, label: 'b' });
    const idempotencyKey = '0d4f1a2b-3c5e-4f60-9a7b-1c2d3e4f5a88';

    const created = await createTopicThread(
      {
        userId: 'user-a',
        workTopicId: topic.id,
        directoryBindingId: bindingA.binding.bindingId,
        idempotencyKey,
      },
      { service, store, threadStore },
    );
    assert.equal(created.kind, 'created');

    await assert.rejects(
      () =>
        createTopicThread(
          {
            userId: 'user-a',
            workTopicId: topic.id,
            directoryBindingId: bindingB.binding.bindingId,
            idempotencyKey,
          },
          { service, store, threadStore },
        ),
      (error: unknown) => (error as { code?: string }).code === 'IDEMPOTENCY_CONFLICT',
    );

    // The original binding still resolves to the frozen directory: replay is allowed.
    const replay = await createTopicThread(
      {
        userId: 'user-a',
        workTopicId: topic.id,
        directoryBindingId: bindingA.binding.bindingId,
        idempotencyKey,
      },
      { service, store, threadStore },
    );
    assert.equal(replay.kind, 'replayed');
    if (created.kind !== 'created' || replay.kind !== 'replayed') return;
    assert.equal(replay.thread.id, created.thread.id);
  });
  it('never re-adds a conversation the user moved out after a failed ticket write', async () => {
    const threadStore = new ThreadStore();
    const { store, service } = makeService(threadStore, workspace);
    const topic = await service.createTopic('user-a', { title: 't' });
    const idempotencyKey = 'd3e4f5a6-b7c8-4d90-8e1f-5a6b7c8d9e22';
    const originalPut = store.putThreadCreateTicket.bind(store);
    store.putThreadCreateTicket = async () => {
      throw new Error('ticket store down');
    };
    await assert.rejects(() =>
      createTopicThread({ userId: 'user-a', workTopicId: topic.id, idempotencyKey }, { service, store, threadStore }),
    );
    store.putThreadCreateTicket = originalPut;
    const owned = [...(await threadStore.list('user-a'))];
    assert.equal(owned.length, 1);
    const threadId = owned[0]?.id;
    assert.ok(threadId);
    // The user moves it out before retrying.
    threadStore.updateWorkTopicId(threadId, null);

    const retried = await createTopicThread(
      { userId: 'user-a', workTopicId: topic.id, idempotencyKey },
      { service, store, threadStore },
    );
    assert.equal(retried.kind, 'replayed');
    assert.deepEqual(await store.listMembers('user-a', topic.id), []);
    assert.equal((await threadStore.get(threadId))?.workTopicId, undefined);
  });

  it('never adopts a redirected directory as the topic private root', async () => {
    const localRoot = await mkdtemp(join(tmpdir(), 'wt-root-'));
    try {
      const { store, service } = makeService(new ThreadStore(), localRoot);
      const topic = await service.createTopic('user-a', { title: 't' });
      const ensured = await service.ensureTopicDirectory(topic);
      const expected = await realpath(join(localRoot, 'topics', topic.id));
      assert.equal(ensured.spec.canonicalPath, expected);

      // A tampered spec must not become the auth root.
      const legacy = join(localRoot, 'topics', 'legacy-project');
      await mkdir(legacy, { recursive: true });
      const stored = await store.getTopic(topic.id);
      assert.ok(stored);
      await store.saveTopic({
        ...stored,
        topicDir: {
          rootKind: 'persistent-workspace',
          relativePath: 'topics/legacy-project',
          canonicalPath: await realpath(legacy),
        },
      });
      const again = await service.ensureTopicDirectory((await store.getTopic(topic.id)) ?? topic);
      assert.equal(again.spec.canonicalPath, expected);

      // A symlinked `topics` directory redirects the canonical target: rejected.
      await assertJunctionTopicRootRejected();
    } finally {
      await rm(localRoot, { recursive: true, force: true });
    }
  });
  it('invalidates the works cursor when the ledger changes mid-pagination', async () => {
    const { store, service } = makeService(new ThreadStore(), workspace);
    const topic = await service.createTopic('user-a', { title: 't' });
    await store.claimDelivery(makeDelivery({ topicId: topic.id, contentRef: 'old-1', createdAt: 500 }));
    const reader = singlePageReader([makeArtifact('work-a', 1_000)]);
    const first = await readWorkTopicWorksPage({
      userId: 'user-a',
      workTopicId: topic.id,
      pageSize: 20,
      workTopicService: service,
      workTopicStore: store,
      readArtifactPage: reader,
    });
    assert.equal(first.next?.phase, 'works');
    const ledgerToken = first.next?.ledgerToken;
    assert.ok(ledgerToken, 'the phase switch must carry the ledger snapshot');

    // Saving an existing work to the ledger between phases changes what the works
    // lane would suppress, so the old cursor must fail instead of losing a card.
    await store.claimDelivery(makeDelivery({ topicId: topic.id, contentRef: 'work-a', createdAt: 2_000 }));
    await assert.rejects(
      () =>
        readWorkTopicWorksPage({
          userId: 'user-a',
          workTopicId: topic.id,
          pageSize: 20,
          phase: 'works',
          offset: 0,
          ledgerToken,
          workTopicService: service,
          workTopicStore: store,
          readArtifactPage: reader,
        }),
      (error: unknown) => (error as { code?: string }).code === 'CURSOR_SCOPE_CHANGED',
    );
  });

  it('keeps the catalogue snapshot when continuing an old conversation', async () => {
    const calls: Array<{ threadId: string; after?: string; snapshot?: string }> = [];
    const found = await findSourceWorkAcrossTopic(
      {
        contentRef: 'work-old',
        threads: [{ threadId: 'thread-32', title: 'old' }],
        catalogueThreadIds: ['thread-32'],
      },
      {
        readCataloguePage: async (input) => {
          calls.push(input);
          if (!input.after) return { artifacts: [], snapshot: 'snapshot-1', nextCursor: 'after-1' };
          // The catalogue refuses continuations without the previous snapshot.
          assert.equal(input.snapshot, 'snapshot-1');
          if (input.after === 'after-1') return { artifacts: [], snapshot: 'snapshot-1', nextCursor: 'after-2' };
          return {
            artifacts: [{ sourceMessageId: 'message_old', work: { contentRef: 'work-old', ownerRevision: 3 } }],
            snapshot: 'snapshot-1',
          };
        },
        readMessagePage: async () => ({ messages: [], exhausted: true }),
        projectMessage: () => [],
        projectLineage: async ({ artifacts }) => artifacts,
      },
    );
    assert.deepEqual(found, {
      status: 'found',
      coordinates: { threadId: 'thread-32', messageId: 'message_old', ownerRevision: 3 },
    });
    assert.equal(calls.length, 3);
    assert.equal(calls[1]?.snapshot, 'snapshot-1');
    assert.equal(calls[2]?.snapshot, 'snapshot-1');
  });

  it('projects every artifact of one message instead of a fixed small cap', async () => {
    const project = (_message: StoredMessage, limit: number) => ({
      artifacts: Array.from({ length: Math.min(limit, 9) }, (_, index) => ({ name: `file-${index}` })),
      total: 9,
    });
    const artifacts = projectAllMessageArtifacts({ id: 'message-9' } as unknown as StoredMessage, 8, project);
    // The history page shows the 9th file, so the save lookup must see it too.
    assert.equal(artifacts.length, 9);
    assert.equal(artifacts.at(-1)?.name, 'file-8');
  });

  it('keeps the original message anchor when the catalogue card has none', async () => {
    const found = await findSourceWorkAcrossTopic(
      {
        contentRef: 'work-shared',
        threads: [{ threadId: 'thread-msg', title: 'messages' }],
        catalogueThreadIds: ['thread-msg'],
      },
      {
        // The catalogue owns the work but carries no message anchor.
        readCataloguePage: async () => ({
          artifacts: [{ work: { contentRef: 'work-shared', ownerRevision: 5 } }],
          snapshot: 'snapshot-1',
        }),
        readMessagePage: async () => ({
          messages: [{ id: 'message-src' } as unknown as StoredMessage],
          exhausted: true,
        }),
        projectMessage: () => [{ sourceMessageId: 'message-src' }] as unknown as ThreadArtifactDTO[],
        projectLineage: async ({ artifacts }) =>
          artifacts.map((artifact) => ({ ...artifact, work: { contentRef: 'work-shared', ownerRevision: 5 } })),
      },
    );
    assert.deepEqual(found, {
      status: 'found',
      coordinates: { threadId: 'thread-msg', messageId: 'message-src', ownerRevision: 5 },
    });
  });

  it('scans every member, including the 201st topic member', async () => {
    const threads = Array.from({ length: 201 }, (_, index) => ({
      threadId: `thread-${index}`,
      title: `t${index}`,
    }));
    const found = await findSourceWorkAcrossTopic(
      { contentRef: 'work-last', threads, catalogueThreadIds: [] },
      {
        readCataloguePage: async () => ({ artifacts: [], snapshot: 'snapshot-1' }),
        readMessagePage: async ({ threadId }) =>
          threadId === 'thread-200'
            ? {
                messages: [{ id: 'message-last' } as unknown as StoredMessage],
                exhausted: true,
              }
            : { messages: [], exhausted: true },
        projectMessage: () => [{ sourceMessageId: 'message-last' }] as unknown as ThreadArtifactDTO[],
        projectLineage: async ({ artifacts }) =>
          artifacts.map((artifact) => ({ ...artifact, work: { contentRef: 'work-last', ownerRevision: 2 } })),
      },
    );
    assert.deepEqual(found, {
      status: 'found',
      coordinates: { threadId: 'thread-200', messageId: 'message-last', ownerRevision: 2 },
    });
  });

  it('reads every member first page before spending continuation allowance', async () => {
    // Reviewer counterexample: the first conversation yields endless message pages,
    // the second holds the work on its very first page.
    const found = await findSourceWorkAcrossTopic(
      {
        contentRef: 'work-second',
        threads: [
          { threadId: 'thread-deep', title: 'deep' },
          { threadId: 'thread-second', title: 'second' },
        ],
        catalogueThreadIds: [],
      },
      {
        readCataloguePage: async () => ({ artifacts: [], snapshot: 'snapshot-1' }),
        readMessagePage: async ({ threadId }) =>
          threadId === 'thread-deep'
            ? { messages: [], nextCursor: { timestamp: 1, id: 'cursor' }, exhausted: false }
            : {
                messages: [{ id: 'message-second' } as unknown as StoredMessage],
                exhausted: true,
              },
        projectMessage: () => [{ sourceMessageId: 'message-second' }] as unknown as ThreadArtifactDTO[],
        projectLineage: async ({ artifacts }) =>
          artifacts.map((artifact) => ({ ...artifact, work: { contentRef: 'work-second', ownerRevision: 4 } })),
      },
    );
    assert.deepEqual(found, {
      status: 'found',
      coordinates: { threadId: 'thread-second', messageId: 'message-second', ownerRevision: 4 },
    });
  });

  it('prefers an unfinished message scan over an unanchored catalogue card', async () => {
    const incomplete = await findSourceWorkAcrossTopic(
      {
        contentRef: 'work-shared',
        threads: [{ threadId: 'thread-msg', title: 'messages' }],
        catalogueThreadIds: ['thread-msg'],
      },
      {
        // The catalogue card has no message anchor (workCardArtifact shape).
        readCataloguePage: async () => ({
          artifacts: [{ work: { contentRef: 'work-shared', ownerRevision: 5 } }],
          snapshot: 'snapshot-1',
        }),
        // The message scan can never finish.
        readMessagePage: async () => ({ messages: [], nextCursor: { timestamp: 1, id: 'c' }, exhausted: false }),
        projectMessage: () => [],
        projectLineage: async ({ artifacts }) => artifacts,
      },
    );
    assert.deepEqual(incomplete, { status: 'incomplete' });

    // When the message scan DOES finish with no anchor, the catalogue coordinates
    // remain usable.
    const fallback = await findSourceWorkAcrossTopic(
      {
        contentRef: 'work-shared',
        threads: [{ threadId: 'thread-msg', title: 'messages' }],
        catalogueThreadIds: ['thread-msg'],
      },
      {
        readCataloguePage: async () => ({
          artifacts: [{ work: { contentRef: 'work-shared', ownerRevision: 5 } }],
          snapshot: 'snapshot-1',
        }),
        readMessagePage: async () => ({ messages: [], exhausted: true }),
        projectMessage: () => [],
        projectLineage: async ({ artifacts }) => artifacts,
      },
    );
    assert.deepEqual(fallback, {
      status: 'found',
      coordinates: { threadId: 'thread-msg', ownerRevision: 5 },
    });
  });
  it('reports an unfinished scan instead of a silent missing source', async () => {
    const threads = Array.from({ length: 40 }, (_, index) => ({
      threadId: `thread-${index}`,
      title: `t${index}`,
    }));
    const found = await findSourceWorkAcrossTopic(
      { contentRef: 'work-deep', threads, catalogueThreadIds: [] },
      {
        readCataloguePage: async () => ({ artifacts: [], snapshot: 'snapshot-1' }),
        // Every page claims more history but never yields the work: the scan can
        // never finish, so the result must say so rather than "missing".
        readMessagePage: async () => ({
          messages: [],
          nextCursor: { timestamp: 1, id: 'cursor' },
          exhausted: false,
        }),
        projectMessage: () => [],
        projectLineage: async ({ artifacts }) => artifacts,
      },
    );
    assert.deepEqual(found, { status: 'incomplete' });
  });

  it('refuses to save when the source lookup did not finish', async () => {
    await assert.rejects(
      () =>
        enrichDeliverySource({ sourceWorkContentRef: 'work-deep' }, async () => ({ status: 'incomplete' as const })),
      (error: unknown) => (error as { code?: string }).code === 'SOURCE_LOOKUP_INCOMPLETE',
    );
  });
  it('reports the source as missing when nothing matches', async () => {
    const missing = await findSourceWorkAcrossTopic(
      { contentRef: 'work-missing', threads: [{ threadId: 'thread-a', title: 'a' }], catalogueThreadIds: ['thread-a'] },
      {
        readCataloguePage: async () => ({ artifacts: [], snapshot: 'snapshot-1' }),
        readMessagePage: async () => ({ messages: [], exhausted: true }),
        projectMessage: () => [],
        projectLineage: async ({ artifacts }) => artifacts,
      },
    );
    assert.deepEqual(missing, { status: 'missing' });
  });
});
