/**
 * Regression tests for #1326:
 * OpenCode workspace resume binding persists independently of optional sessionChain governance.
 */

import '../helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { after, afterEach, before, beforeEach, describe, it } from 'node:test';
import { catRegistry } from '@cat-cafe/shared';
import { parseSessionResumeBinding, SessionStore, serializeSessionResumeBinding } from '@cat-cafe/shared/utils';
import { agentServiceGeneration } from '../../dist/domains/cats/services/agents/registry/AgentRegistry.js';
import { ContextEpochOwner } from '../../dist/domains/cats/services/session/context/ContextEpochOwner.js';
import { SessionManager } from '../../dist/domains/cats/services/session/SessionManager.js';
import { InMemoryContextEpochStore } from '../../dist/domains/cats/services/stores/ports/ContextEpochStore.js';
import { SessionChainStore } from '../../dist/domains/cats/services/stores/ports/SessionChainStore.js';
import { declareKnownHostSessionFixture } from '../helpers/known-host-session-fixture.js';

function createFakeRedis() {
  const store = new Map();
  return {
    options: { keyPrefix: '' },
    rawStore: store,
    async get(key) {
      return store.get(key) ?? null;
    },
    async set(key, value) {
      store.set(key, value);
      return 'OK';
    },
    async del(key) {
      return store.delete(key) ? 1 : 0;
    },
  };
}

async function collect(iterable) {
  const msgs = [];
  for await (const msg of iterable) msgs.push(msg);
  return msgs;
}

function parseWorkspaceGuards(msgs) {
  return msgs
    .filter((msg) => msg.type === 'system_info' && typeof msg.content === 'string')
    .map((msg) => {
      try {
        return JSON.parse(msg.content);
      } catch {
        return null;
      }
    })
    .filter((payload) => payload?.type === 'opencode_resume_workspace_guard');
}

describe('SessionResumeBinding serialization & SessionManager persistence (#1326)', () => {
  it('round-trips legacy plain session IDs without workspace provenance', () => {
    assert.deepEqual(parseSessionResumeBinding('ses_legacy_123'), { sessionId: 'ses_legacy_123' });
    assert.equal(serializeSessionResumeBinding({ sessionId: 'ses_plain_123' }), 'ses_plain_123');
    assert.equal(parseSessionResumeBinding(null), null);
    assert.equal(parseSessionResumeBinding(''), null);
    for (const invalid of ['{', '{}', '{"v":1,"sessionId":""}', '{"v":2,"sessionId":"future"}']) {
      assert.equal(parseSessionResumeBinding(invalid), null);
    }
  });

  it('persists and deletes sessionId + workspace provenance atomically in Redis SessionStore', async () => {
    const fakeRedis = createFakeRedis();
    const sessionStore = new SessionStore(fakeRedis);
    const manager = new SessionManager(sessionStore);

    // Legacy ID-only value already stored in Redis
    await sessionStore.setSessionId('u1', 'oc-cat', 't1', 'ses_legacy');
    assert.equal(await manager.get('u1', 'oc-cat', 't1'), 'ses_legacy');
    assert.deepEqual(await manager.getBinding('u1', 'oc-cat', 't1'), { sessionId: 'ses_legacy' });

    // Upgrade to workspace-bound resume binding
    await manager.store('u1', 'oc-cat', 't1', 'ses_bound', undefined, {
      workingDirectory: '/work/proj-a',
      workspaceFingerprint: '/work/proj-a',
    });
    assert.equal(await manager.get('u1', 'oc-cat', 't1'), 'ses_bound');
    assert.equal(await sessionStore.getSessionId('u1', 'oc-cat', 't1'), 'ses_bound');
    assert.deepEqual(await manager.getBinding('u1', 'oc-cat', 't1'), {
      sessionId: 'ses_bound',
      workingDirectory: '/work/proj-a',
      workspaceFingerprint: '/work/proj-a',
    });

    // Atomic delete removes both sessionId and workspace provenance
    await manager.delete('u1', 'oc-cat', 't1');
    assert.equal(await manager.get('u1', 'oc-cat', 't1'), undefined);
    assert.equal(await manager.getBinding('u1', 'oc-cat', 't1'), undefined);
  });

  it('persists and deletes workspace provenance in in-memory SessionManager fallback', async () => {
    const manager = new SessionManager();

    await manager.store('u1', 'oc-cat', 't1', 'ses_mem_1', undefined, {
      workingDirectory: '/work/proj-a',
      workspaceFingerprint: '/work/proj-a',
    });
    assert.equal(await manager.get('u1', 'oc-cat', 't1'), 'ses_mem_1');
    assert.deepEqual(await manager.getBinding('u1', 'oc-cat', 't1'), {
      sessionId: 'ses_mem_1',
      workingDirectory: '/work/proj-a',
      workspaceFingerprint: '/work/proj-a',
    });

    await manager.delete('u1', 'oc-cat', 't1');
    assert.equal(await manager.get('u1', 'oc-cat', 't1'), undefined);
    assert.equal(await manager.getBinding('u1', 'oc-cat', 't1'), undefined);
  });
});

