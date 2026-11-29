import assert from 'node:assert/strict';
import fs from 'node:fs';
import { syncBuiltinESMExports } from 'node:module';
import { dirname, join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { SessionMutex } from '../src/domains/cats/services/agents/invocation/SessionMutex.js';
import { TasteMemoryProjectionWriter } from '../src/domains/memory/taste/TasteMemoryProjectionWriter.js';
import { approveTasteProposal } from '../src/domains/taste/services/approveTasteProposal.js';
import { publishTasteProjection } from '../src/domains/taste/services/GitTastePublisher.js';
import { FileTasteRepository } from '../src/domains/taste/services/TasteRepository.js';
import { createVignetteWriter } from '../src/domains/taste/services/writeVignette.js';
import { InMemoryTasteProposalStore } from '../src/domains/taste/stores/InMemoryTasteProposalStore.js';
import { anchorApproval } from './approval-hub/helpers.js';
import { namedAlphaPathFixture } from './helpers/named-alpha-path-fixture.js';
import { publicTasteApprovalEvidence } from './helpers/taste-source-fixture.js';
import { configureIdentity, createRemoteFixture, git, makeProposal, remoteFile } from './taste-publication-fixtures.js';

function environment(t: TestContext, key: string, value: string | undefined) {
  const before = process.env[key];
  if (value === undefined) delete process.env[key];
  else process.env[key] = value;
  t.after(() => {
    if (before === undefined) delete process.env[key];
    else process.env[key] = before;
  });
}

function localRepository(root: string, source: string, origin: string) {
  fs.mkdirSync(root, { recursive: true });
  git(root, ['init', '--bare', '--initial-branch=main', origin]);
  git(root, ['clone', origin, source]);
  configureIdentity(source);
  fs.mkdirSync(join(source, 'docs/taste'), { recursive: true });
  fs.writeFileSync(join(source, 'docs/taste/index.md'), '# Taste Index\n');
  git(source, ['add', '.']);
  git(source, ['commit', '-m', 'seed synthetic publication']);
  git(source, ['push', 'origin', 'main']);
  return source;
}

function observePublication(t: TestContext, root: string) {
  const trace = join(root, 'publication-trace.jsonl');
  environment(t, 'GIT_TRACE2_EVENT', trace);
  const allocations: string[] = [];
  for (const name of ['mkdtempSync', 'mkdirSync'] as const) {
    const original = fs[name];
    t.mock.method(fs, name, (...args: unknown[]) => {
      allocations.push(String(args[0]));
      return Reflect.apply(original, fs, args);
    });
  }
  syncBuiltinESMExports();
  t.after(() => {
    t.mock.restoreAll();
    syncBuiltinESMExports();
  });
  return {
    allocations,
    commands: () =>
      (fs.existsSync(trace) ? fs.readFileSync(trace, 'utf8').trim().split('\n') : [])
        .filter(Boolean)
        .map((line) => JSON.parse(line))
        .filter((event) => event.event === 'start'),
    clones: () =>
      (fs.existsSync(trace) ? fs.readFileSync(trace, 'utf8').trim().split('\n') : [])
        .filter(Boolean)
        .map((line) => JSON.parse(line))
        .filter((event) => event.event === 'start' && event.argv?.includes('clone')),
  };
}

function unchangedPublication(sourceRoot: string, materialize: (root: string) => 'already-published') {
  return publishTasteProjection({
    sourceRoot,
    branchSuffix: 'synthetic-boundary',
    commitMessage: 'test: synthetic unchanged publication',
    filesToCommit: ['docs/taste/index.md'],
    materialize,
  });
}

test('ordinary disposable publication keeps owner-only directory permissions under umask022', async (t) => {
  environment(t, 'CAT_CAFE_ALPHA_COORDINATES', undefined);
  const previous = process.umask(0o022);
  t.after(() => process.umask(previous));
  const f = createRemoteFixture();
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }));
  let mode: number | undefined;
  await unchangedPublication(f.runtime, (root) => {
    mode = fs.statSync(dirname(root)).mode & 0o777;
    return 'already-published';
  });
  assert.equal(mode, 0o700);
});

