import './helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { catRegistry } from '@cat-cafe/shared';
import { renderFrozenL0Input } from '@cat-cafe/shared/l0-input';
import { compileL0ViaSubprocess } from '../dist/domains/cats/services/agents/providers/l0-compiler.js';
import { captureInvocationL0Input } from '../dist/domains/cats/services/agents/providers/l0-input-capture.js';
import { InMemoryTurnExecutionStore } from '../dist/domains/cats/services/stores/memory/InMemoryTurnExecutionStore.js';
import {
  codexBackgroundToolPolicy,
  invokeCodexBackground,
} from '../dist/domains/plugin/declared/agent-adapter-native/codex/agent-adapter-codex-v2-watcher-launch.js';
import { createScheduledReadOnlyMemberProvider } from '../dist/domains/plugin/member-sessions/detached/detached-provider-execution.js';

const repoRoot = fileURLToPath(new URL('../../../', import.meta.url));
function isolate(t) {
  const root = mkdtempSync(join(tmpdir(), 'review-l0-regression-'));
  const keys = [
    'HOME',
    'USERPROFILE',
    'CODEX_HOME',
    'CODEX_SQLITE_HOME',
    'CAT_CAFE_DATA_DIR',
    'CAT_TEMPLATE_PATH',
    'CAT_CAFE_CONFIG_ROOT',
    'CAT_CAFE_GLOBAL_CONFIG_ROOT',
    'CLAUDE_CONFIG_DIR',
  ];
  const old = new Map(keys.map((key) => [key, process.env[key]]));
  const cwd = process.cwd();
  keys.forEach((key) => {
    process.env[key] = root;
  });
  process.env.CAT_TEMPLATE_PATH = join(root, 'cat-template.json');
  copyFileSync(join(repoRoot, 'cat-template.json'), join(root, 'cat-template.json'));
  t.after(() => {
    process.chdir(cwd);
    old.forEach((value, key) => {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    });
    console.log('retained reviewer fixture', root);
  });
  return root;
}
test('the actual curation owner reaches the plugin port with frozen L0', async (t) => {
  const root = isolate(t);
  const all = catRegistry.getAllConfigs();
  const id = 'review-l0-curator';
  catRegistry.register(id, {
    ...all.codex,
    id,
    configurationSource: 'native_tool',
    accountRef: undefined,
    relationshipKey: 'review-l0',
    defaultModel: 'fixture-model',
  });
  t.after(() => {
    catRegistry.reset();
    Object.entries(all).forEach(([id, config]) => catRegistry.register(id, config));
  });
  const executions = new InMemoryTurnExecutionStore();
  let invocationId;
  const provider = createScheduledReadOnlyMemberProvider({
    projectRoot: root,
    resolveBinding(catId) {
      assert.equal(catId, id);
      return {
        identity: 'fixture-binding',
        modelId: 'fixture-model',
        catConfig: catRegistry.tryGet(id).config,
        options: { toolExecutionPolicy: codexBackgroundToolPolicy },
        assertCurrent() {},
        service: {
          async *invoke(backgroundPrompt, scoped) {
            invocationId = scoped.invocationId;
            assert.equal(backgroundPrompt, 'isolated summary fixture');
            assert.equal(scoped.auditContext.userId, 'native-task-owner');
            assert.equal(scoped.frozenL0Input.catId, id);
            assert.ok(scoped.systemPrompt.includes(renderFrozenL0Input(scoped.frozenL0Input)));
            assert.ok(scoped.systemPrompt.endsWith('summarize'));
            assert.equal(scoped.toolExecutionPolicy, codexBackgroundToolPolicy);
            yield { type: 'text', content: 'isolated summary', catId: id, timestamp: Date.now() };
            yield { type: 'done', catId: id, timestamp: Date.now() };
          },
        },
      };
    },
    invoke({ ownerUserId, sourceThreadId }, catId, service, prompt, options, assertCurrent) {
      return invokeCodexBackground(
        {
          purpose: 'summarize',
          ownerUserId,
          sourceThreadId,
          auditThreadId: 'audit-thread',
          executions,
          async createJob({ execution }) {
            return {
              execution,
              async close() {
                return true;
              },
              clearEvidence() {},
            };
          },
        },
        catId,
        service,
        prompt,
        options,
        assertCurrent,
      );
    },
  });
  const result = await provider
    .resolve('native-task-owner', { threadId: 'synthetic-source', catId: id }, async () => {})
    .run({ prompt: 'isolated summary fixture', instructions: 'summarize' }, t.signal);
  assert.equal(result.success, true);
  assert.equal(result.text, 'isolated summary');
  assert.equal(executions.get(invocationId)?.status, 'succeeded');
  assert.ok(executions.get(invocationId)?.providerTeardownAt);
});
test('freezing an external task retains the existing Host workflow overlay source', async (t) => {
  const root = isolate(t);
  const project = join(root, 'work');
  mkdirSync(join(root, '.cat-cafe', 'prompt-overlays'), { recursive: true });
  mkdirSync(project);
  writeFileSync(join(root, 'pnpm-workspace.yaml'), 'packages: []\n');
  const member = catRegistry.getOrThrow('codex').config;
  writeFileSync(
    join(root, '.cat-cafe', 'prompt-overlays', 'workflow-triggers.local.yaml'),
    JSON.stringify({ [member.breedId ?? 'codex']: 'HOST_PRIVATE_WORKFLOW_CANARY' }),
  );
  process.chdir(root);
  const diagnostic = await compileL0ViaSubprocess({
    catId: 'codex',
    userId: 'isolated-owner',
    cwd: root,
    dataDir: root,
  });
  const snapshot = captureInvocationL0Input({
    catId: 'codex',
    catConfig: member,
    userId: 'isolated-owner',
    profileRepository: { profileDir: () => root },
  });
  const frozen = await compileL0ViaSubprocess({
    catId: 'codex',
    userId: 'isolated-owner',
    cwd: project,
    frozenInput: snapshot,
    requireFrozenInput: true,
  });
  assert.ok(diagnostic.includes('HOST_PRIVATE_WORKFLOW_CANARY'));
  assert.ok(
    frozen.includes('HOST_PRIVATE_WORKFLOW_CANARY'),
    'Frozen invocation lost the existing Host workflow overlay',
  );
});

