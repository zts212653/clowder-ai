import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import test from 'node:test';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const web = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function loadMemoryGroupVM() {
  const source = await readFile(path.join(web, 'public/pdl-app/chat.js'), 'utf8');
  const start = source.indexOf('function memoryGroupVM(');
  const end = source.indexOf('// A hold notice keeps its actions', start);
  assert.ok(start >= 0 && end > start, 'memoryGroupVM source must be extractable');
  const context = {
    matterEntryVM: (entry) => entry,
    matterDiff: (before, after) => ({ before, after }),
  };
  vm.createContext(context);
  return vm.runInContext(`${source.slice(start, end)}\nmemoryGroupVM`, context);
}

function receiptEntry({ operation, revision, titleChange = null, entries = [] }) {
  return {
    row: {
      itemId: `row-${revision}`,
      target: 'matter',
      statusCode: 200,
      status: 'applied',
      matterWriteRef: { operation, revision },
    },
    write: {
      operation,
      matter: { revision, title: 'Same matter title' },
      recordedAt: '2026-12-05T03:37:00.000Z',
      sourcesChanged: false,
      titleChange,
      descriptionChange: null,
      entries,
      previousEntries: [],
    },
    matter: { matterId: 'matter-1', title: 'Same matter title', entries: [] },
    person: null,
    original: null,
  };
}

test('collapsed memory receipts distinguish title edits and appended entries', async () => {
  const memoryGroupVM = await loadMemoryGroupVM();
  const block = { meta: { memoryGroup: {} } };

  const edit = memoryGroupVM(
    block,
    {
      rows: [
        receiptEntry({
          operation: 'edit',
          revision: 98,
          titleChange: { before: 'Old title', after: 'Same matter title' },
        }),
      ],
    },
    'thread-1',
    'group-edit',
  ).rows[0].write;

  const append = memoryGroupVM(
    block,
    {
      rows: [receiptEntry({ operation: 'append', revision: 99, entries: [{ entryId: 'source-1' }] })],
    },
    'thread-1',
    'group-append',
  ).rows[0].write;

  assert.equal(edit.op, 'edit');
  assert.equal(edit.revision, 98);
  assert.equal(edit.titleChanged, true);
  assert.equal(edit.entryCount, 0);
  assert.equal(edit.hasEntries, false);

  assert.equal(append.op, 'append');
  assert.equal(append.revision, 99);
  assert.equal(append.titleChanged, false);
  assert.equal(append.entryCount, 1);
  assert.equal(append.hasEntries, true);
});

test('collapsed theme and translations expose the write summary and revision', async () => {
  const theme = await readFile(path.join(web, 'public/pdl/themes/default/theme.yaml'), 'utf8');
  const groupStart = theme.indexOf('id: "@rich.group.key"');
  const subStart = theme.indexOf('                    sub:', groupStart);
  const actsStart = theme.indexOf('                    acts:', subStart);
  const collapsed = theme.slice(subStart, actsStart);

  assert.match(collapsed, /memoryGroup\.titleUpdated/);
  assert.match(collapsed, /memoryGroup\.appendedEntries/);
  assert.match(collapsed, /memoryGroup\.revision/);
  assert.match(collapsed, /@write\.titleChanged/);
  assert.match(collapsed, /@write\.hasEntries/);

  for (const locale of ['en', 'zh']) {
    const catalog = JSON.parse(
      await readFile(
        path.join(web, `public/pdl/themes/default/i18n/${locale}/chat.json`),
        'utf8',
      ),
    );
    assert.equal(typeof catalog.memoryGroup.titleUpdated, 'string');
    assert.match(catalog.memoryGroup.appendedEntries, /\{0\}/);
    assert.match(catalog.memoryGroup.revision, /\{0\}/);
  }
});