test('ordinary runtime-only checkout approves and retires public Taste through its real origin publisher', async (t) => {
  environment(t, 'CAT_CAFE_ALPHA_COORDINATES', undefined);
  const f = createRemoteFixture();
  t.after(() => fs.rmSync(f.root, { recursive: true, force: true }));
  git(f.primary, ['switch', '-c', 'operator/no-main-checkout']);
  const repository = new FileTasteRepository(f.runtime);
  await assert.rejects(repository.canonicalRootAsync(), /checked-out refs\/heads\/main/);
  const written = await createVignetteWriter(repository)(makeProposal());
  const writer = new TasteMemoryProjectionWriter(repository);
  const current = await writer.readCurrent(written.path);
  assert.ok(current);
  const result = await writer.apply({
    ownerUserId: 'user-1',
    sourcePath: written.path,
    command: { action: 'retire', requestId: 'runtime-only-retire', expectedRevision: current.revision },
    recordTargetRevision: () => {},
  });
  assert.equal(result.status, 'retired');
  assert.match(remoteFile(f, written.path), /status: retired/);
  assert.equal((await writer.readCurrent(written.path))?.status, 'retired');
});

function namedRepository(t: TestContext) {
  const f = namedAlphaPathFixture(t);
  const origin = join(f.data, 'origin.git');
  const source = localRepository(f.data, join(f.data, 'source'), origin);
  const scratch = join(f.data, 'scratch');
  fs.mkdirSync(scratch);
  environment(t, 'TMPDIR', scratch);
  return { ...f, origin, source, scratch };
}

async function refusedWithoutPublication(
  t: TestContext,
  f: { root: string; marker?: string },
  publish: () => Promise<unknown>,
) {
  const observed = observePublication(t, f.root);
  let error: unknown;
  try {
    await publish();
  } catch (caught) {
    error = caught;
  }
  t.diagnostic(
    JSON.stringify({
      error: error instanceof Error ? error.message : null,
      clones: observed.clones().length,
      allocations: observed.allocations.length,
      executedOutside: f.marker ? fs.existsSync(f.marker) : undefined,
    }),
  );
  assert.match(error instanceof Error ? error.message : '', /Named Alpha/);
  assert.deepEqual(observed.clones(), []);
  assert.deepEqual(observed.commands(), []);
  assert.deepEqual(observed.allocations, []);
}

test('named shared publication refuses even a fully private Git target before any Git or filesystem work', async (t) => {
  const f = namedRepository(t);
  const before = git(f.root, ['--git-dir', f.origin, 'rev-parse', 'main']);
  await refusedWithoutPublication(t, f, () => unchangedPublication(f.source, () => 'already-published'));
  assert.equal(git(f.root, ['--git-dir', f.origin, 'rev-parse', 'main']), before);
});

test('named publication cannot invoke a configured external post-checkout hook', async (t) => {
  const f = namedRepository(t);
  const marker = join(f.outside, 'hook-called');
  environment(t, 'SYNTHETIC_TASTE_HOOK_MARKER', marker);
  const hooks = join(f.outside, 'hooks');
  fs.mkdirSync(hooks);
  fs.writeFileSync(join(hooks, 'post-checkout'), '#!/bin/sh\nprintf called > "$SYNTHETIC_TASTE_HOOK_MARKER"\n', {
    mode: 0o755,
  });
  git(f.source, ['config', 'core.hooksPath', hooks]);
  assert.equal(git(f.source, ['rev-parse', '--path-format=absolute', '--git-path', 'hooks']), hooks);
  await refusedWithoutPublication(t, { ...f, marker }, () => unchangedPublication(f.source, () => 'already-published'));
  assert.equal(fs.existsSync(marker), false);
});

test('named publication cannot consume a shared external object store', async (t) => {
  const f = namedAlphaPathFixture(t);
  const origin = join(f.data, 'origin.git');
  const external = localRepository(f.outside, join(f.outside, 'object-source'), origin);
  const source = join(f.data, 'source');
  git(f.data, ['clone', '--shared', external, source]);
  git(source, ['remote', 'set-url', 'origin', origin]);
  const alternates = fs.readFileSync(join(source, '.git/objects/info/alternates'), 'utf8');
  assert.ok(alternates.includes(f.outside));
  const scratch = join(f.data, 'scratch');
  fs.mkdirSync(scratch);
  environment(t, 'TMPDIR', scratch);
  await refusedWithoutPublication(t, f, () => unchangedPublication(source, () => 'already-published'));
});

