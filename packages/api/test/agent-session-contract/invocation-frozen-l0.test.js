import '../helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { catRegistry, createCatId } from '@cat-cafe/shared';
import Fastify from 'fastify';
import { prepareInvocationExecutionBinding } from '../../dist/domains/cats/services/agents/invocation/invoke-single-cat.js';
import { compileL0ViaSubprocess } from '../../dist/domains/cats/services/agents/providers/l0-compiler.js';
import { promptInjectionPreviewRoutes } from '../../dist/routes/prompt-injection-preview.js';

function fixture(t) {
  const all = catRegistry.getAllConfigs();
  const previous = process.env.CAT_CAFE_DATA_DIR;
  process.env.CAT_CAFE_DATA_DIR = mkdtempSync(join(tmpdir(), 'invocation-frozen-l0-'));
  const catId = createCatId('frozen-l0-member');
  const member = {
    ...all.codex,
    id: catId,
    clientId: 'acp',
    accountRef: undefined,
    relationshipKey: 'frozen-member',
    defaultModel: 'fixture-model',
    roleDescription: 'captured role',
    identitySources: undefined,
  };
  catRegistry.register(catId, member);
  t.after(() => {
    catRegistry.reset();
    Object.entries(all).forEach(([id, config]) => catRegistry.register(id, config));
    if (previous === undefined) delete process.env.CAT_CAFE_DATA_DIR;
    else process.env.CAT_CAFE_DATA_DIR = previous;
  });
  return { all, catId, member };
}
const service = { injectsL0Natively: () => true };

test('scoped SDK admission retains captured provider options without reading ambient MCP or owner profile', async (t) => {
  const { catId } = fixture(t);
  const providerOptions = {
    frozenAcpMcpServers: [{ name: 'fixture', command: 'fixture', args: [], env: [] }],
  };
  const binding = await prepareInvocationExecutionBinding(
    {
      apiUrl: 'http://127.0.0.1:13004',
      threadStore: null,
      resolveInvocationPluginMcpView: () => {
        throw new Error('ambient MCP read');
      },
      turnLifecycleHooks: { collectNativeOpening: async () => assert.fail('scoped admission opened owner context') },
    },
    {
      catId,
      userId: 'isolated-owner',
      threadId: 'scoped-thread',
      ownerAuthProvenance: 'strict',
      service: {
        ...service,
        freshnessCarrierCapability: () => ({ carrier: 'claude_agent_sdk' }),
        captureInvocationOptions: async () => providerOptions,
      },
      toolExecutionPolicy: {
        mode: 'plugin_native',
        pluginInstanceId: 'fixture',
        contributionId: 'tools',
        memberSession: { sessionId: 'member', generation: 1, executionId: 'turn' },
      },
    },
  );
  assert.equal(binding.frozenL0Input.projection, 'scoped-member');
  assert.equal(binding.sharedMcpLaunch.context, undefined);
  assert.equal(binding.sharedMcpLaunch.transport, 'stdio');
  assert.deepEqual(binding.providerOptions, providerOptions);
});

test('admission fences a role registry change while resolving the thread workspace', async (t) => {
  const { all, catId, member } = fixture(t);
  let enter, release;
  const started = new Promise((resolve) => {
    enter = resolve;
  });
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  t.after(() => release());
  const binding = prepareInvocationExecutionBinding(
    {
      apiUrl: 'http://127.0.0.1:13004',
      threadStore: {
        get: async () => {
          enter();
          await gate;
          return { id: 'frozen-thread', projectPath: 'default' };
        },
      },
    },
    { catId, userId: 'isolated-owner', threadId: 'frozen-thread', service },
  );
  await started;
  catRegistry.reset();
  Object.entries(all).forEach(([id, config]) => catRegistry.register(id, config));
  catRegistry.register(catId, { ...member, roleDescription: 'changed during admission' });
  release();
  await assert.rejects(binding, /configuration changed.*admission/i);
});

