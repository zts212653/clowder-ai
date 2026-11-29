import assert from 'node:assert/strict';
import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import Fastify from 'fastify';
import { fixture, git, SOURCE } from '../../../scripts/lib/worktree-finish-fixture.mjs';
import { registerCallbackAuthHook } from '../src/routes/callback-auth-prehandler.ts';
import { registerCallbackWorktreeRetirementRoutes } from '../src/routes/callback-worktree-retirement-routes.ts';

const scriptRoot = fileURLToPath(new URL('../../../', import.meta.url));
async function setup(
  t,
  {
    human = false,
    revokedAfter = Infinity,
    merged = false,
    messageInBirthThread = false,
    messageText = 'finish-fixture: Stop #1 as it stands.',
    associatedPages = [[1]],
    secondPrState = 'MERGED',
    secondPrContainsHead = true,
    revokeDuringDiscovery = 0,
  } = {},
) {
  const f = fixture();
  t.after(() => rmSync(f.root, { recursive: true, force: true }));
  const path = f.make();
  const origin = { userId: 'fixture-user', threadId: 'thread_fixture', sourceRef: SOURCE, role: 'author' };
  git(path, 'config', '--worktree', 'catcafe.lifecycle.origin', JSON.stringify(origin));
  if (!human) git(path, 'config', '--worktree', 'catcafe.lifecycle.prSource', 'pr:fixture/repo#1');
  writeFileSync(join(path, 'cancelled.js'), 'original stopped implementation\n');
  git(path, 'add', 'cancelled.js');
  git(path, 'commit', '-qm', 'unmerged version');
  const head = git(path, 'rev-parse', 'HEAD').trim();
  writeFileSync(join(path, '.env.local'), 'ORIGINAL=keep\n');
  const bin = join(f.root, 'bin');
  mkdirSync(bin);
  const pr = {
    state: human ? 'open' : 'closed',
    merged,
    commits: 1,
    base: { repo: { full_name: 'fixture/repo' } },
    head: { sha: head },
  };
  const gh = join(bin, 'gh');
  const evidenceExpiry = join(bin, 'evidence-expiry');
  const associationBody = associatedPages.map((page) => page.map((number) => ({ number, base: pr.base })));
  const secondHead = secondPrContainsHead ? head : 'b'.repeat(40);
  const second = {
    ...pr,
    merged: secondPrState === 'MERGED',
    state: secondPrState === 'OPEN' ? 'open' : 'closed',
    head: { sha: secondHead },
  };
  writeFileSync(
    gh,
    `#!/bin/sh
if [ "$1 $2 $3" = 'api --paginate --slurp' ] && [ '${revokeDuringDiscovery}' -gt 0 ]; then
  countfile="\${0%/*}/discovery-count"
  count=0
  if [ -f "$countfile" ]; then read -r count < "$countfile"; fi
  count=$((count + 1))
  printf '%s\\n' "$count" > "$countfile"
  if [ "$count" -eq '${revokeDuringDiscovery}' ]; then
    : > "\${0%/*}/evidence-expiry"
    sleep 0.3
  fi
fi
case "$1 $2" in
'repo view') echo fixture/repo;;
'api --paginate')
  if [ "$3" = '--slurp' ]; then echo '${JSON.stringify(associationBody)}';
  else case "$3" in */pulls/2/commits) echo '${secondHead}';; *) echo '${head}';; esac; fi;;
*) case "$2" in */pulls/2) echo '${JSON.stringify(second)}';; *) echo '${JSON.stringify(pr)}';; esac;;
esac
`,
  );
  chmodSync(gh, 0o755);
  const oldPath = process.env.PATH;
  process.env.PATH = `${bin}:${oldPath}`;
  t.after(() => {
    process.env.PATH = oldPath;
  });
  const record = {
    invocationId: 'fixture-invocation',
    callbackToken: 'fixture-token',
    catId: 'codex61-sol',
    userId: origin.userId,
    threadId: origin.threadId,
  };
  let verifies = 0;
  const registry = {
    verify: async (id, token) =>
      id === record.invocationId && token === record.callbackToken
        ? { ok: true, record }
        : { ok: false, reason: 'invalid_token' },
    verifyLatest: async () =>
      ++verifies < revokedAfter && (!existsSync(evidenceExpiry) || Date.now() - statSync(evidenceExpiry).mtimeMs < 150)
        ? { ok: true, record }
        : { ok: false, reason: 'invalid_token' },
  };
  const app = Fastify();
  registerCallbackAuthHook(app, registry);
  registerCallbackWorktreeRetirementRoutes(app, {
    registry,
    projectRoot: f.repo,
    scriptRoot,
    messageStore: {
      getById: async () => ({
        id: 'stop',
        threadId: messageInBirthThread ? origin.threadId : 'thread-human',
        userId: origin.userId,
        from: { kind: 'user', userId: origin.userId },
        content: messageText,
      }),
    },
    threadStore: { get: async () => ({ createdBy: origin.userId }) },
    taskStore: {
      get: async (id) => ({
        id,
        userId: origin.userId,
        threadId: origin.threadId,
        ownerCatId: record.catId,
        status: 'done',
      }),
    },
  });
  t.after(() => app.close());
  const input = {
    path,
    sourceRef: SOURCE,
    expectedHead: head,
    confirmUnused: true,
    reason: 'Stopped implementation; no remaining consumer.',
    cancellation: human
      ? {
          kind: 'human-stop-message',
          messageId: 'stop',
          quote: 'Stop #1 as it stands.',
          relatedPr: 'pr:fixture/repo#1',
        }
      : { kind: 'pr-closed-unmerged', prSource: 'pr:fixture/repo#1' },
  };
  const request = (
    payload = input,
    headers = { 'x-invocation-id': record.invocationId, 'x-callback-token': record.callbackToken },
  ) => app.inject({ method: 'POST', url: '/api/callbacks/retire-worktree', headers, payload });
  return { ...f, path, input, request, record, evidenceExpiry };
}