for (const externalTool of ['checker', 'binary']) {
  test(`named JSON publication cannot execute an external ${externalTool}`, async (t) => {
    const f = namedRepository(t);
    const marker = join(f.outside, `${externalTool}-called`);
    environment(t, 'SYNTHETIC_TASTE_TOOL_MARKER', marker);
    const packagePath = join(f.source, 'node_modules/@biomejs/biome/package.json');
    f.write(packagePath, JSON.stringify({ name: '@biomejs/biome', version: '2.4.1' }));
    const checker = join(f.source, 'scripts/check-biome-version.mjs');
    const binary = join(f.source, 'node_modules/.bin/biome');
    f.write(checker, externalTool === 'checker' ? '' : '// synthetic successful version check\n');
    f.write(binary, '#!/bin/sh\nprintf "Version: 2.4.1\\n"\n');
    fs.chmodSync(binary, 0o755);
    if (externalTool === 'checker') {
      const outside = join(f.outside, 'checker.mjs');
      f.write(
        outside,
        'import { writeFileSync } from "node:fs"; writeFileSync(process.env.SYNTHETIC_TASTE_TOOL_MARKER, "called");\n',
      );
      fs.rmSync(checker);
      fs.symlinkSync(outside, checker);
    } else {
      const outside = join(f.outside, 'biome');
      f.write(outside, '#!/bin/sh\nprintf called > "$SYNTHETIC_TASTE_TOOL_MARKER"\nprintf "Version: 2.4.1\\n"\n');
      fs.chmodSync(outside, 0o755);
      fs.rmSync(binary);
      fs.symlinkSync(outside, binary);
    }
    const output = 'docs/taste/synthetic.json';
    await refusedWithoutPublication(t, { ...f, marker }, () =>
      publishTasteProjection({
        sourceRoot: f.source,
        branchSuffix: `synthetic-${externalTool}`,
        commitMessage: 'test: synthetic JSON source',
        filesToCommit: [output],
        materialize: (root) => {
          fs.writeFileSync(join(root, output), '{"synthetic":true}\n');
          return 'changed';
        },
      }),
    );
    assert.equal(fs.existsSync(marker), false);
  });
}

test('named public approval retains the owner decision as pending when shared publication is refused', async (t) => {
  const f = namedRepository(t);
  const store = new InMemoryTasteProposalStore();
  const originRef = { kind: 'message' as const, threadId: 'thread-synthetic', messageId: 'source-synthetic' };
  const proposal = store.create({
    userId: 'default-user',
    catId: 'codex61-sol',
    threadId: originRef.threadId,
    sourceMessageId: originRef.messageId,
    approvalOriginRef: originRef,
    scene: 'Synthetic public scene',
    quote: 'Synthetic owner decision',
    tags: ['synthetic'],
    dimension: 'architecture-aesthetics',
    privacy: 'public',
  });
  await anchorApproval(store, {
    proposalId: proposal.id,
    sourceFeatureId: 'F221',
    ownerUserId: proposal.userId,
    requesterCatId: proposal.catId,
    threadId: proposal.threadId,
    createdAt: proposal.createdAt,
    originRef,
  });
  const before = git(f.root, ['--git-dir', f.origin, 'rev-parse', 'main']);
  const result = await approveTasteProposal(proposal.id, proposal.userId, {
    store,
    lock: new SessionMutex(),
    lockKey: () => 'synthetic-readonly-approval',
    writeVignette: createVignetteWriter(new FileTasteRepository(f.source)),
    ...publicTasteApprovalEvidence(store.get(proposal.id)),
  });
  assert.equal(result.ok, false);
  if (!result.ok) assert.equal(result.reason, 'write_failed');
  assert.equal(store.get(proposal.id)?.status, 'pending');
  assert.equal(git(f.root, ['--git-dir', f.origin, 'rev-parse', 'main']), before);
});
