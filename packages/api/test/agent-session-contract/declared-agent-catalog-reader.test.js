import assert from 'node:assert/strict';
import { mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { agentAdapterDeclaration } from '@clowder-ai/agent-contract';
import { createDeclaredCatalogReader } from '../../dist/domains/plugin/declared/agent-adapter/declared-catalog-reader.js';

const probe = {
  args: ['debug', 'models'],
  result: {
    list: 'models',
    fields: ['visibility', 'slug', 'display_name', 'description'],
    nested: { name: 'supported_reasoning_levels', fields: ['effort', 'description'] },
  },
};
const target = { command: '/resolved/codex', cwd: '/active/project' };
const signal = new AbortController().signal;

test('a signed model ID line format emits only unique native model coordinates', async () => {
  const lines = {
    args: ['models', '--standalone'],
    format: 'model-id-lines',
    result: { list: 'models', fields: ['id'] },
  };
  const read = createDeclaredCatalogReader(lines, target, signal, async (plan) => {
    assert.deepEqual(plan.args, ['models', '--standalone']);
    return 'vendor/first\r\n\r\nvendor/first\nvendor/second:fast\n';
  });
  assert.deepEqual(await read(signal), { models: [{ id: 'vendor/first' }, { id: 'vendor/second:fast' }] });
  const invalid = createDeclaredCatalogReader(lines, target, signal, async () => 'banner with private text\n');
  await assert.rejects(invalid(signal), { message: 'catalog_unavailable' });
});

test('a catalog read runs the fixed Host plan once and only returns the declared text fields', async () => {
  let launches = 0;
  const read = createDeclaredCatalogReader(probe, target, signal, async (plan) => {
    assert.deepEqual(plan, { ...target, args: ['debug', 'models'] });
    launches++;
    return JSON.stringify({
      secret: 'outer',
      models: [
        {
          slug: 'listed',
          display_name: 'Display',
          description: 37,
          visibility: 'list',
          base_instructions: 'native private configuration',
          supported_reasoning_levels: [{ effort: 'low', hidden: 'nested private' }, null, { effort: false }],
        },
        null,
      ],
    });
  });
  assert.deepEqual(await read(signal), {
    models: [
      { slug: 'listed', display_name: 'Display', visibility: 'list', supported_reasoning_levels: [{ effort: 'low' }] },
    ],
  });
  await assert.rejects(read(signal), /catalog_request_not_approved/);
  assert.equal(launches, 1);
});

test('catalog capture errors, oversized results and cancellation do not expose captured output', async () => {
  const failure = createDeclaredCatalogReader(probe, target, signal, async () => {
    throw new Error('private native error text');
  });
  await assert.rejects(failure(signal), { message: 'catalog_unavailable' });
  const badJson = createDeclaredCatalogReader(probe, target, signal, async () => 'private broken JSON');
  await assert.rejects(badJson(signal), { message: 'catalog_unavailable' });
  const oversized = createDeclaredCatalogReader(probe, target, signal, async () => 'A'.repeat(4_000_001));
  await assert.rejects(oversized(signal), { message: 'catalog_unavailable' });
  const cancelled = AbortSignal.abort(new Error('cancelled'));
  const blocked = createDeclaredCatalogReader(probe, target, cancelled, async () => assert.fail('aborted capture'));
  await assert.rejects(blocked(signal), { message: 'catalog_unavailable' });
});

test('a work plan may describe statically bounded catalog output only alongside a declared operation', () => {
  const operations = ['describe', 'detect', 'openSession', 'startTurn', 'cancel', 'release', 'catalog'];
  const catalogEntry = { id: 'fixture', clientId: 'test', carriers: ['cli'], operations, catalogProbe: probe };
  const parse = (entry) => agentAdapterDeclaration.safeParse({ protocolVersion: 2, adapters: [entry] }).success;
  assert.equal(parse(catalogEntry), true);
  assert.equal(parse({ ...catalogEntry, operations: operations.slice(0, -1) }), false);
  assert.equal(parse({ ...catalogEntry, catalogProbe: { ...probe, args: [''] } }), false);
  assert.equal(parse({ ...catalogEntry, catalogProbe: { ...probe, result: { ...probe.result, list: 'a.b' } } }), false);
});

test('the default catalog capture uses the lightweight neutral process boundary', async (t) => {
  const projectRoot = await realpath(await mkdtemp(join(tmpdir(), 'h9-catalog-cwd-')));
  const saved = process.env.H9_CATALOG_SECRET;
  process.env.H9_CATALOG_SECRET = 'fixture-secret';
  t.after(async () => {
    if (saved === undefined) delete process.env.H9_CATALOG_SECRET;
    else process.env.H9_CATALOG_SECRET = saved;
    await rm(projectRoot, { recursive: true, force: true });
  });
  const script = [
    'if (process.env.H9_CATALOG_SECRET) process.exit(9);',
    'if (process.cwd() === process.env.HOME) process.exit(8);',
    'process.stdout.write(JSON.stringify({ models: [{ slug: process.cwd(), visibility: "list" }] }));',
  ].join('\n');
  const lines = {
    args: ['-e', script],
    result: { list: 'models', fields: ['slug', 'visibility'] },
  };
  const read = createDeclaredCatalogReader(lines, { command: process.execPath, cwd: projectRoot }, signal);
  assert.deepEqual(await read(signal), { models: [{ slug: projectRoot, visibility: 'list' }] });
});