test('real callback auth and native worker archive one closed checkout; exact replay returns the same receipt', async (t) => {
  const f = await setup(t);
  assert.equal((await f.request(f.input, {})).statusCode, 401);
  const alias = await f.request({ ...f.input, path: `${f.path}/` });
  assert.equal(alias.statusCode, 409, alias.body);
  assert.match(alias.json().reason, /canonical worktree path/);
  assert.ok(alias.json().reason.includes(f.path));
  const response = await f.request();
  assert.equal(response.statusCode, 200, response.body);
  const receipt = response.json().receipt;
  assert.equal(receipt.disposition, 'abandoned');
  assert.equal(existsSync(f.path), false);
  assert.equal(readFileSync(join(receipt.archivePath, 'files/.env.local'), 'utf8'), 'ORIGINAL=keep\n');
  assert.deepEqual(f.finish(f.path, { mode: 'check' }), receipt);
  const replay = await f.request();
  assert.equal(replay.statusCode, 200, replay.body);
  assert.deepEqual(replay.json().receipt, receipt);
});

test('the human-stop entry can retire an OPEN proposal using the actual original owner and message', async (t) => {
  const f = await setup(t, { human: true });
  const response = await f.request();
  assert.equal(response.statusCode, 200, response.body);
  assert.equal(response.json().receipt.cancelRef, 'thread:thread-human#stop');
  assert.equal(response.json().receipt.mergedPr, undefined);
});

test('authority revocation after archiving blocks the last native deletion guard and retains recovery materials', async (t) => {
  const f = await setup(t, { revokedAfter: 9 });
  const response = await f.request();
  assert.equal(response.statusCode, 409, response.body);
  assert.match(response.json().reason, /authority/);
  assert.equal(existsSync(f.path), true);
  assert.equal(readFileSync(join(f.path, '.env.local'), 'utf8'), 'ORIGINAL=keep\n');
  assert.ok(response.json().recovery?.archivePath);
  assert.equal(existsSync(join(response.json().recovery.archivePath, 'manifest.json')), true);
  assert.throws(() => f.finish(f.path, { mode: 'check' }), /retained|disposition/);
});

