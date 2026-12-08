import assert from 'node:assert/strict';
import { copyFileSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join, resolve } from 'node:path';
import { test } from 'node:test';
import { catRegistry, createCatId } from '@cat-cafe/shared';
import { getRegisteredAcpConfig, loadCatConfig, toAllCatConfigs } from '../src/config/cat-config-loader.js';
import { createRuntimeCat } from '../src/config/runtime-cat-catalog.js';
import {
  type InvocationDeps,
  invokeSingleCat,
} from '../src/domains/cats/services/agents/invocation/invoke-single-cat.js';
import { ContextEpochOwner } from '../src/domains/cats/services/session/context/ContextEpochOwner.js';
import { InMemoryContextEpochStore } from '../src/domains/cats/services/stores/ports/ContextEpochStore.js';
import { SessionChainStore } from '../src/domains/cats/services/stores/ports/SessionChainStore.js';
import { ThreadStore } from '../src/domains/cats/services/stores/ports/ThreadStore.js';
import type { AgentMessage, AgentServiceOptions } from '../src/domains/cats/services/types.js';
import { openCodeV2CanaryRoleRef } from '../src/domains/plugin/declared/agent-adapter-native/opencode-run-json-role.js';

for (const [id, config] of Object.entries(toAllCatConfigs(loadCatConfig('../../cat-template.json'))))
  if (!catRegistry.has(id)) catRegistry.register(id, config);
const openCodeRef = 'plugin:official.agent-opencode/opencode';
const bindings = {
  cli: { clientId: 'opencode', carrier: 'cli' },
  defaultPlugin: { clientId: 'opencode', carrier: 'cli', agentProvider: undefined, configurationSource: 'native_tool' },
  opencode: { clientId: 'opencode', carrier: 'acp', agentProvider: openCodeRef },
  nested: { clientId: 'opencode', carrier: 'acp', agentProvider: undefined },
  cleared: { clientId: 'opencode', carrier: 'acp', agentProvider: null },
  other: { clientId: 'opencode', carrier: 'acp', agentProvider: 'plugin:official.agent-opencode/other' },
  generic: { clientId: 'acp', carrier: 'acp', agentProvider: 'plugin:fixture.acp/session' },
} as const;

