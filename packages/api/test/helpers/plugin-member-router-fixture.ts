import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { TestContext } from 'node:test';
import { catRegistry, createCatId } from '@cat-cafe/shared';
import { InvocationRegistry } from '../../src/domains/cats/services/agents/invocation/InvocationRegistry.js';
import type { InvocationDeps } from '../../src/domains/cats/services/agents/invocation/invoke-single-cat.js';
import { captureInvocationL0Input } from '../../src/domains/cats/services/agents/providers/l0-input-capture.js';
import { InMemoryTurnExecutionStore } from '../../src/domains/cats/services/stores/memory/InMemoryTurnExecutionStore.js';
import { MessageStore } from '../../src/domains/cats/services/stores/ports/MessageStore.js';
import type { AgentMessage, AgentServiceOptions } from '../../src/domains/cats/services/types.js';
import type { MemberCallbackIdentity } from '../../src/domains/plugin/member-sessions/callback.js';
import { createMemberSessionHost } from '../../src/domains/plugin/member-sessions/host.js';
import { createPluginMemberSessions } from '../../src/domains/plugin/member-sessions/service.js';
import { MemberSessionStore } from '../../src/domains/plugin/member-sessions/store.js';
import { memberSessionFixture } from './plugin-member-session-fixture.js';

export async function fixture(t: TestContext, windowsProviderHosts = false) {
  const { createMemberSessionRouter } = await import('../../src/domains/plugin/member-sessions/router.js');
  const f = memberSessionFixture();
  const directory = await mkdtemp(join(tmpdir(), 'member-router-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const turns = new InMemoryTurnExecutionStore(),
    messages = new MessageStore();
  const sessions = createPluginMemberSessions({ ...f.deps, canonicalExecution: { turns, messages } });
  const scope = f.scope(),
    host = createMemberSessionHost(sessions),
    store = new MemberSessionStore(f.deps.storage);
  const row = await f.owner(() => sessions.forInstance(scope).prepare(f.prepareInput));
  const port = host.forInstance(scope);
  const run = await port.execute({
    sessionId: row.sessionId,
    generation: row.generation,
    executionId: 'event-1',
    semanticCursor: 7,
    content: 'LOCAL_EVENT',
  });
  const sourceMessageId = run.messageId!;
  const binding = {
    schema: 'host.member-thread.v1',
    threadId: row.threadId,
    sessionId: row.sessionId,
    ownerUserId: 'owner',
    pluginInstanceId: 'installed',
    catId: 'member',
    creationDigest: 'creation',
  } as const;
  await f.deps.storage.compareAndSet('routing-threads', row.threadId, null, binding);
  const callback = new Map<string, (caller: MemberCallbackIdentity) => Promise<void>>();
  let starts = 0,
    releases = 0,
    afterClaim: (() => Promise<void>) | undefined;
  const captured: { prompt: string; options?: AgentServiceOptions }[] = [];
  const cancellation = new AbortController();
  const config = catRegistry.tryGet(createCatId('codex'))!.config;
  if (!catRegistry.has('member')) catRegistry.register('member', { ...config, id: 'member' });
  const deps = {
    registry: new InvocationRegistry(),
    turnExecutionStore: turns,
    messageStore: messages,
    sessionManager: {
      get: async () => undefined,
      getOrCreate: async () => ({}),
      store: async () => {},
      delete: async () => {},
    },
    threadStore: {
      get: async () => ({
        id: row.threadId,
        projectPath: directory,
        createdBy: 'owner',
        title: 'UNRELATED_HOME_TITLE',
      }),
    },
    apiUrl: 'http://127.0.0.1:3102',
  } as unknown as InvocationDeps;
  const router = createMemberSessionRouter({
    sessions,
    store,
    executionScope: host.executionScope,
    executionSignal: host.executionSignal,
    finishExecution: host.finishExecution,
    messaging: f.deps.messaging,
    memory: f.deps.resolveMemory,
    native: async () => ({
      name: 'game',
      command: '/usr/bin/true',
      args: [],
      env: {},
      workingDirectory: directory,
      transport: 'stdio',
    }),
    invocationDeps: () => deps,
    registerCallback: (claim, assert) => {
      const remove = host.registerCallback(claim, assert);
      callback.set(claim.invocationId, assert);
      return () => {
        remove();
        callback.delete(claim.invocationId);
      };
    },
    acquire: async () => ({
      runtime: row.runtime,
      binding: {
        catConfig: { ...config, mcpSupport: false },
        sharedMcpLaunch: { transport: 'stdio' },
        frozenL0Input: captureInvocationL0Input({
          catId: row.catId,
          catConfig: config,
          model: row.runtime.model,
          projection: 'scoped-member',
        }),
        projectRoot: directory,
        resolvedAccount: null,
        workspace: { workingDirectory: directory, workingProjectRoot: directory, usesDefaultWorkspace: false },
      },
      service: {
        windowsProviderHosts,
        supportsToolExecutionPolicy: () => true,
        async *invoke(prompt, options) {
          starts++;
          captured.push({ prompt, options });
          await afterClaim?.();
          yield {
            type: 'tool_use',
            catId: createCatId('member'),
            toolName: 'observe',
            toolInput: {},
            timestamp: Date.now(),
          };
          yield {
            type: 'tool_result',
            catId: createCatId('member'),
            content: 'LOCAL_WORLD_RECEIPT',
            timestamp: Date.now(),
          };
          yield {
            type: 'text',
            catId: createCatId('member'),
            content: '@kimi31-pro\n我看到了。',
            timestamp: Date.now(),
          };
          yield { type: 'done', catId: createCatId('member'), timestamp: Date.now() };
        },
      },
      release: async () => {
        releases++;
      },
    }),
  });
  const input = {
    userId: 'owner',
    threadId: row.threadId,
    sourceMessageId,
    targetCats: [createCatId('member')],
    options: {
      signal: cancellation.signal,
      parentInvocationId: 'queue-parent',
      ownerAuthProvenance: 'strict' as const,
      onLifecycleInvocationStarted: async (child: { invocationId: string; startedAt: number }) => {
        const response = messages.append({
          userId: 'owner',
          threadId: row.threadId,
          from: { kind: 'agent', catId: createCatId('member') },
          content: '',
          mentions: [],
          timestamp: child.startedAt,
          lifecycle: {
            kind: 'response',
            orderKey: `${child.startedAt}:${child.invocationId}`,
            invocationId: child.invocationId,
            targetId: 'member',
            inputEntryIds: ['entry'],
            inputMessageIds: [sourceMessageId],
            status: 'processing',
            startedAt: child.startedAt,
          },
        });
        return {
          responseMessageId: response.id,
          priorFrontierMessageId: null,
          activeRun: { targetId: 'member', invocationId: child.invocationId, startedAt: child.startedAt },
        };
      },
    },
  };
  const collect = async (next = input) => {
    const route = await router.resolve(next);
    assert.equal(route.kind, 'controlled');
    const events: AgentMessage[] = [];
    if (route.kind === 'controlled') for await (const event of route.stream) events.push(event);
    return events;
  };
  return {
    ...f,
    sessions,
    host,
    store,
    port,
    row,
    run,
    input,
    collect,
    messages,
    turns,
    callback,
    captured,
    starts: () => starts,
    releases: () => releases,
    afterClaim: (next: () => Promise<void>) => {
      afterClaim = next;
    },
    cancel: () => cancellation.abort('user_cancel'),
  };
}