test('authority expiring while the final guard reads PR evidence blocks removal and preserves the recovery archive', async (t) => {
  const f = await setup(t, { revokeDuringDiscovery: 5 });
  const response = await f.request();
  assert.equal(existsSync(f.evidenceExpiry), true, 'the final evidence read must actually start the expiry clock');
  assert.ok(
    Date.now() - statSync(f.evidenceExpiry).mtimeMs >= 150,
    'authority expires during the delayed evidence read',
  );
  assert.equal(response.statusCode, 409, response.body);
  assert.match(response.json().reason, /authority/);
  assert.equal(existsSync(f.path), true);
  assert.equal(readFileSync(join(f.path, '.env.local'), 'utf8'), 'ORIGINAL=keep\n');
  assert.ok(response.json().recovery?.archivePath);
  assert.equal(existsSync(join(response.json().recovery.archivePath, 'manifest.json')), true);
  assert.throws(() => f.finish(f.path, { mode: 'check' }), /retained|disposition/);
});

test('an omitted PR merged to next is blocked at the authenticated entry before archiving or removing the unmerged checkout', async (t) => {
  const f = await setup(t, { human: true, merged: true });
  const omitted = {
    ...f.input,
    cancellation: { kind: 'human-stop-message', messageId: 'stop', quote: 'finish-fixture' },
  };
  const response = await f.request(omitted);
  assert.equal(response.statusCode, 409, response.body);
  assert.match(response.json().reason, /merged/);
  assert.equal(existsSync(f.path), true);
  assert.equal(existsSync(join(f.root, '.worktree-release-archives')), false);
  assert.equal(readFileSync(join(f.path, '.env.local'), 'utf8'), 'ORIGINAL=keep\n');
});

test('same-thread ok-thanks is refused before archive creation by the real authenticated worker entry', async (t) => {
  const f = await setup(t, { human: true, messageInBirthThread: true, messageText: 'ok thanks' });
  const response = await f.request({
    ...f.input,
    cancellation: { kind: 'human-stop-message', messageId: 'stop', quote: 'ok thanks' },
  });
  assert.equal(response.statusCode, 409, response.body);
  assert.match(response.json().reason, /scope|identify|reference/i);
  assert.equal(existsSync(f.path), true);
  assert.equal(existsSync(join(f.root, '.worktree-release-archives')), false);
});

test('a merged or OPEN exact-HEAD PR on a later discovery page blocks closed-bound retirement before archiving', async (t) => {
  for (const secondPrState of ['MERGED', 'OPEN']) {
    const f = await setup(t, { associatedPages: [[1], [2]], secondPrState });
    const response = await f.request();
    assert.equal(response.statusCode, 409, response.body);
    assert.match(response.json().reason, /merged|open/i);
    assert.equal(existsSync(f.path), true);
    assert.equal(existsSync(join(f.root, '.worktree-release-archives')), false);
  }
});

test('a historical merged association without the exact HEAD does not prevent real native retirement', async (t) => {
  const f = await setup(t, { associatedPages: [[1], [2]], secondPrContainsHead: false });
  const response = await f.request();
  assert.equal(response.statusCode, 200, response.body);
  assert.equal(response.json().receipt.disposition, 'abandoned');
  assert.equal(existsSync(f.path), false);
});

test('missing association pages cannot masquerade as a verified empty PR set', async (t) => {
  const f = await setup(t, { associatedPages: [] });
  const response = await f.request();
  assert.equal(response.statusCode, 409, response.body);
  assert.equal(existsSync(f.path), true);
  assert.equal(existsSync(join(f.root, '.worktree-release-archives')), false);
});