test('a native invocation carries immutable L0 bytes that survive later role edits', async (t) => {
  const { all, catId, member } = fixture(t);
  const admission = new AbortController().signal;
  const observedOnlyText = 'CANONICAL_OBSERVED_CAPSULE';
  const opening = [
    { id: 'observed-only', text: observedOnlyText, section: 'identity_context', observationOnly: true },
    { id: 'capsule-fixture', text: 'PLUGIN_OPENING_CAPSULE_FIXTURE', section: 'identity_context' },
    {
      id: 'pointer-fixture',
      text: 'cat-cafe-profile://relationship/current\ncat-cafe-profile://corpus/current',
      section: 'identity_context',
    },
    { id: 'references-fixture', text: 'REFERENCE_ONLY_FIXTURE', section: 'reference_directory' },
  ].map((fragment) =>
    Object.freeze({ ...fragment, fingerprint: 'test-revision', lifetime: admission, complete: true }),
  );
  const binding = await prepareInvocationExecutionBinding(
    {
      apiUrl: 'http://127.0.0.1:13004',
      threadStore: null,
      turnLifecycleHooks: {
        async collectNativeOpening({ ownerUserId, catId: member, scope }) {
          assert.equal(ownerUserId, 'isolated-owner');
          assert.equal(member, catId);
          assert.equal(scope, 'owner');
          return { identitySections: [observedOnlyText], fragments: opening };
        },
      },
    },
    { catId, userId: 'isolated-owner', threadId: 'frozen-thread', ownerAuthProvenance: 'strict', service },
  );
  assert.ok(binding.frozenL0Input);
  catRegistry.reset();
  Object.entries(all).forEach(([id, config]) => catRegistry.register(id, config));
  catRegistry.register(catId, { ...member, roleDescription: 'later role' });
  const body = await compileL0ViaSubprocess({
    catId,
    userId: 'isolated-owner',
    frozenInput: binding.frozenL0Input,
    requireFrozenInput: true,
  });
  assert.match(body, /角色：captured role/);
  assert.match(body, /PLUGIN_OPENING_CAPSULE_FIXTURE/);
  assert.match(body, /cat-cafe-profile:\/\/relationship\/current/);
  assert.match(body, /cat-cafe-profile:\/\/corpus\/current/);
  assert.doesNotMatch(body, /later role|REFERENCE_ONLY_FIXTURE/);
  assert.equal(Object.isFrozen(binding.frozenL0Input), true);
  assert.equal(Object.isFrozen(binding.nativeSessionFragments), true);
  assert.deepEqual(binding.nativeSessionFragments, opening.slice(0, 3));
  assert.equal(body.split(observedOnlyText).length, 2);
  assert.equal(binding.frozenL0Input.variables.USER_CAPSULE, observedOnlyText);
});

test('a stopped Memory provider omits the Capsule even when the historical file is present', async (t) => {
  const { catId } = fixture(t);
  const path = join(process.env.CAT_CAFE_DATA_DIR, 'profiles', 'isolated-owner', 'operator-capsule.md');
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, 'DISK_ONLY_CAPSULE_FIXTURE');
  const binding = await prepareInvocationExecutionBinding(
    {
      apiUrl: 'http://127.0.0.1:13004',
      threadStore: null,
      turnLifecycleHooks: { collectNativeOpening: async () => ({ fragments: [] }) },
    },
    { catId, userId: 'isolated-owner', threadId: 'frozen-thread', ownerAuthProvenance: 'strict', service },
  );
  assert.equal(binding.frozenL0Input.variables.USER_CAPSULE, '');
  assert.doesNotMatch(JSON.stringify(binding.frozenL0Input), /DISK_ONLY_CAPSULE_FIXTURE/);
});

test('compiled preview renders the owner Capsule and omits retired world context', async (t) => {
  const app = Fastify();
  t.after(() => app.close());
  await app.register(promptInjectionPreviewRoutes, {
    readOpeningIdentity: async (owner, catId) => {
      assert.equal(owner, 'preview-owner');
      assert.equal(catId, 'codex');
      return [
        'PREVIEW_OPENING_CAPSULE_FIXTURE',
        'cat-cafe-profile://relationship/current\ncat-cafe-profile://corpus/current',
      ];
    },
  });
  const response = await app.inject({
    url: '/api/prompt-injection/compiled-preview?catId=codex',
    headers: { 'x-cat-cafe-user': 'preview-owner' },
  });
  assert.equal(response.statusCode, 200, response.body);
  const preview = response.json();
  assert.equal(preview.isNativeL0, true);
  assert.match(preview.systemPrompt, /PREVIEW_OPENING_CAPSULE_FIXTURE/);
  assert.match(preview.systemPrompt, /cat-cafe-profile:\/\/relationship\/current/);
  assert.match(preview.systemPrompt, /cat-cafe-profile:\/\/corpus\/current/);
  assert.doesNotMatch(preview.dynamicContext, /\[D18\]/);
});

test('admission fences a member change while the concrete provider captures MCP options', async (t) => {
  const { all, catId, member } = fixture(t);
  let enter, release;
  const entered = new Promise((resolve) => {
    enter = resolve;
  });
  const gate = new Promise((resolve) => {
    release = resolve;
  });
  t.after(() => release());
  const pending = prepareInvocationExecutionBinding(
    { apiUrl: 'http://127.0.0.1:13004', threadStore: null },
    {
      catId,
      userId: 'isolated-owner',
      threadId: 'frozen-thread',
      service: {
        ...service,
        captureInvocationOptions: async () => {
          enter();
          await gate;
          return { frozenAcpMcpServers: [] };
        },
      },
    },
  );
  await entered;
  catRegistry.reset();
  Object.entries(all).forEach(([id, config]) => catRegistry.register(id, config));
  catRegistry.register(catId, { ...member, roleDescription: 'changed during MCP capture' });
  release();
  await assert.rejects(pending, /configuration changed.*admission/i);
});