async function run(
  imported: boolean,
  workspace: 'same' | 'different' | 'unknown',
  options: { binding?: keyof typeof bindings; fresh?: boolean; failure?: 'missing' | 'malformed' } = {},
) {
  const binding = options.binding ?? 'cli';
  const catId = createCatId(`f322-opencode-workspace-${binding}`);
  if (!catRegistry.has(catId))
    catRegistry.register(catId, {
      ...catRegistry.getOrThrow('codex').config,
      id: catId,
      ...bindings[binding],
      defaultModel: 'anthropic/claude-sonnet-4-5',
      mcpSupport: false,
      cli: { command: 'opencode', outputFormat: 'ndjson' },
    });
  const root = realpathSync(mkdtempSync(join(tmpdir(), 'f322-oc-workspace-')));
  copyFileSync('../../cat-template.json', join(root, 'cat-template.json'));
  mkdirSync(join(root, '.cat-cafe'));
  writeFileSync(join(root, '.cat-cafe', 'capabilities.json'), '{"version":2,"capabilities":[]}');
  if (binding === 'nested' || binding === 'cleared' || binding === 'other') {
    createRuntimeCat(root, {
      catId,
      name: catId,
      displayName: catId,
      avatar: '/avatars/family/opencode.png',
      color: { primary: '#123456', secondary: '#abcdef' },
      mentionPatterns: [`@${catId}`],
      roleDescription: 'OpenCode legacy binding fixture',
      ...bindings[binding],
      configurationSource: 'native_tool',
      defaultModel: '',
      mcpSupport: false,
      acp: { agentProvider: openCodeRef, command: 'plugin-agent', startupArgs: [] },
    });
    assert.equal(getRegisteredAcpConfig(catId, root)?.agentProvider, openCodeRef);
  }
  const priorConfigRoot = process.env.CAT_CAFE_CONFIG_ROOT;
  process.env.CAT_CAFE_CONFIG_ROOT = root;
  const priorRoots = process.env.PROJECT_ALLOWED_ROOTS;
  process.env.PROJECT_ALLOWED_ROOTS = [
    root,
    resolve('../..'),
    process.env.CAT_CAFE_WORKSPACE_ROOT,
    process.env.CAT_CAFE_RUNTIME_ROOT,
  ]
    .filter(Boolean)
    .join(delimiter);
  const threads = new ThreadStore();
  const thread = threads.create('u');
  threads.updateProjectPath(thread.id, root);
  const sessions = new SessionChainStore();
  const cliSessionId = options.fresh ? undefined : 'ses_original';
  const failure = options.failure;
  const record = sessions.create({ threadId: thread.id, userId: 'u', catId, cliSessionId });
  sessions.update(record.id, {
    ...(workspace === 'unknown' ? {} : { workingDirectory: workspace === 'same' ? root : join(root, 'old-location') }),
    ...(imported
      ? {
          externalImport: {
            cliSessionId: 'ses_original',
            clientId: 'opencode' as const,
            projectPath: root,
            firstPrompt: 'Original task',
            lastActivityAt: 1,
            importedAt: 2,
          },
        }
      : {}),
  });
  const inputs: AgentServiceOptions[] = [];
  const output: AgentMessage[] = [];
  let deletes = 0;
  const deps = {
    registry: {
      create: () => ({ invocationId: 'f322-oc-workspace', callbackToken: 'test' }),
      verify: async () => ({ ok: false }),
    },
    sessionManager: {
      get: async () => cliSessionId,
      getOrCreate: async () => ({}),
      store: async () => {},
      delete: async () => {
        deletes++;
      },
      resolveWorkingDirectory: () => root,
    },
    threadStore: threads,
    sessionChainStore: sessions,
    apiUrl: 'http://127.0.0.1:1',
    contextEpochOwner: new ContextEpochOwner(new InMemoryContextEpochStore()),
  } as unknown as InvocationDeps;
  const service = {
    ...(binding === 'defaultPlugin'
      ? { implementationSnapshot: () => ({ key: openCodeV2CanaryRoleRef, generation: 'isolated-fixture' }) }
      : {}),
    l0CompilerFn: async ({ outPath }: { outPath?: string }) => {
      if (outPath) writeFileSync(outPath, 'Current test identity');
      return 'Current test identity';
    },
    async *invoke(_prompt: string, options?: AgentServiceOptions) {
      assert.ok(options);
      inputs.push(options);
      if (options.sessionId && failure) {
        yield {
          type: 'error' as const,
          catId,
          error: failure === 'missing' ? 'Session not found' : 'malformed_toolcall: incomplete arguments',
          timestamp: Date.now(),
        };
        yield { type: 'done' as const, catId, timestamp: Date.now() };
        return;
      }
      yield {
        type: 'session_init' as const,
        catId,
        sessionId: options.sessionId ?? 'ses_FRESH',
        timestamp: Date.now(),
      };
      yield { type: 'done' as const, catId, timestamp: Date.now() };
    },
  };
  try {
    for await (const message of invokeSingleCat(deps, {
      catId,
      threadId: thread.id,
      userId: 'u',
      prompt: 'Continue the original task',
      service,
      capacitySnapshot: {
        capacity: {
          windowTokens: 0,
          inputCeilingTokens: 0,
          source: 'unresolved',
          provenance: 'test',
          actionable: false,
        },
        capability: {
          provider: 'test',
          carrier: 'test',
          reportsRuntimeWindow: false,
          authoritativeUsage: false,
          nativeWindowControl: false,
          nativeCompressionControl: false,
          observesCompression: false,
          reason: 'test',
        },
      },
    }))
      output.push(message);
    return {
      inputs,
      output,
      deletes,
      originalId: sessions.get(record.id)?.cliSessionId,
      fresh: sessions.getByCliSessionId('ses_FRESH'),
    };
  } finally {
    if (priorConfigRoot === undefined) delete process.env.CAT_CAFE_CONFIG_ROOT;
    else process.env.CAT_CAFE_CONFIG_ROOT = priorConfigRoot;
    if (priorRoots === undefined) delete process.env.PROJECT_ALLOWED_ROOTS;
    else process.env.PROJECT_ALLOWED_ROOTS = priorRoots;
    rmSync(root, { recursive: true, force: true });
  }
}

test('an imported OpenCode session resumes its original native ID in the original workspace', async () => {
  const result = await run(true, 'same');
  assert.equal(result.inputs.length, 1, JSON.stringify(result.output.filter((m) => m.type === 'error')));
  assert.equal(result.inputs[0].sessionId, 'ses_original');
  assert.equal(result.inputs[0].requireExactResume, true);
});
for (const workspace of ['different', 'unknown'] as const) {
  test(`an imported OpenCode session with ${workspace} workspace fails before fresh-start or binding deletion`, async () => {
    const result = await run(true, workspace);
    assert.equal(result.inputs.length, 0);
    assert.equal(result.deletes, 0);
    assert.equal(result.originalId, 'ses_original');
    assert.equal(result.fresh, null);
    assert.ok(result.output.some((m) => m.type === 'error' && m.error?.includes('imported OpenCode session')));
  });
  test(`ordinary OpenCode recovery still starts fresh for a ${workspace} workspace`, async () => {
    const result = await run(false, workspace);
    assert.equal(result.inputs.length, 1, JSON.stringify(result.output.filter((m) => m.type === 'error')));
    assert.equal(result.inputs[0].sessionId, undefined);
    assert.equal(result.deletes, 1);
  });
  test(`the saved OpenCode ACP binding keeps its old ID when the workspace is ${workspace}`, async () => {
    const result = await run(false, workspace, { binding: 'opencode' });
    assert.equal(result.inputs.length, 0);
    assert.equal(result.deletes, 0);
    assert.equal(result.originalId, 'ses_original');
    assert.equal(result.fresh, null);
    assert.ok(
      result.output.some((message) => message.type === 'error' && message.error?.includes('saved OpenCode session')),
    );
  });
}

