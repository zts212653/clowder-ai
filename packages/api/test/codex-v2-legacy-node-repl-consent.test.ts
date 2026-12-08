import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, readdir, realpath, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { setTimeout } from 'node:timers/promises';
import { promisify } from 'node:util';
import type { RuntimeInteractionCardRef, RuntimeInteractionRequest } from '@cat-cafe/shared';
import Fastify from 'fastify';
import { requireLegacyNodeReplConsent } from '../src/domains/runtime-interaction/codex-node-repl-migration-consent.js';
import { RuntimeInteractionService } from '../src/domains/runtime-interaction/RuntimeInteractionService.js';
import { InMemoryRuntimeInteractionStore } from '../src/domains/runtime-interaction/stores/InMemoryRuntimeInteractionStore.js';
import { runtimeInteractionRoutes } from '../src/routes/runtime-interaction-routes.js';
import { makePrivateAgentTestDirectory } from './helpers/private-agent-test-directory.js';

const sha = (value: string) => createHash('sha256').update(value).digest('hex');

test(
  'the Windows Node REPL admission checks the original executable once and fences changed inputs',
  {
    skip: process.platform !== 'win32',
  },
  async (t) => {
    const root = await realpath(makePrivateAgentTestDirectory('codex-repl-wrapper-'));
    const installed = join(root, 'WindowsApps', 'OpenAI.Codex_1.0.0.0_x64__2p2nqsd0c76g0');
    const program = join(installed, 'app', 'resources', 'cua_node', 'bin', 'node_repl.exe');
    await mkdir(dirname(program), { recursive: true });
    await writeFile(program, 'synthetic executable bytes');
    let storeReads = 0;
    const childProcess = createRequire(import.meta.url)('node:child_process') as typeof import('node:child_process');
    const { execFile } = childProcess;
    childProcess.execFile = Object.assign(
      () => {
        throw new Error('Unexpected direct PowerShell call');
      },
      {
        [promisify.custom]: async () => {
          storeReads++;
          return { stdout: installed, stderr: '' };
        },
      },
    ) as typeof childProcess.execFile;
    syncBuiltinESMExports();
    t.after(async () => {
      childProcess.execFile = execFile;
      syncBuiltinESMExports();
      await rm(root, { recursive: true, force: true, maxRetries: 3 });
    });

    const moduleUrl = new URL('../src/config/codex-native-repl-admission.ts', import.meta.url);
    const { admitCodexNativeRepl } = await import(moduleUrl.href);
    const env = Object.fromEntries(
      [
        'BROWSER_USE_AVAILABLE_BACKENDS',
        'BROWSER_USE_CODEX_APP_BUILD_FLAVOR',
        'BROWSER_USE_CODEX_APP_VERSION',
        'BROWSER_USE_TINYSKY_ENABLED',
        'CODEX_CLI_PATH',
        'CODEX_HOME',
        'NODE_REPL_INSTRUCTIONS_USE_CASE_BROWSER',
        'NODE_REPL_INSTRUCTIONS_USE_CASE_CHROME',
        'NODE_REPL_INSTRUCTIONS_USE_CASE_COMPUTER_USE',
        'NODE_REPL_NATIVE_PIPE_CONNECT_TIMEOUT_MS',
        'NODE_REPL_NODE_MODULE_DIRS',
        'NODE_REPL_NODE_PATH',
        'NODE_REPL_TRUSTED_CODE_PATHS',
        'NODE_REPL_TRUSTED_SERVICES',
        'NODE_REPL_UNTRUSTED_ENV_ALLOWLIST',
        'SKY_CUA_NATIVE_PIPE',
        'SKY_CUA_NATIVE_PIPE_DIRECTORY',
      ].map((name) => [name, 'synthetic']),
    );
    const cwd = await realpath(process.cwd());
    const source = {
      args: [],
      capabilityId: 'node_repl',
      command: program,
      enabled: true,
      env,
      legacyCodexDiscovery: true as const,
      name: 'node_repl',
      source: 'external' as const,
    };
    const helperPath = join(root, 'signed-node-repl-helper.mjs');
    const granted = await admitCodexNativeRepl(source, cwd, helperPath);
    assert.equal(storeReads, 1);
    assert.equal(granted.binaryDigest, sha('synthetic executable bytes'));
    assert.equal(granted.recipe.command, program);
    assert.equal(granted.recipe.helper, helperPath);
    assert.ok(Object.values(granted.recipe.slots).every((slot) => slot.startsWith('CLOWDER_NATIVE_MCP_SLOT_')));
    assert.ok(Object.values(granted.env).every((value) => value === 'synthetic'));
    assert.doesNotMatch(JSON.stringify(granted.recipe), /synthetic/);
    assert.equal(await granted.isCurrent(source), true);
    assert.equal(await granted.isCurrent({ ...source, env: { ...env, NODE_REPL_NODE_PATH: 'changed' } }), false);
    const other = program.replace('_1.0.0.0_', '_2.0.0.0_');
    await mkdir(dirname(other), { recursive: true });
    await writeFile(other, 'synthetic executable bytes');
    assert.equal(await granted.isCurrent({ ...source, command: other }), false);
    const moved = join(root, 'different-physical-bin');
    await rename(dirname(program), moved);
    await symlink(moved, dirname(program), 'junction');
    assert.equal(await granted.isCurrent(source), false);
    assert.equal(storeReads, 1);
  },
);

