/**
 * F296 B3b-1 production composition guard.
 *
 * Direct invokeSingleCat fixtures can prove ordering while still missing the
 * production AgentRouter supply chain. These assertions make that optional-DI
 * failure mode visible: the exact owner constructed by composition must reach
 * InvocationDeps, and index.ts must select the shared Redis store when Redis is
 * available.
 */

import './helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

const { AgentRouter } = await import('../dist/domains/cats/services/agents/routing/AgentRouter.js');
const { AgentRegistry } = await import('../dist/domains/cats/services/agents/registry/AgentRegistry.js');

function createMockRegistry() {
  return {
    create: () => ({ invocationId: 'inv-f296-wiring', callbackToken: 'tok-f296-wiring' }),
    verify: async () => ({ ok: false, reason: 'unknown_invocation' }),
  };
}

function createMockMessageStore() {
  return {
    append: (message) => ({ ...message, id: 'msg-f296-wiring', threadId: message.threadId ?? 'default' }),
    getById: () => null,
    getRecent: () => [],
    getMentionsFor: () => [],
    getByThread: () => [],
    getByThreadAfter: () => [],
    getByThreadBefore: () => [],
    deleteByThread: () => 0,
  };
}

describe('F296 B3b production context infrastructure wiring', () => {
  it('AgentRouter forwards the exact configured owner, hook readiness, and declared lifecycle into InvocationDeps', () => {
    const contextEpochOwner = { resolve: async () => assert.fail('wiring test must not resolve') };
    const turnLifecycleHooks = { collectTurnInit: async () => assert.fail('wiring test must not invoke hooks') };
    const router = new AgentRouter({
      agentRegistry: new AgentRegistry(),
      registry: createMockRegistry(),
      messageStore: createMockMessageStore(),
      contextEpochOwner,
      hookAuthenticationReady: true,
      turnLifecycleHooks,
    });

    assert.equal(router.getStrategyDeps().invocationDeps.contextEpochOwner, contextEpochOwner);
    assert.equal(router.getStrategyDeps().invocationDeps.hookAuthenticationReady, true);
    assert.equal(router.getStrategyDeps().invocationDeps.turnLifecycleHooks, turnLifecycleHooks);
  });

  it('production composition chooses Redis persistence and supplies the owner to AgentRouter', () => {
    const source = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');

    assert.match(
      source,
      /const contextEpochStore = redis \? new RedisContextEpochStore\(redis\) : new InMemoryContextEpochStore\(\);/,
    );
    assert.match(
      source,
      /const contextEpochOwner = new ContextEpochOwner\(contextEpochStore\);/,
      'the Redis-backed store must reach the owner through the shared composition binding',
    );
    const router = source.match(/router = new AgentRouter\(\{[\s\S]+?\n  \}\);/)?.[0];
    assert.ok(router, 'production AgentRouter composition must exist');
    assert.match(
      router,
      /^\s*contextEpochOwner,\s*$/m,
      'the constructed owner must be passed into AgentRouter rather than remaining dead composition code',
    );
    assert.match(
      router,
      /hookAuthenticationReady:\s*sessionHookAuthenticationReady/,
      'the live invocation-auth readiness resolver must reach provider-bound invocation deps',
    );
    const invokeSource = readFileSync(
      new URL('../src/domains/cats/services/agents/invocation/invoke-single-cat.ts', import.meta.url),
      'utf8',
    );
    assert.match(
      invokeSource,
      /async recordCompactionCarrier\(identity: string\)\s*\{\s*await deps\.registry\.setExpectedCompactionCarrier\(invocationId, identity\);\s*compactionCarrierReady = true;/,
      'the current invocation must persist the admitted launch carrier before marking it ready',
    );
    assert.match(
      source,
      /const turnLifecycleHooks = new HostTurnLifecycleHooks\(\s*lifecycleHooks,\s*authorizeConversationLifecycle\(\{ threadStore, messageStore \}, privateUserId\),/,
    );
    assert.match(router, /^\s*turnLifecycleHooks,\s*$/m);
  });
});