describe('OpenCode workspace resume guard with sessionChain disabled vs enabled (#1326)', () => {
  const OPEN_CODE_CAT_ID = 'opencode-resume-1326';
  let tempRoot;
  let workspaceA;
  let workspaceB;
  let savedAuditDir;
  let invokeSingleCat;

  before(async () => {
    tempRoot = await realpath(await mkdtemp(join(tmpdir(), 'opencode-resume-1326-')));
    workspaceA = join(tempRoot, 'workspace-a');
    workspaceB = join(tempRoot, 'workspace-b');
    await mkdir(workspaceA, { recursive: true });
    await mkdir(workspaceB, { recursive: true });

    savedAuditDir = process.env.AUDIT_LOG_DIR;
    process.env.AUDIT_LOG_DIR = join(tempRoot, 'audit');

    const baseCat = catRegistry.getAllConfigs().opus;
    assert.ok(baseCat, 'setup-cat-registry must provide a base cat config');
    catRegistry.register(OPEN_CODE_CAT_ID, {
      ...baseCat,
      id: OPEN_CODE_CAT_ID,
      name: 'OpenCode 1326',
      clientId: 'opencode',
      carrier: 'opencode_acp',
      defaultModel: 'openai/gpt-5',
      mentionPatterns: [OPEN_CODE_CAT_ID],
      mcpSupport: false,
    });

    const mod = await import('../../dist/domains/cats/services/agents/invocation/invoke-single-cat.js');
    const { resolveInvocationCapacitySnapshot } = await import(
      '../../dist/domains/cats/services/agents/invocation/invocation-capacity-snapshot.js'
    );
    const invokeSingleCatRaw = mod.invokeSingleCat;

    invokeSingleCat = (deps, params) =>
      (async function* () {
        const service = {
          ...params.service,
          contextCapability: () => ({
            provider: 'opencode',
            carrier: 'opencode_acp',
            reportsRuntimeWindow: true,
            authoritativeUsage: true,
            nativeWindowControl: false,
            nativeCompressionControl: false,
            observesCompression: false,
            reason: 'opencode #1326 test double',
          }),
        };
        agentServiceGeneration(service, params.service);
        const capacitySnapshot = await resolveInvocationCapacitySnapshot({
          catId: params.catId,
          threadId: params.threadId,
          service,
          sessionChainStore: deps.sessionChainStore,
        });
        const executionBinding = deps.sessionChainStore
          ? await mod.prepareInvocationExecutionBinding(deps, { ...params, service })
          : undefined;
        if (executionBinding) await declareKnownHostSessionFixture(deps, params, executionBinding);
        yield* invokeSingleCatRaw(deps, { ...params, service, capacitySnapshot, executionBinding });
      })();
  });

  after(async () => {
    if (savedAuditDir === undefined) delete process.env.AUDIT_LOG_DIR;
    else process.env.AUDIT_LOG_DIR = savedAuditDir;
    await rm(tempRoot, { recursive: true, force: true });
  });

  let counter;
  beforeEach(() => {
    counter = 0;
  });

  afterEach(() => {
    counter = 0;
  });

  function makeDeps({ withSessionChain = false } = {}) {
    const fakeRedis = createFakeRedis();
    const sessionStore = new SessionStore(fakeRedis);
    const sessionManager = new SessionManager(sessionStore);
    const threadWorkspaces = new Map();
    return {
      registry: {
        create: () => ({ invocationId: `inv-1326-${++counter}`, callbackToken: `tok-1326-${counter}` }),
        verify: async () => ({ ok: false, reason: 'unknown_invocation' }),
      },
      sessionManager,
      ...(withSessionChain ? { sessionChainStore: new SessionChainStore() } : {}),
      threadStore: {
        async get(threadId) {
          const projectPath = threadWorkspaces.get(threadId);
          return projectPath ? { id: threadId, projectPath } : null;
        },
      },
      setThreadWorkspace(threadId, projectPath) {
        threadWorkspaces.set(threadId, projectPath);
      },
      apiUrl: 'http://127.0.0.1:3004',
      contextEpochOwner: new ContextEpochOwner(new InMemoryContextEpochStore()),
    };
  }

  function makeOpenCodeService(receivedCalls, sessionIdsToEmit) {
    let idx = 0;
    return {
      l0CompilerFn: async ({ catId }) => `# Dummy L0 for ${catId}`,
      async *invoke(_prompt, options) {
        receivedCalls.push({
          sessionId: options?.sessionId,
          workingDirectory: options?.workingDirectory,
        });
        const emittedId = sessionIdsToEmit[idx++] ?? `oc-ses-${idx}`;
        yield { type: 'session_init', catId: OPEN_CODE_CAT_ID, sessionId: emittedId, timestamp: Date.now() };
        yield { type: 'text', catId: OPEN_CODE_CAT_ID, content: `reply-${idx}`, timestamp: Date.now() };
        yield { type: 'done', catId: OPEN_CODE_CAT_ID, timestamp: Date.now() };
      },
    };
  }

  it('resumes OpenCode session in unchanged workspace when sessionChain is disabled', async () => {
    const deps = makeDeps({ withSessionChain: false });
    deps.setThreadWorkspace('thread-no-chain-1', workspaceA);
    const calls = [];
    const service = makeOpenCodeService(calls, ['oc-ses-1', 'oc-ses-1']);

    const turn1 = await collect(
      invokeSingleCat(deps, {
        userId: 'user-1',
        catId: OPEN_CODE_CAT_ID,
        threadId: 'thread-no-chain-1',
        prompt: 'first turn',
        isLastCat: true,
        service,
      }),
    );
    assert.deepEqual(parseWorkspaceGuards(turn1), []);
    assert.equal(calls[0].sessionId, undefined);
    assert.equal(resolve(calls[0].workingDirectory), resolve(workspaceA));

    const turn2 = await collect(
      invokeSingleCat(deps, {
        userId: 'user-1',
        catId: OPEN_CODE_CAT_ID,
        threadId: 'thread-no-chain-1',
        prompt: 'second turn',
        isLastCat: true,
        service,
      }),
    );
    assert.deepEqual(parseWorkspaceGuards(turn2), [], 'same workspace must resume without workspace_unknown guard');
    assert.equal(calls[1].sessionId, 'oc-ses-1', 'adapter must receive stored OpenCode sessionId on turn 2');
    assert.equal(resolve(calls[1].workingDirectory), resolve(workspaceA));
  });

  it('fails closed on workspace mismatch when sessionChain is disabled and persists the replacement binding', async () => {
    const deps = makeDeps({ withSessionChain: false });
    deps.setThreadWorkspace('thread-no-chain-mismatch', workspaceA);
    const calls = [];
    const service = makeOpenCodeService(calls, ['oc-ses-a', 'oc-ses-b', 'oc-ses-b']);

    await collect(
      invokeSingleCat(deps, {
        userId: 'user-1',
        catId: OPEN_CODE_CAT_ID,
        threadId: 'thread-no-chain-mismatch',
        prompt: 'turn in A',
        isLastCat: true,
        service,
      }),
    );

    deps.setThreadWorkspace('thread-no-chain-mismatch', workspaceB);
    const turn2 = await collect(
      invokeSingleCat(deps, {
        userId: 'user-1',
        catId: OPEN_CODE_CAT_ID,
        threadId: 'thread-no-chain-mismatch',
        prompt: 'turn in B',
        isLastCat: true,
        service,
      }),
    );
    const guards2 = parseWorkspaceGuards(turn2);
    assert.equal(guards2.length, 1, 'workspace mismatch must emit one opencode_resume_workspace_guard event');
    assert.equal(guards2[0].reason, 'workspace_mismatch');
    assert.equal(guards2[0].requestedSessionId, 'oc-ses-a');
    assert.equal(calls[1].sessionId, undefined, 'changed workspace must never receive old sessionId');
    assert.equal(resolve(calls[1].workingDirectory), resolve(workspaceB));

    const turn3 = await collect(
      invokeSingleCat(deps, {
        userId: 'user-1',
        catId: OPEN_CODE_CAT_ID,
        threadId: 'thread-no-chain-mismatch',
        prompt: 'second turn in B',
        isLastCat: true,
        service,
      }),
    );
    assert.deepEqual(parseWorkspaceGuards(turn3), []);
    assert.equal(calls[2].sessionId, 'oc-ses-b');
  });

  it('starts fresh at most once for a legacy ID-only binding and resumes the replacement session', async () => {
    const deps = makeDeps({ withSessionChain: false });
    deps.setThreadWorkspace('thread-legacy', workspaceA);
    // Pre-seed legacy ID-only session without workspace provenance
    await deps.sessionManager.store('user-1', OPEN_CODE_CAT_ID, 'thread-legacy', 'oc-legacy-id');

    const calls = [];
    const service = makeOpenCodeService(calls, ['oc-replacement-1', 'oc-replacement-1']);

    const turn1 = await collect(
      invokeSingleCat(deps, {
        userId: 'user-1',
        catId: OPEN_CODE_CAT_ID,
        threadId: 'thread-legacy',
        prompt: 'first turn after upgrade',
        isLastCat: true,
        service,
      }),
    );
    const guards1 = parseWorkspaceGuards(turn1);
    assert.equal(guards1.length, 1, 'legacy ID-only binding must fail closed once with workspace_unknown');
    assert.equal(guards1[0].reason, 'workspace_unknown');
    assert.equal(guards1[0].requestedSessionId, 'oc-legacy-id');
    assert.equal(calls[0].sessionId, undefined, 'legacy unknown-workspace session must not be resumed');

    const turn2 = await collect(
      invokeSingleCat(deps, {
        userId: 'user-1',
        catId: OPEN_CODE_CAT_ID,
        threadId: 'thread-legacy',
        prompt: 'second turn after upgrade',
        isLastCat: true,
        service,
      }),
    );
    assert.deepEqual(
      parseWorkspaceGuards(turn2),
      [],
      'replacement session must resume cleanly without repeating guard',
    );
    assert.equal(calls[1].sessionId, 'oc-replacement-1');
  });

  it('preserves existing sessionChain=true resume and mismatch behavior', async () => {
    const deps = makeDeps({ withSessionChain: true });
    deps.setThreadWorkspace('thread-with-chain', workspaceA);
    const calls = [];
    const service = makeOpenCodeService(calls, ['oc-chain-1', 'oc-chain-1', 'oc-chain-2']);

    await collect(
      invokeSingleCat(deps, {
        userId: 'user-1',
        catId: OPEN_CODE_CAT_ID,
        threadId: 'thread-with-chain',
        prompt: 'turn 1',
        isLastCat: true,
        service,
      }),
    );

    const turn2 = await collect(
      invokeSingleCat(deps, {
        userId: 'user-1',
        catId: OPEN_CODE_CAT_ID,
        threadId: 'thread-with-chain',
        prompt: 'turn 2',
        isLastCat: true,
        service,
      }),
    );
    assert.deepEqual(parseWorkspaceGuards(turn2), []);
    assert.equal(calls[1].sessionId, 'oc-chain-1');

    deps.setThreadWorkspace('thread-with-chain', workspaceB);
    const turn3 = await collect(
      invokeSingleCat(deps, {
        userId: 'user-1',
        catId: OPEN_CODE_CAT_ID,
        threadId: 'thread-with-chain',
        prompt: 'turn 3 in B',
        isLastCat: true,
        service,
      }),
    );
    const guards3 = parseWorkspaceGuards(turn3);
    assert.equal(guards3.length, 1);
    assert.equal(guards3[0].reason, 'workspace_mismatch');
    assert.equal(calls[2].sessionId, undefined);
  });

  it('keeps the stored binding through a transient read failure and caller cancellation', async () => {
    const deps = makeDeps({ withSessionChain: false });
    deps.setThreadWorkspace('thread-transient', workspaceA);
    await deps.sessionManager.store('user-1', OPEN_CODE_CAT_ID, 'thread-transient', 'oc-good-1', undefined, {
      workingDirectory: workspaceA,
      workspaceFingerprint: workspaceA,
    });

    let deleteCalls = 0;
    const origDelete = deps.sessionManager.delete.bind(deps.sessionManager);
    deps.sessionManager.delete = async (...args) => {
      deleteCalls += 1;
      return origDelete(...args);
    };

    // The provider may start a temporary session while Redis is unavailable.
    const origGetBinding = deps.sessionManager.getBinding.bind(deps.sessionManager);
    deps.sessionManager.getBinding = async () => {
      throw new Error('ECONNRESET redis read failed');
    };
    const calls = [];
    const service = makeOpenCodeService(calls, ['oc-temp-1']);
    const transientEvents = await collect(
      invokeSingleCat(deps, {
        userId: 'user-1',
        catId: OPEN_CODE_CAT_ID,
        threadId: 'thread-transient',
        prompt: 'transient failure turn',
        isLastCat: true,
        service,
      }),
    );
    assert.deepEqual(parseWorkspaceGuards(transientEvents), []);
    assert.equal(deleteCalls, 0, 'transient read failure must not delete persisted binding');

    assert.equal(calls.length, 1, 'a read failure must not block the turn');
    assert.equal(calls[0].sessionId, undefined);
    assert.deepEqual(await origGetBinding('user-1', OPEN_CODE_CAT_ID, 'thread-transient'), {
      sessionId: 'oc-good-1',
      workingDirectory: workspaceA,
      workspaceFingerprint: workspaceA,
    });

    // Caller cancellation must preserve that same binding without reseeding it.
    const controller = new AbortController();
    deps.sessionManager.getBinding = () =>
      new Promise(() => {
        queueMicrotask(() => controller.abort(new Error('user canceled')));
      });
    const abortCalls = [];
    const abortService = makeOpenCodeService(abortCalls, ['oc-never']);
    await collect(
      invokeSingleCat(deps, {
        userId: 'user-1',
        catId: OPEN_CODE_CAT_ID,
        threadId: 'thread-transient',
        prompt: 'canceled during binding read',
        isLastCat: true,
        service: abortService,
        signal: controller.signal,
      }),
    );
    assert.equal(abortCalls.length, 0, 'canceled preflight must not invoke provider');
    assert.equal(deleteCalls, 0, 'caller cancel must never delete persisted binding');
    deps.sessionManager.getBinding = origGetBinding;
    const surviving = await deps.sessionManager.getBinding('user-1', OPEN_CODE_CAT_ID, 'thread-transient');
    assert.equal(surviving?.sessionId, 'oc-good-1');
  });

  it('honors adapter-declared requiresWorkspaceMatchForResume on neutral non-OpenCode services', async () => {
    const deps = makeDeps({ withSessionChain: false });
    deps.setThreadWorkspace('thread-declared-cap', workspaceA);
    const calls = [];
    const service = {
      ...makeOpenCodeService(calls, ['cap-ses-1', 'cap-ses-1', 'cap-ses-2']),
      requiresWorkspaceMatchForResume: true,
    };

    await collect(
      invokeSingleCat(deps, {
        userId: 'user-1',
        catId: 'opus',
        threadId: 'thread-declared-cap',
        prompt: 'turn 1',
        isLastCat: true,
        service,
      }),
    );
    const turn2 = await collect(
      invokeSingleCat(deps, {
        userId: 'user-1',
        catId: 'opus',
        threadId: 'thread-declared-cap',
        prompt: 'turn 2 same workspace',
        isLastCat: true,
        service,
      }),
    );
    assert.deepEqual(parseWorkspaceGuards(turn2), []);
    assert.equal(calls[1].sessionId, 'cap-ses-1');

    deps.setThreadWorkspace('thread-declared-cap', workspaceB);
    const turn3 = await collect(
      invokeSingleCat(deps, {
        userId: 'user-1',
        catId: 'opus',
        threadId: 'thread-declared-cap',
        prompt: 'turn 3 moved workspace',
        isLastCat: true,
        service,
      }),
    );
    assert.equal(parseWorkspaceGuards(turn3).length, 1);
    assert.equal(calls[2].sessionId, undefined);
  });
});
