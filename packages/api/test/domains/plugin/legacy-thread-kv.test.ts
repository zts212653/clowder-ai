import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readdir, readFile, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { IThreadStore } from '../../../src/domains/cats/services/stores/ports/ThreadStore.js';
import { attachLegacyThreadKv } from '../../../src/domains/plugin/host-surface/memory/legacy-thread-kv.js';

const name = 'legacy-thread-kv.json';
const namespace = 'deployment[0]?*:';
const prefix = namespace + 'cat-cafe:memory:';
const attachment = () => mkdtemp(join(tmpdir(), 'legacy-thread-kv-'));
const noThreads: NonNullable<IThreadStore['getMany']> = async () => new Map();

test('copies exact legacy hashes for default and canonical threads, including retained soft-deleted data', async () => {
  const directory = await attachment();
  const signal = new AbortController().signal;
  const scanCalls: string[] = [];
  const hashCalls: string[] = [];
  const redis = {
    options: { keyPrefix: namespace },
    async scan(
      cursor: string,
      match: 'MATCH',
      pattern: string,
      count: 'COUNT',
      amount: number,
    ): Promise<[string, string[]]> {
      assert.equal(match, 'MATCH');
      assert.equal(pattern, String.raw`deployment\[0\]\?\*:cat-cafe:memory:*`);
      assert.equal(count, 'COUNT');
      assert.equal(amount, 200);
      scanCalls.push(cursor);
      return cursor === '0'
        ? ['1', [prefix + 'default', prefix + 'retained', prefix + '']]
        : ['0', [prefix + 'retained', prefix + 'orphan', 'other:cat-cafe:memory:default']];
    },
    async hgetall(hash: string) {
      hashCalls.push(hash);
      return {
        raw:
          '{"key":"raw","value":"legacy","threadId":"' +
          hash.slice('cat-cafe:memory:'.length) +
          '","updatedBy":"user","updatedAt":1}',
        unreadable: '{invalid JSON',
      };
    },
  };
  const readThreads: NonNullable<IThreadStore['getMany']> = async (ids, options) => {
    assert.deepEqual(ids, ['orphan', 'retained']);
    assert.deepEqual(options, { recoverMissing: false, signal });
    return new Map([
      [
        'retained',
        { id: 'retained', createdBy: 'secondary-owner', deletedAt: 17 } as Awaited<ReturnType<IThreadStore['get']>>,
      ],
    ]);
  };

  // ioredis's runtime overloads include unnecessary buffer/optional patterns here.
  await attachLegacyThreadKv(
    redis as unknown as Parameters<typeof attachLegacyThreadKv>[0],
    readThreads,
    directory,
    signal,
  );
  assert.deepEqual(scanCalls, ['0', '1']);
  assert.deepEqual(hashCalls, ['cat-cafe:memory:default', 'cat-cafe:memory:retained']);
  const snapshot = JSON.parse(await readFile(join(directory, name), 'utf8'));
  assert.equal(snapshot.version, 1);
  assert.deepEqual(
    snapshot.threads.map(([id]: [string, unknown]) => id),
    ['default', 'retained'],
  );
  const raw = (id: string) => '{"key":"raw","value":"legacy","threadId":"' + id + '","updatedBy":"user","updatedAt":1}';
  assert.deepEqual(snapshot.threads, [
    [
      'default',
      [
        ['raw', raw('default')],
        ['unreadable', '{invalid JSON'],
      ],
    ],
    [
      'retained',
      [
        ['raw', raw('retained')],
        ['unreadable', '{invalid JSON'],
      ],
    ],
  ]);
  await attachLegacyThreadKv(
    redis as unknown as Parameters<typeof attachLegacyThreadKv>[0],
    readThreads,
    directory,
    signal,
  );
  assert.deepEqual(scanCalls, ['0', '1']);
  assert.deepEqual(await readdir(directory), [name]);
});

test('retains an existing attachment and does not contact Redis', async () => {
  const directory = await attachment();
  const original = '{"version":1,"threads":[]}';
  await writeFile(join(directory, name), original);
  const shouldNotRead = async () => assert.fail('attached snapshots do not read Redis');
  const redis = { options: { keyPrefix: namespace }, scan: shouldNotRead, hgetall: shouldNotRead };
  await attachLegacyThreadKv(redis, noThreads, directory, new AbortController().signal);
  assert.equal(await readFile(join(directory, name), 'utf8'), original);
  assert.deepEqual(await readdir(directory), [name]);
});

test('interrupted Redis reads leave no complete or temporary attachment and can be retried', async () => {
  const directory = await attachment();
  const controller = new AbortController();
  const scan = async (): Promise<[string, string[]]> => ['0', [prefix + 'default']];
  const redis = {
    options: { keyPrefix: namespace },
    scan,
    async hgetall() {
      controller.abort(new Error('Memory activation withdrawn'));
      return { previous: 'private raw value' };
    },
  };
  await assert.rejects(attachLegacyThreadKv(redis, noThreads, directory, controller.signal), /activation withdrawn/);
  assert.deepEqual(await readdir(directory), []);
  const retry = {
    ...redis,
    async hgetall() {
      return { previous: 'private raw value' };
    },
  };
  await attachLegacyThreadKv(retry, noThreads, directory, new AbortController().signal);
  assert.deepEqual(JSON.parse(await readFile(join(directory, name), 'utf8')), {
    version: 1,
    threads: [['default', [['previous', 'private raw value']]]],
  });
});

test('refuses a linked plugin directory or attachment before reading source', async () => {
  const directory = await attachment();
  const real = join(directory, 'real');
  const linked = join(directory, 'linked');
  await mkdir(real);
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  await symlink(real, linked, linkType);
  await symlink(real, join(real, name), linkType);
  const shouldNotRead = async () => assert.fail('invalid destination must not read Redis');
  const redis = { options: { keyPrefix: namespace }, scan: shouldNotRead, hgetall: shouldNotRead };
  const signal = new AbortController().signal;
  await assert.rejects(attachLegacyThreadKv(redis, noThreads, linked, signal), /Invalid private thread KV directory/);
  await assert.rejects(attachLegacyThreadKv(redis, noThreads, real, signal), /Invalid legacy thread KV attachment/);
});
