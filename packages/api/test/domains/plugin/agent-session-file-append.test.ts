import assert from 'node:assert/strict';
import { appendFile, mkdir, mkdtemp, realpath, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { captureAgentSessionFileAppend } from '../../../src/domains/plugin/declared/agent-adapter/history/agent-session-file-append.js';

test('session append pins the selected root and exposes no prior rows for a shared native ID', async (t) => {
  const scratch = await realpath(await mkdtemp(join(tmpdir(), 'agent-turn-append-')));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const resumedId = 'saved-id';
  const roots = ['a', 'b'].map((root) => join(scratch, root));
  for (const [index, root] of roots.entries()) {
    await mkdir(join(root, 'day'), { recursive: true });
    await writeFile(join(root, 'day', 'record-saved-id.jsonl'), `header-${index}\nold private line\n`);
  }
  for (const [index, root] of roots.entries()) {
    const capture = await captureAgentSessionFileAppend({ root, resumedId, suffix: '.jsonl', signal: t.signal });
    assert.ok(capture);
    const file = join(root, 'day', 'record-saved-id.jsonl');
    await appendFile(file, `new-${index}\n`);
    const evidence = await capture(resumedId, Date.now());
    assert.equal(evidence?.header, `header-${index}`);
    assert.equal(evidence?.appended, `new-${index}\n`);
    assert.equal(await capture('foreign', Date.now()), undefined);
  }
});

test('session append denies duplicate files, swapped file identity and oversized writes', async (t) => {
  const root = await realpath(await mkdtemp(join(tmpdir(), 'agent-turn-append-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const resumedId = 'saved-id';
  const params = { root, resumedId, suffix: '.jsonl', signal: t.signal };
  const file = join(root, 'record-saved-id.jsonl');
  await writeFile(file, 'header\n');
  const capture = await captureAgentSessionFileAppend(params);
  assert.ok(capture);
  await appendFile(file, 'x'.repeat(256 * 1024) + '\n');
  assert.equal(await capture(resumedId, Date.now()), undefined);
  const duplicate = join(root, 'duplicate-saved-id.jsonl');
  await writeFile(duplicate, 'other header\n');
  assert.equal(await captureAgentSessionFileAppend(params), undefined);
  await rename(duplicate, join(root, 'retired'));
  await rename(file, join(root, 'original'));
  await writeFile(file, 'header\nnew\n');
  assert.equal(await capture(resumedId, Date.now()), undefined);
});
