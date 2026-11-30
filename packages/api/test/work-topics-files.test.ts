import assert from 'node:assert/strict';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { ThreadStore } from '../src/domains/cats/services/stores/ports/ThreadStore.js';
import { MemoryWorkTopicStore } from '../src/domains/work-topics/store/MemoryWorkTopicStore.js';
import { TopicFileService } from '../src/domains/work-topics/topic-file-service.js';
import { WorkTopicError } from '../src/domains/work-topics/work-topic-errors.js';
import { WorkTopicService } from '../src/domains/work-topics/work-topic-service.js';

function base64(text: string): string {
  return Buffer.from(text, 'utf8').toString('base64');
}

describe('work topic file service', () => {
  let workspace = '';
  let workspaceCounter = 0;

  before(async () => {
    workspace = await mkdtemp(join(tmpdir(), 'wt-files-'));
  });
  after(async () => {
    await rm(workspace, { recursive: true, force: true });
  });

  /** Each fixture gets its own root so topic ids cannot collide across tests. */
  function fixtureWorkspace(): string {
    workspaceCounter += 1;
    return join(workspace, `ws-${workspaceCounter}`);
  }

  function makeFixture() {
    const root = fixtureWorkspace();
    const threadStore = new ThreadStore();
    const store = new MemoryWorkTopicStore();
    let counter = 0;
    const idFactory = (prefix: string) => {
      counter += 1;
      return `${prefix}_t${counter}`;
    };
    const service = new WorkTopicService({
      store,
      threadStore,
      now: () => 5_000,
      idFactory,
      resolveWorkspaceRoot: async () => ({ ok: true, path: root }),
      probeDeps: {
        checkStartThread: async (path: string) => ({ ok: true as const, path }),
        resolveBrowseWorktree: async () => undefined,
      },
    });
    const files = new TopicFileService({ store, service, now: () => 5_000, idFactory });
    return { root, store, service, files };
  }

  it('writes under the topic directory and records a delivery ledger entry', async () => {
    const { root, service, files } = makeFixture();
    const topic = await service.createTopic('user-a', { title: 't' });
    const saved = await files.saveDelivery('user-a', topic.id, {
      relativePath: 'files/report.html',
      contentBase64: base64('<p>hello</p>'),
      mime: 'text/html',
    });
    assert.equal(saved.replayed, false);
    assert.equal(saved.delivery.target.kind, 'topic-file');
    const entries = await files.listFiles('user-a', topic.id, 'files');
    assert.deepEqual(
      entries.entries.map((entry) => entry.name),
      ['report.html'],
    );
    const content = await readFile(join(root, 'topics', topic.id, 'files', 'report.html'), 'utf8');
    assert.equal(content, '<p>hello</p>');
  });

  it('never overwrites an existing file and suggests a non-conflicting name', async () => {
    const { root, service, files } = makeFixture();
    const topic = await service.createTopic('user-a', { title: 't' });
    const input = { relativePath: 'files/report.html', contentBase64: base64('one') };
    await files.saveDelivery('user-a', topic.id, input);
    await assert.rejects(
      () => files.saveDelivery('user-a', topic.id, input),
      (error: unknown) =>
        error instanceof WorkTopicError &&
        error.code === 'FILE_EXISTS' &&
        error.details?.suggestedRelativePath === 'files/report-2.html',
    );
    const stored = await readFile(join(root, 'topics', topic.id, 'files', 'report.html'), 'utf8');
    assert.equal(stored, 'one');
  });

  it('replays the same idempotency key without writing a second file', async () => {
    const { root, service, files } = makeFixture();
    const topic = await service.createTopic('user-a', { title: 't' });
    const input = { relativePath: 'files/report.html', contentBase64: base64('once'), idempotencyKey: 'idem-1' };
    const first = await files.saveDelivery('user-a', topic.id, input);
    const second = await files.saveDelivery('user-a', topic.id, input);
    assert.equal(second.replayed, true);
    assert.equal(second.delivery.deliveryId, first.delivery.deliveryId);
    const dir = await readdir(join(root, 'topics', topic.id, 'files'));
    assert.deepEqual(dir, ['report.html']);
  });

  it('two-phase: a ledger failure returns the written receipt and the retry only registers', async () => {
    const threadStore = new ThreadStore();
    const store = new MemoryWorkTopicStore();
    const root = fixtureWorkspace();
    let counter = 0;
    const idFactory = (prefix: string) => {
      counter += 1;
      return `${prefix}_r${counter}`;
    };
    const service = new WorkTopicService({
      store,
      threadStore,
      now: () => 7_000,
      idFactory,
      resolveWorkspaceRoot: async () => ({ ok: true, path: root }),
      probeDeps: {
        checkStartThread: async (path: string) => ({ ok: true as const, path }),
        resolveBrowseWorktree: async () => undefined,
      },
    });
    const files = new TopicFileService({ store, service, now: () => 7_000, idFactory });
    const topic = await service.createTopic('user-a', { title: 't' });

    const original = store.claimDelivery.bind(store);
    store.claimDelivery = async () => {
      throw new Error('ledger down');
    };
    let written: { relativePath: string; sha256: string; size: number } | undefined;
    await assert.rejects(
      () =>
        files.saveDelivery('user-a', topic.id, {
          relativePath: 'files/report.html',
          contentBase64: base64('pending'),
          idempotencyKey: 'idem-pending',
        }),
      (error: unknown) => {
        if (!(error instanceof WorkTopicError) || error.code !== 'DELIVERY_REGISTRATION_PENDING') return false;
        written = (error.details as { writtenTarget: typeof written }).writtenTarget;
        return true;
      },
    );
    assert.ok(written);
    store.claimDelivery = original;

    // Two parallel registration retries with the same receipt and key.
    const attempts = await Promise.all([
      files.saveDelivery('user-a', topic.id, { writtenTarget: written, idempotencyKey: 'idem-pending' }),
      files.saveDelivery('user-a', topic.id, { writtenTarget: written, idempotencyKey: 'idem-pending' }),
    ]);
    assert.equal(attempts[0]?.delivery.deliveryId, attempts[1]?.delivery.deliveryId);
    assert.equal(attempts.filter((attempt) => attempt.replayed).length, 1);

    const dir = await readdir(join(root, 'topics', topic.id, 'files'));
    assert.deepEqual(dir, ['report.html']);
    assert.equal((await store.listDeliveries(topic.id)).length, 1);
  });

  it('refuses a new delivery when the topic is archived', async () => {
    const { service, files } = makeFixture();
    const topic = await service.createTopic('user-a', { title: 't' });
    await service.updateTopic('user-a', topic.id, { status: 'archived' });
    await assert.rejects(
      () => files.saveDelivery('user-a', topic.id, { relativePath: 'files/a.txt', contentBase64: base64('x') }),
      (error: unknown) => error instanceof WorkTopicError && error.code === 'TOPIC_ARCHIVED',
    );
  });

  it('rejects path traversal and denylisted files', async () => {
    const { service, files } = makeFixture();
    const topic = await service.createTopic('user-a', { title: 't' });
    await assert.rejects(() =>
      files.saveDelivery('user-a', topic.id, {
        relativePath: '../escape.txt',
        contentBase64: base64('x'),
      }),
    );
    await assert.rejects(() =>
      files.saveDelivery('user-a', topic.id, {
        relativePath: 'files/.env',
        contentBase64: base64('x'),
      }),
    );
  });

  it('denies foreign users even for an archived topic', async () => {
    const { service, files } = makeFixture();
    const topic = await service.createTopic('user-a', { title: 't' });
    await service.updateTopic('user-a', topic.id, { status: 'archived' });
    await assert.rejects(
      () => files.listFiles('user-b', topic.id),
      (error: unknown) => error instanceof WorkTopicError && error.statusCode === 404,
    );
    const listed = await files.listFiles('user-a', topic.id);
    assert.deepEqual(listed.entries, []);
  });
});