test('owner invocation captures governance without resolving the legacy local owner context', async (t) => {
  const root = isolate(t);
  const catId = 'codex';
  const catConfig = catRegistry.getOrThrow(catId).config;
  const frozenInput = captureInvocationL0Input({ catId, catConfig, userId: 'isolated-owner' });
  const body = await compileL0ViaSubprocess({ catId, cwd: root, frozenInput, requireFrozenInput: true });

  assert.equal(frozenInput.variables.USER_CAPSULE, '');
  assert.match(body, /@codex/);
  assert.doesNotMatch(body, /主人画像/);
});

test('public native capture renders without consulting owner catalog, profile or workflow data', async (t) => {
  const root = isolate(t);
  process.env.CAT_TEMPLATE_PATH = join(root, 'absent-owner-catalog.json');
  const snapshot = captureInvocationL0Input({
    catId: 'public-native-consumer',
    projection: 'public',
    profileRepository: { profileDir: () => assert.fail('public capture read an owner profile') },
  });
  assert.deepEqual(Object.keys(snapshot.variables), ['PUBLIC_IDENTITY_BLOCK']);
  const body = await compileL0ViaSubprocess({
    catId: 'public-native-consumer',
    projection: 'public',
    frozenInput: snapshot,
    requireFrozenInput: true,
  });
  assert.match(body, /@public-native-consumer/);
  assert.doesNotMatch(body, /HOST_PRIVATE_WORKFLOW_CANARY|主人画像|队友名册/);
});