test('the exact owner card gates legacy Node REPL and rejects a changed frozen value', async (t) => {
  const root = makePrivateAgentTestDirectory('codex-repl-consent-');
  const originalData = process.env.CAT_CAFE_DATA_DIR;
  process.env.CAT_CAFE_DATA_DIR = root;
  const app = Fastify();
  const signal = new AbortController();
  t.after(async () => {
    signal.abort();
    if (originalData === undefined) delete process.env.CAT_CAFE_DATA_DIR;
    else process.env.CAT_CAFE_DATA_DIR = originalData;
    await app.close();
    await rm(root, { recursive: true, force: true, maxRetries: 3 });
  });
  let published: { request: RuntimeInteractionRequest; cardRef: RuntimeInteractionCardRef } | undefined;
  let count = 0;
  const service = new RuntimeInteractionService({
    store: new InMemoryRuntimeInteractionStore(),
    hostEpoch: 'host-fixture',
    cardPublisher: {
      prepare: async (request) => ({
        threadId: request.owner.threadId,
        messageId: 'message-' + request.interactionId,
        blockId: 'runtime-interaction:' + request.interactionId,
      }),
      publish: async (request, cardRef) => {
        published = { request, cardRef };
        count++;
      },
      isLive: async () => true,
    },
  });
  await app.register(runtimeInteractionRoutes, { service });
  let current = sha('NODE_REPL_NODE_PATH=owned-original');
  const initial = {
    owner: { userId: 'owner-a', catId: 'codex-fixture', invocationId: 'turn-first', threadId: 'thread-a' },
    projectRoot: root,
    cwd: join(root, 'worktree-a'),
    profileRevision: sha('native-profile'),
    fingerprint: current,
    binaryDigest: sha('native-exe'),
    port: service,
    signal: signal.signal,
    async assertCurrent() {
      assert.equal(current, initial.fingerprint, 'saved legacy description changed');
    },
  };
  const decide = async (choice: 'retain' | 'decline', expectedFingerprint = current) => {
    for (let attempt = 0; attempt < 100 && !published; attempt++) await setTimeout(10);
    assert.ok(published);
    const { request, cardRef } = published;
    published = undefined;
    const path = '/api/runtime-interactions/' + request.interactionId;
    assert.equal(request.kind, 'approval');
    assert.equal(request.provider.method, 'node_repl/migration');
    assert.equal(request.provider.requestId, expectedFingerprint);
    assert.ok(request.description?.includes(initial.binaryDigest));
    assert.ok(request.description?.includes('NODE_REPL_NODE_PATH'));
    assert.ok(!JSON.stringify(request).includes('owned-original'));
    const payload = { cardRef, response: { kind: 'decision', decisionId: choice } };
    assert.equal(
      (await app.inject({ method: 'POST', url: path + '/respond', headers: { 'x-cat-cafe-user': 'owner-b' }, payload }))
        .statusCode,
      404,
    );
    assert.equal(
      (
        await app.inject({
          method: 'POST',
          url: path + '/respond',
          headers: { 'x-cat-cafe-user': request.owner.userId },
          payload,
        })
      ).statusCode,
      200,
    );
  };
  let authorized = false;
  const allowing = requireLegacyNodeReplConsent(initial).then(() => (authorized = true));
  void allowing.catch(() => {});
  assert.equal(authorized, false);
  assert.deepEqual(await readdir(root), []);
  await decide('retain');
  await allowing;
  await requireLegacyNodeReplConsent({ ...initial, owner: { ...initial.owner, invocationId: 'turn-next' } });
  assert.equal(count, 1);

  current = sha('NODE_REPL_NODE_PATH=changed-after-approval');
  await assert.rejects(requireLegacyNodeReplConsent({ ...initial, fingerprint: current }), /changed or rejected/);
  await assert.rejects(requireLegacyNodeReplConsent(initial), /saved legacy description changed/);
  assert.equal(count, 1);

  current = initial.fingerprint;
  const denial = { ...initial, owner: { ...initial.owner, catId: 'second-role', invocationId: 'deny-turn' } };
  const denied = assert.rejects(requireLegacyNodeReplConsent(denial), /owner rejected/);
  await decide('decline');
  await denied;
  await assert.rejects(requireLegacyNodeReplConsent(denial), /changed or rejected/);
  assert.equal(count, 2);

  const worktreeFingerprint = sha('owned-config-at-worktree-b');
  const differentWorktree = {
    ...initial,
    owner: { ...initial.owner, invocationId: 'turn-worktree-b', threadId: 'thread-b' },
    cwd: join(root, 'worktree-b'),
    fingerprint: worktreeFingerprint,
    async assertCurrent() {},
  };
  let otherAuthorized = false;
  const reviewOtherWorktree = requireLegacyNodeReplConsent(differentWorktree).then(() => (otherAuthorized = true));
  void reviewOtherWorktree.catch(() => {});
  assert.equal(otherAuthorized, false);
  await decide('retain', worktreeFingerprint);
  await reviewOtherWorktree;
  await requireLegacyNodeReplConsent(initial);
  await requireLegacyNodeReplConsent(differentWorktree);
  assert.equal(count, 3);
});