test('the effective default Run JSON adapter uses the old ID only in the owning workspace', async () => {
  const accepted = await run(false, 'same', { binding: 'defaultPlugin' });
  assert.deepEqual(
    accepted.inputs.map((input) => [input.sessionId, input.requireExactResume]),
    [['ses_original', true]],
  );
  assert.equal(accepted.originalId, 'ses_original');
  const wrongWorkspace = await run(false, 'different', { binding: 'defaultPlugin' });
  assert.equal(wrongWorkspace.inputs.length, 0);
  assert.equal(wrongWorkspace.deletes, 0);
  assert.equal(wrongWorkspace.originalId, 'ses_original');
  const missingId = await run(false, 'same', { binding: 'defaultPlugin', failure: 'missing' });
  assert.deepEqual(
    missingId.inputs.map((input) => input.sessionId),
    ['ses_original'],
  );
  assert.equal(missingId.deletes, 0);
  assert.equal(missingId.originalId, 'ses_original');
  assert.equal(missingId.fresh, null);
});

test('the saved OpenCode ACP binding sends an ordinary old ID with exact resume in the original workspace', async () => {
  const result = await run(false, 'same', { binding: 'opencode' });
  assert.equal(result.inputs.length, 1, JSON.stringify(result.output.filter((message) => message.type === 'error')));
  assert.equal(result.inputs[0].sessionId, 'ses_original');
  assert.equal(result.inputs[0].requireExactResume, true);
  assert.equal(result.originalId, 'ses_original');
});

test('a legacy member with only its nested OpenCode ACP binding still requires exact resume', async () => {
  const result = await run(false, 'same', { binding: 'nested' });
  assert.equal(result.inputs.length, 1);
  assert.equal(result.inputs[0].sessionId, 'ses_original');
  assert.equal(result.inputs[0].requireExactResume, true);
});

test('a nested OpenCode ACP binding preserves its old ID if the workspace cannot be verified', async () => {
  const result = await run(false, 'unknown', { binding: 'nested' });
  assert.equal(result.inputs.length, 0);
  assert.equal(result.deletes, 0);
  assert.equal(result.originalId, 'ses_original');
});

for (const binding of ['cleared', 'other'] as const) {
  test(`the ${binding} top-level provider takes precedence over the nested OpenCode reference`, async () => {
    const result = await run(false, 'same', { binding });
    assert.equal(result.inputs.length, 1);
    assert.equal(result.inputs[0].sessionId, 'ses_original');
    assert.equal(result.inputs[0].requireExactResume, undefined);
  });
}

for (const failure of ['missing', 'malformed'] as const) {
  test(`the saved OpenCode ACP binding does not retry fresh after a ${failure} resume failure`, async () => {
    const result = await run(false, 'same', { binding: 'opencode', failure });
    assert.deepEqual(
      result.inputs.map((input) => input.sessionId),
      ['ses_original'],
    );
    assert.equal(result.deletes, 0);
    assert.equal(result.originalId, 'ses_original');
    assert.equal(result.fresh, null);
    assert.ok(result.output.some((message) => message.type === 'error'));
  });
}

test('a saved OpenCode ACP binding opens a fresh session when no old ID exists', async () => {
  const result = await run(false, 'same', { binding: 'opencode', fresh: true });
  assert.equal(result.inputs.length, 1);
  assert.equal(result.inputs[0].sessionId, undefined);
  assert.equal(result.inputs[0].requireExactResume, undefined);
  assert.ok(result.fresh);
});

test('generic ACP retains its existing ordinary missing-session recovery', async () => {
  const result = await run(false, 'same', { binding: 'generic', failure: 'missing' });
  assert.deepEqual(
    result.inputs.map((input) => input.sessionId),
    ['ses_original', undefined],
  );
  assert.equal(result.inputs[0].requireExactResume, undefined);
  assert.ok(result.fresh);
});
