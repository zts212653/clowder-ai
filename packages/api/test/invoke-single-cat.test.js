/**
 * invoke-single-cat Tests
 * P1 fix: audit should emit CAT_ERROR when error was yielded during stream
 */

import './helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { existsSync, readFileSync } from 'node:fs';
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
const hasSourceStagingContent = existsSync(
  new URL('../../../cat-cafe-skills/refs/l0-staging-content.md', import.meta.url),
);

import { afterEach, before, beforeEach, describe, it } from 'node:test';
import { catRegistry } from '@cat-cafe/shared';
import { renderFrozenL0Input } from '@cat-cafe/shared/l0-input';
import { HostTurnLifecycleHooks } from '../dist/domains/cats/services/agents/invocation/lifecycle/turn-lifecycle-hooks.js';
import {
  CODEX_ACTIVE_WORK_CONTEXT_DECISION,
  CODEX_COMPACTION_CONTINUATION_TRIGGER,
  codexActiveWorkContext,
} from '../dist/domains/cats/services/agents/providers/codex-active-work-context.js';
import { agentServiceGeneration } from '../dist/domains/cats/services/agents/registry/AgentRegistry.js';
import { ContextEpochOwner } from '../dist/domains/cats/services/session/context/ContextEpochOwner.js';
import { InMemoryContextEpochStore } from '../dist/domains/cats/services/stores/ports/ContextEpochStore.js';
import { LifecycleHookRegistry } from '../dist/domains/plugin/declared/lifecycle/declared-lifecycle-hooks.js';
import { openCodeDirectMcpContract } from './helpers/direct-mcp-contract.js';
import { declareKnownHostSessionFixture } from './helpers/known-host-session-fixture.js';

function assertStagingPromptContract(prompt, mode) {
  if (hasSourceStagingContent) {
    assert.ok(
      prompt.includes('摩擦上报'),
      `staging wipers core trigger MUST appear in ${mode} prompt (ADR-038 每轮注入生效)`,
    );
    assert.ok(prompt.includes('[爪感差:'), `staging wipers report format MUST appear in ${mode} prompt`);
    return;
  }

  assert.ok(!prompt.includes('摩擦上报'), `public export omits raw L0 staging content in ${mode} prompt`);
  assert.ok(!prompt.includes('[爪感差:'), `public export omits staging wipers format in ${mode} prompt`);
}

async function collect(iterable) {
  const msgs = [];
  for await (const msg of iterable) msgs.push(msg);
  return msgs;
}

async function seedStaticIdentity(invoke, deps, identity) {
  await collect(
    invoke(deps, {
      ...identity,
      prompt: 'earlier successful identity delivery',
      isLastCat: true,
      service: {
        async *invoke() {
          yield { type: 'done', catId: identity.catId, timestamp: Date.now() };
        },
      },
    }),
  );
}

function installNextActiveRecordLookupBarrier(sessionChainStore) {
  const getOrCreateActive = sessionChainStore.getOrCreateActive.bind(sessionChainStore);
  let armed = false;
  let resolved = false;
  let resolveReached;
  let rejectReached;
  let barrierTimeout;
  const reached = new Promise((resolve, reject) => {
    resolveReached = resolve;
    rejectReached = reject;
  });
  sessionChainStore.getOrCreateActive = (input) => {
    const record = getOrCreateActive(input);
    if (armed && !resolved) {
      resolved = true;
      resolveReached(record);
    }
    return record;
  };
  return {
    arm() {
      assert.equal(armed, false, 'active-record lookup barrier can only be armed once');
      armed = true;
      barrierTimeout = setTimeout(() => {
        rejectReached(new Error('timed out waiting for the queued pre-custody active-record lookup'));
      }, 10_000);
    },
    reached: reached.finally(() => clearTimeout(barrierTimeout)),
  };
}

function makeUnresolvedCapacitySnapshot(member, client = 'unknown') {
  return {
    capacity: {
      windowTokens: 0,
      inputCeilingTokens: 0,
      source: 'unresolved',
      provenance: `test fixture: ${member}/${client} has no trusted discovery source`,
      actionable: false,
    },
    capability: {
      provider: 'unknown',
      carrier: 'test_stream',
      reportsRuntimeWindow: false,
      authoritativeUsage: true,
      nativeWindowControl: false,
      nativeCompressionControl: false,
      observesCompression: false,
      reason: 'test fixture: usage is authoritative but capacity is unresolved',
    },
  };
}

// Bun/npm child processes can briefly keep cache directories busy on macOS.
async function rmWithRetry(path, attempts = 5) {
  for (let attempt = 1; attempt <= attempts; attempt += 1) {
    try {
      await rm(path, { recursive: true, force: true });
      return;
    } catch (error) {
      if (!['ENOTEMPTY', 'EBUSY', 'EPERM'].includes(error?.code) || attempt === attempts) {
        throw error;
      }
      await new Promise((resolve) => setTimeout(resolve, attempt * 50));
    }
  }
}

async function makeSameProjectWorkspace(prefix) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), prefix)));
  const projectRoot = await realpath(join(__dirname, '..', '..', '..'));
  let fakeGitDir = join(projectRoot, '.git', 'worktrees', `${prefix}gitdir`);
  try {
    const dotGit = await readFile(join(projectRoot, '.git'), 'utf-8');
    const match = dotGit.trim().match(/^gitdir:\s*(.+)$/);
    if (match?.[1]) {
      const hostGitDir = match[1].startsWith('/') ? match[1] : join(projectRoot, match[1]);
      const commonGitDir = join(hostGitDir, '..', '..');
      fakeGitDir = join(commonGitDir, 'worktrees', `${prefix}gitdir`);
    }
  } catch {
    // Main worktree has .git as a directory; the default fakeGitDir above points
    // back to the same common git dir through resolveGitCommonDir().
  }
  await writeFile(join(dir, '.git'), `gitdir: ${fakeGitDir}\n`, 'utf-8');
  return dir;
}

/**
 * F171: bootstrapCatCatalog() now creates empty catalogs (first-run quest).
 * Tests that call bootstrapCatCatalog() and then read catalog breeds must call
 * seedCatalogBreeds() afterwards to populate the catalog from the template.
 */
const BUILTIN_ACCOUNT_IDS = {
  anthropic: 'claude',
  openai: 'codex',
  google: 'gemini',
  kimi: 'kimi',
  opencode: 'opencode',
};

async function seedCatalogBreeds(projectRoot) {
  const templatePath = join(projectRoot, 'cat-template.json');
  const template = JSON.parse(await readFile(templatePath, 'utf-8'));
  const catalogPath = join(projectRoot, '.cat-cafe', 'cat-catalog.json');
  let catalog;
  try {
    catalog = JSON.parse(await readFile(catalogPath, 'utf-8'));
  } catch {
    catalog = {};
  }
  const version = template.version ?? catalog.version ?? 1;
  const breeds = JSON.parse(JSON.stringify(template.breeds || []));
  for (const breed of breeds) {
    for (const variant of breed.variants || []) {
      if (!variant.accountRef && variant.clientId && BUILTIN_ACCOUNT_IDS[variant.clientId]) {
        variant.accountRef = BUILTIN_ACCOUNT_IDS[variant.clientId];
      }
    }
  }
  const roster = template.roster ?? catalog.roster ?? {};
  const reviewPolicy = template.reviewPolicy ??
    catalog.reviewPolicy ?? {
      requireDifferentFamily: true,
      preferActiveInThread: true,
      preferLead: true,
      excludeUnavailable: true,
    };
  const seeded =
    version >= 2
      ? { version, breeds, roster, reviewPolicy, ...(template.coCreator ? { coCreator: template.coCreator } : {}) }
      : { version, breeds };
  await mkdir(join(projectRoot, '.cat-cafe'), { recursive: true });
  await writeFile(catalogPath, `${JSON.stringify(seeded, null, 2)}\n`, 'utf-8');
}

// Shared temp dir — singleton EventAuditLog only initializes once
let tempDir;
let invokeSingleCat;
let originalGlobalConfigRoot;
let originalHome;
let testGlobalConfigRoot;

before(() => {
  originalGlobalConfigRoot = process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT;
  originalHome = process.env.HOME;
});

beforeEach(async () => {
  // Provider profiles are global; each test gets its own isolated global store.
  testGlobalConfigRoot = await mkdtemp(join(tmpdir(), 'invoke-single-cat-global-'));
  process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = testGlobalConfigRoot;
  // Isolate homedir so the homedir migration doesn't pick up real ~/.cat-cafe/ files
  process.env.HOME = testGlobalConfigRoot;
  // clowder-ai#340: reset global accounts migration cache between tests
  const { resetMigrationState } = await import('../dist/config/catalog-accounts.js');
  resetMigrationState();
});

afterEach(async () => {
  if (testGlobalConfigRoot) {
    await rmWithRetry(testGlobalConfigRoot);
    testGlobalConfigRoot = undefined;
  }
  if (originalGlobalConfigRoot === undefined) delete process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT;
  else process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = originalGlobalConfigRoot;
  if (originalHome === undefined) delete process.env.HOME;
  else process.env.HOME = originalHome;
});

describe('invokeSingleCat audit events (P1 fix)', () => {
  before(async () => {
    tempDir = await mkdtemp(join(tmpdir(), 'cat-audit-'));
    process.env.AUDIT_LOG_DIR = tempDir;
    // Dynamic import AFTER env is set — singleton will use this dir
    const mod = await import('../dist/domains/cats/services/agents/invocation/invoke-single-cat.js');
    const { resolveInvocationCapacitySnapshot } = await import(
      '../dist/domains/cats/services/agents/invocation/invocation-capacity-snapshot.js'
    );
    const invokeSingleCatRaw = mod.invokeSingleCat;
    // Production routes resolve one concrete-carrier snapshot before calling
    // invokeSingleCat. Plain test doubles declare that boundary here so this
    // file exercises the same call contract instead of relying on hidden lookup.
    invokeSingleCat = (deps, params) =>
      (async function* () {
        const service = params.service.contextCapability
          ? params.service
          : {
              ...params.service,
              contextCapability: () => ({
                provider: 'test',
                carrier: 'test_stream',
                reportsRuntimeWindow: true,
                authoritativeUsage: true,
                nativeWindowControl: false,
                nativeCompressionControl: false,
                observesCompression: false,
                reason: 'invoke-single-cat test double',
              }),
            };
        // A wrapper is a view of this same fake implementation, not a new generation.
        agentServiceGeneration(service, params.service);
        const capacitySnapshot =
          params.capacitySnapshot ??
          (await resolveInvocationCapacitySnapshot({
            catId: params.catId,
            threadId: params.threadId,
            service,
            sessionChainStore: deps.sessionChainStore,
          }));
        const executionBinding = deps.sessionChainStore
          ? (params.executionBinding ?? (await mod.prepareInvocationExecutionBinding(deps, { ...params, service })))
          : params.executionBinding;
        if (executionBinding) await declareKnownHostSessionFixture(deps, params, executionBinding);
        yield* invokeSingleCatRaw(deps, { ...params, service, capacitySnapshot, executionBinding });
      })();
  });

  /** Save/restore CAT_CAFE_GLOBAL_CONFIG_ROOT to prevent test profiles leaking to ~/.cat-cafe/ */
  let _savedGlobalRoot;
  function setGlobalRoot(dir) {
    _savedGlobalRoot = process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT;
    process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = dir;
  }
  function restoreGlobalRoot() {
    if (_savedGlobalRoot === undefined) delete process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT;
    else process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = _savedGlobalRoot;
  }

  // F203 Phase I: mock L0 compiler for OpenCode tests.
  // Real subprocess compiler can't see in-process catRegistry registrations,
  // so test services must use this instead of compileL0ViaSubprocess.
  const dummyL0CompilerFn = async ({ catId }) => `# Dummy L0 for ${catId}\nTest-only stub.`;

  function makeDeps() {
    let counter = 0;
    return {
      registry: {
        create: () => ({ invocationId: `inv-${++counter}`, callbackToken: `tok-${counter}` }),
        verify: async () => ({ ok: false, reason: 'unknown_invocation' }),
      },
      sessionManager: {
        get: async () => undefined,
        getOrCreate: async () => ({}),
        store: async () => {},
        delete: async () => {},
        resolveWorkingDirectory: () => '/tmp/test',
      },
      threadStore: null,
      apiUrl: 'http://127.0.0.1:3004',
      contextEpochOwner: new ContextEpochOwner(new InMemoryContextEpochStore()),
    };
  }

  it('gives conditional naming guidance for a temporary conversation title', async () => {
    const prompts = [];
    await collect(
      invokeSingleCat(
        { ...makeDeps(), threadStore: { get: async () => ({ title: '你好', titleSource: 'temporary' }) } },
        {
          catId: 'opus',
          userId: 'user-1',
          threadId: 'thread-hello',
          prompt: '你好',
          service: {
            async *invoke(prompt) {
              prompts.push(prompt);
              yield { type: 'done', catId: 'opus', timestamp: Date.now() };
            },
          },
        },
      ),
    );
    assert.equal(prompts.length, 1);
    assert.match(
      prompts[0],
      /如果只是寒暄，或还看不出用户要做什么，保留临时标题，直接回复，无需为了起名查找或调用工具/,
    );
    assert.match(prompts[0], /等到任务明确的那一轮，再调用 cat_cafe_set_thread_metadata/);
    assert.match(prompts[0], /还有必要的工具调用时，把起名和它们放在同一批发出/);
    assert.match(prompts[0], /若要先查找命名工具，把查找和本来就要发出的调用一起做/);
  });

  it('F321 keeps unrelated private Profile content behind the authenticated pull entry', async () => {
    const { HostTurnLifecycleHooks } = await import(
      '../dist/domains/cats/services/agents/invocation/lifecycle/turn-lifecycle-hooks.js'
    );
    const { LifecycleHookRegistry } = await import(
      '../dist/domains/plugin/declared/lifecycle/declared-lifecycle-hooks.js'
    );
    const registry = new LifecycleHookRegistry();
    const lifetime = new AbortController();
    const sourceText = 'PRIVATE_UNRELATED_PROFILE_PAYLOAD';
    const readPointer = 'cat_cafe_read_memory ref={kind:"profile",layer:"corpus"}';
    registry.register(
      { pluginId: 'fixture.scope', pluginInstanceId: 'fixture:profile' },
      [{ type: 'lifecycle-hook', id: 'opening', hook: 'session.init', method: 'fixture.opening' }],
      async () => ({
        fragments: [
          { id: 'read-reference', section: 'reference_directory', text: readPointer, fingerprint: 'fixture-v1' },
        ],
      }),
      lifetime.signal,
    );
    const turnLifecycleHooks = new HostTurnLifecycleHooks(
      registry,
      ({ ownerUserId, catId, threadId }) =>
        ownerUserId === 'user-1' && catId === 'codex' && threadId === 'thread-f321-pull',
    );
    const prompts = [];
    await collect(
      invokeSingleCat(
        { ...makeDeps(), turnLifecycleHooks },
        {
          catId: 'codex',
          prompt: '17乘19是多少？',
          userId: 'user-1',
          ownerAuthProvenance: 'strict',
          threadId: 'thread-f321-pull',
          isLastCat: true,
          service: {
            async *invoke(prompt) {
              prompts.push(prompt);
              yield { type: 'done', catId: 'codex', timestamp: Date.now() };
            },
          },
        },
      ),
    );
    assert.equal(prompts.length, 1);
    assert.ok(prompts[0].includes(readPointer));
    assert.ok(!prompts[0].includes(sourceText));
  });

  it('F275 binds an admitted work from strict invocation truth and carries it in callback auth context', async () => {
    const createCalls = [];
    const binding = { workId: 'wrk_managed', attemptId: 'wat_managed' };
    const deps = {
      ...makeDeps(),
      registry: {
        create: async (...args) => {
          createCalls.push(args);
          return { invocationId: 'inv-managed', callbackToken: 'tok-managed' };
        },
        verify: async () => ({ ok: false, reason: 'unknown_invocation' }),
      },
      threadStore: {
        get: async () => ({ backlogItemId: 'item-managed', createdBy: 'owner-1' }),
        updateParticipantActivity: async () => {},
      },
      workflowSopStore: {
        bindManagedWorkAttempt: async (ownerUserId, backlogItemId, executorCatId) => {
          assert.equal(ownerUserId, 'owner-1');
          assert.equal(backlogItemId, 'item-managed');
          assert.equal(executorCatId, 'codex');
          return {
            admission: {
              workId: binding.workId,
              ownerUserId,
              producerKind: 'workflow_sop_v1',
              producerRef: backlogItemId,
              initialAttemptId: binding.attemptId,
              admittedAt: 1,
            },
            attempt: {
              attemptId: binding.attemptId,
              workId: binding.workId,
              attemptNumber: 1,
              executorCatId,
              createdAt: 1,
              executorBoundAt: 2,
            },
          };
        },
      },
    };
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke() {
        yield { type: 'done', catId: 'codex', timestamp: Date.now() };
      },
    };

    await collect(
      invokeSingleCat(deps, {
        catId: 'codex',
        service,
        prompt: 'managed delivery',
        userId: 'owner-1',
        ownerAuthProvenance: 'strict',
        threadId: 'thread-managed',
        isLastCat: true,
      }),
    );

    assert.equal(createCalls.length, 1);
    assert.deepEqual(createCalls[0][8], binding);
  });

  it('F275 leaves ordinary and non-strict invocations unbound', async () => {
    const createCalls = [];
    let bindCalls = 0;
    const deps = {
      ...makeDeps(),
      registry: {
        create: async (...args) => {
          createCalls.push(args);
          return { invocationId: `inv-${createCalls.length}`, callbackToken: `tok-${createCalls.length}` };
        },
        verify: async () => ({ ok: false, reason: 'unknown_invocation' }),
      },
      threadStore: {
        get: async (threadId) =>
          threadId === 'thread-ordinary'
            ? { createdBy: 'owner-1' }
            : { backlogItemId: 'item-managed', createdBy: 'owner-1' },
        updateParticipantActivity: async () => {},
      },
      workflowSopStore: {
        bindManagedWorkAttempt: async () => {
          bindCalls += 1;
          throw new Error('non-strict invocation must not reach the bind port');
        },
      },
    };
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke() {
        yield { type: 'done', catId: 'codex', timestamp: Date.now() };
      },
    };

    await collect(
      invokeSingleCat(deps, {
        catId: 'codex',
        service,
        prompt: 'ordinary chat',
        userId: 'owner-1',
        ownerAuthProvenance: 'strict',
        threadId: 'thread-ordinary',
        isLastCat: true,
      }),
    );
    await collect(
      invokeSingleCat(deps, {
        catId: 'codex',
        service,
        prompt: 'compatibility chat',
        userId: 'owner-1',
        ownerAuthProvenance: 'compatibility_fallback',
        threadId: 'thread-managed',
        isLastCat: true,
      }),
    );

    assert.equal(bindCalls, 0);
    assert.equal(createCalls.length, 2);
    assert.equal(createCalls[0][8], undefined);
    assert.equal(createCalls[1][8], undefined);
  });

  it('emits CAT_ERROR audit when service yields error before done', async () => {
    const errorService = {
      async *invoke() {
        yield { type: 'error', catId: 'codex', error: 'CLI 异常退出 (code: 1)', timestamp: Date.now() };
        yield { type: 'done', catId: 'codex', timestamp: Date.now() };
      },
    };

    const msgs = await collect(
      invokeSingleCat(makeDeps(), {
        catId: 'codex',
        service: errorService,
        prompt: 'test',
        userId: 'user1',
        threadId: 'thread-error',
        isLastCat: true,
      }),
    );

    assert.ok(
      msgs.some((m) => m.type === 'error'),
      'error should be yielded',
    );
    assert.ok(
      msgs.some((m) => m.type === 'done'),
      'done should be yielded',
    );
    assert.equal(
      msgs.find((m) => m.type === 'done')?.errorCode,
      'PROVIDER_EXECUTION_FAILED',
      'a forwarded provider error must stamp the terminal done so aggregate callers cannot report success',
    );

    // Wait for fire-and-forget audit writes
    await new Promise((r) => setTimeout(r, 150));

    const files = await readdir(tempDir);
    const auditContent = await readFile(join(tempDir, files[0]), 'utf-8');
    const events = auditContent
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    const threadEvents = events.filter((e) => e.threadId === 'thread-error');

    const responded = threadEvents.filter((e) => e.type === 'cat_responded');
    const catError = threadEvents.filter((e) => e.type === 'cat_error');

    assert.equal(responded.length, 0, 'should NOT have cat_responded when errors occurred');
    assert.ok(catError.length > 0, 'should have cat_error event');
    assert.ok(catError[0].data.error.includes('CLI'), 'cat_error should contain error message');
  });

  it('injects per-cat GIT_AUTHOR_NAME/GIT_COMMITTER_NAME into callbackEnv (email inherited)', async () => {
    const optionsSeen = [];
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke(_prompt, options) {
        optionsSeen.push(options ?? {});
        yield { type: 'done', catId: 'codex', timestamp: Date.now() };
      },
    };

    await collect(
      invokeSingleCat(makeDeps(), {
        catId: 'codex',
        service,
        prompt: 'test',
        userId: 'user-git-attr',
        threadId: 'thread-git-attr',
        parentInvocationId: 'parent-execution-wiring',
        isLastCat: true,
      }),
    );

    const callbackEnv = optionsSeen[0]?.callbackEnv ?? {};
    // codex = maine-coon breed; model comes from getCatModel('codex') (gpt-5.x family).
    // Proves the wiring: breed + the REAL model (not the catId) land in the spawn env author name.
    assert.match(callbackEnv.GIT_AUTHOR_NAME, /^MaineCoon-GPT-/);
    assert.equal(callbackEnv.GIT_COMMITTER_NAME, callbackEnv.GIT_AUTHOR_NAME);
    // Email is intentionally NOT set — it inherits git config (contribution graph stays on one account).
    assert.equal('GIT_AUTHOR_EMAIL' in callbackEnv, false);
    assert.equal('GIT_COMMITTER_EMAIL' in callbackEnv, false);
    assert.equal(
      callbackEnv.CAT_CAFE_EXECUTION_ID,
      'parent-execution-wiring',
      'owner manifests must bind the parent control-plane identity, never the child turn id',
    );
    assert.notEqual(callbackEnv.CAT_CAFE_INVOCATION_ID, callbackEnv.CAT_CAFE_EXECUTION_ID);
  });

  it('F262 reads and passes the thread member effort override on every invocation', async () => {
    const optionsSeen = [];
    const reads = [];
    let nextEffort = 'max';
    const deps = {
      ...makeDeps(),
      threadStore: {
        get: () => null,
        getMemberEffort(threadId, catId, userId) {
          reads.push({ threadId, catId, userId });
          return nextEffort;
        },
      },
    };
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke(_prompt, options) {
        optionsSeen.push(options ?? {});
        yield { type: 'done', catId: 'codex', timestamp: Date.now() };
      },
    };

    await collect(
      invokeSingleCat(deps, {
        catId: 'codex',
        service,
        prompt: 'test',
        userId: 'user-thread-effort',
        threadId: 'thread-effort-runtime',
        isLastCat: true,
      }),
    );

    nextEffort = 'low';
    await collect(
      invokeSingleCat(deps, {
        catId: 'codex',
        service,
        prompt: 'resumed turn',
        userId: 'user-thread-effort',
        threadId: 'thread-effort-runtime',
        isLastCat: true,
      }),
    );

    assert.ok(reads.length >= 2, 'both invocations must read their current effort; admission may revalidate it');
    reads.forEach((read) =>
      assert.deepEqual(read, {
        threadId: 'thread-effort-runtime',
        catId: 'codex',
        userId: 'user-thread-effort',
      }),
    );
    assert.equal(optionsSeen[0]?.reasoningEffortOverride, 'max');
    assert.equal(optionsSeen[1]?.reasoningEffortOverride, 'low');
  });

  it('F262 fails open to inherited effort and emits visible diagnostics when the override read fails', async () => {
    const optionsSeen = [];
    const deps = {
      ...makeDeps(),
      threadStore: {
        get: () => null,
        getMemberEffort() {
          throw new Error('redis unavailable');
        },
      },
    };
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke(_prompt, options) {
        optionsSeen.push(options ?? {});
        yield { type: 'done', catId: 'codex', timestamp: Date.now() };
      },
    };

    const messages = await collect(
      invokeSingleCat(deps, {
        catId: 'codex',
        service,
        prompt: 'test',
        userId: 'user-thread-effort',
        threadId: 'thread-effort-runtime',
        isLastCat: true,
      }),
    );

    assert.equal(optionsSeen[0]?.reasoningEffortOverride, undefined);
    const warning = messages.find((message) => {
      if (message.type !== 'system_info' || !message.content) return false;
      try {
        return JSON.parse(message.content).type === 'thread_effort_override_read_failed';
      } catch {
        return false;
      }
    });
    assert.ok(warning, 'read failure should be visible as system_info');
  });

  it('F291 resolves thread speed over member default for eligible Codex OAuth invocations', async () => {
    const optionsSeen = [];
    const reads = [];
    const base = catRegistry.getOrThrow('codex-sol').config;
    const previous = base.cli?.serviceTier;
    base.cli.serviceTier = 'standard';
    const deps = {
      ...makeDeps(),
      threadStore: {
        get: () => null,
        getMemberSpeed(threadId, catId, userId) {
          reads.push({ threadId, catId, userId });
          return 'fast';
        },
      },
    };
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke(_prompt, options) {
        optionsSeen.push(options ?? {});
        yield { type: 'done', catId: 'codex-sol', timestamp: Date.now() };
      },
    };

    try {
      await collect(
        invokeSingleCat(deps, {
          catId: 'codex-sol',
          service,
          prompt: 'test',
          userId: 'user-thread-speed',
          threadId: 'thread-speed-runtime',
          isLastCat: true,
        }),
      );
    } finally {
      if (previous === undefined) delete base.cli.serviceTier;
      else base.cli.serviceTier = previous;
    }

    assert.ok(reads.length > 0);
    reads.forEach((read) =>
      assert.deepEqual(read, {
        threadId: 'thread-speed-runtime',
        catId: 'codex-sol',
        userId: 'user-thread-speed',
      }),
    );
    assert.equal(optionsSeen[0]?.requestedServiceTier, 'fast');
  });

  it('F291 falls back to the member default and emits diagnostics when thread speed cannot be loaded', async () => {
    const optionsSeen = [];
    const base = catRegistry.getOrThrow('codex-sol').config;
    const previous = base.cli?.serviceTier;
    base.cli.serviceTier = 'standard';
    const deps = {
      ...makeDeps(),
      threadStore: {
        get: () => null,
        getMemberSpeed() {
          throw new Error('redis unavailable');
        },
      },
    };
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke(_prompt, options) {
        optionsSeen.push(options ?? {});
        yield { type: 'done', catId: 'codex-sol', timestamp: Date.now() };
      },
    };

    let messages;
    try {
      messages = await collect(
        invokeSingleCat(deps, {
          catId: 'codex-sol',
          service,
          prompt: 'test',
          userId: 'user-thread-speed',
          threadId: 'thread-speed-runtime',
          isLastCat: true,
        }),
      );
    } finally {
      if (previous === undefined) delete base.cli.serviceTier;
      else base.cli.serviceTier = previous;
    }

    assert.equal(optionsSeen[0]?.requestedServiceTier, 'standard');
    assert.ok(
      messages.some((message) => {
        if (message.type !== 'system_info' || !message.content) return false;
        return JSON.parse(message.content).type === 'thread_speed_override_read_failed';
      }),
    );
  });

  it('persists task progress snapshot with completed status on done', async () => {
    const { MemoryTaskProgressStore } = await import(
      '../dist/domains/cats/services/agents/invocation/MemoryTaskProgressStore.js'
    );
    const store = new MemoryTaskProgressStore();
    const deps = { ...makeDeps(), taskProgressStore: store };

    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke() {
        yield {
          type: 'system_info',
          catId: 'codex',
          content: JSON.stringify({
            type: 'task_progress',
            catId: 'codex',
            tasks: [{ id: 't1', subject: 'A', status: 'completed' }],
          }),
          timestamp: Date.now(),
        };
        yield { type: 'done', catId: 'codex', timestamp: Date.now() };
      },
    };

    await collect(
      invokeSingleCat(deps, {
        catId: 'codex',
        service,
        prompt: 'test',
        userId: 'user1',
        threadId: 'thread-progress-done',
        isLastCat: true,
      }),
    );

    const snap = await store.getSnapshot('thread-progress-done', 'codex');
    assert.ok(snap, 'snapshot should exist');
    assert.equal(snap.status, 'completed');
  });

  it('emits invocationId on task_progress system_info payloads', async () => {
    const deps = makeDeps();
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke() {
        yield {
          type: 'system_info',
          catId: 'codex',
          content: JSON.stringify({
            type: 'task_progress',
            catId: 'codex',
            tasks: [{ id: 't1', subject: 'A', status: 'in_progress' }],
          }),
          timestamp: Date.now(),
        };
        yield { type: 'done', catId: 'codex', timestamp: Date.now() };
      },
    };

    const msgs = await collect(
      invokeSingleCat(deps, {
        catId: 'codex',
        service,
        prompt: 'test',
        userId: 'user1',
        threadId: 'thread-progress-invocation-id',
        isLastCat: true,
      }),
    );

    const taskProgressMsg = msgs.find((m) => {
      if (m.type !== 'system_info' || !m.content) return false;
      try {
        return JSON.parse(m.content).type === 'task_progress';
      } catch {
        return false;
      }
    });
    assert.ok(taskProgressMsg, 'should include task_progress system_info');

    const payload = JSON.parse(taskProgressMsg.content);
    assert.equal(payload.type, 'task_progress');
    assert.equal(payload.invocationId, 'inv-1');
  });

  it('persists task progress snapshot with completed status on done even when tasks are not all completed', async () => {
    const { MemoryTaskProgressStore } = await import(
      '../dist/domains/cats/services/agents/invocation/MemoryTaskProgressStore.js'
    );
    const store = new MemoryTaskProgressStore();
    const deps = { ...makeDeps(), taskProgressStore: store };

    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke() {
        yield {
          type: 'system_info',
          catId: 'codex',
          content: JSON.stringify({
            type: 'task_progress',
            catId: 'codex',
            tasks: [{ id: 't1', subject: 'A', status: 'in_progress' }],
          }),
          timestamp: Date.now(),
        };
        yield { type: 'done', catId: 'codex', timestamp: Date.now() };
      },
    };

    await collect(
      invokeSingleCat(deps, {
        catId: 'codex',
        service,
        prompt: 'test',
        userId: 'user1',
        threadId: 'thread-progress-done-partial',
        isLastCat: true,
      }),
    );

    const snap = await store.getSnapshot('thread-progress-done-partial', 'codex');
    assert.ok(snap, 'snapshot should exist');
    assert.equal(snap.status, 'completed');
  });

  it('persists task progress snapshot with interrupted status on error', async () => {
    const { MemoryTaskProgressStore } = await import(
      '../dist/domains/cats/services/agents/invocation/MemoryTaskProgressStore.js'
    );
    const store = new MemoryTaskProgressStore();
    const deps = { ...makeDeps(), taskProgressStore: store };

    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke() {
        yield {
          type: 'system_info',
          catId: 'codex',
          content: JSON.stringify({
            type: 'task_progress',
            catId: 'codex',
            tasks: [{ id: 't1', subject: 'A', status: 'in_progress' }],
          }),
          timestamp: Date.now(),
        };
        yield { type: 'error', catId: 'codex', error: 'killed', timestamp: Date.now() };
        yield { type: 'done', catId: 'codex', timestamp: Date.now() };
      },
    };

    await collect(
      invokeSingleCat(deps, {
        catId: 'codex',
        service,
        prompt: 'test',
        userId: 'user1',
        threadId: 'thread-progress-error',
        isLastCat: true,
      }),
    );

    const snap = await store.getSnapshot('thread-progress-error', 'codex');
    assert.ok(snap, 'snapshot should exist');
    assert.equal(snap.status, 'interrupted');
  });

  it('does not emit user-visible error when taskProgressStore finalize write fails (should degrade)', async () => {
    const store = {
      async setSnapshot(snap) {
        if (snap.status !== 'running') throw new Error('finalize boom');
      },
      async getSnapshot() {
        return null;
      },
      async getThreadSnapshots() {
        return {};
      },
      async deleteSnapshot() {},
      async deleteThread() {},
    };

    const deps = { ...makeDeps(), taskProgressStore: store };
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke() {
        yield {
          type: 'system_info',
          catId: 'codex',
          content: JSON.stringify({
            type: 'task_progress',
            catId: 'codex',
            tasks: [{ id: 't1', subject: 'A', status: 'in_progress' }],
          }),
          timestamp: Date.now(),
        };
        yield { type: 'done', catId: 'codex', timestamp: Date.now() };
      },
    };

    const msgs = await collect(
      invokeSingleCat(deps, {
        catId: 'codex',
        service,
        prompt: 'test',
        userId: 'user1',
        threadId: 'thread-progress-finalize-throws',
        isLastCat: true,
      }),
    );

    assert.equal(msgs.filter((m) => m.type === 'error').length, 0, 'should not surface store failures as error');
    assert.ok(
      msgs.some((m) => m.type === 'done'),
      'done should still be yielded',
    );
  });

  it('finalize marks snapshot interrupted when invocation is aborted after progress (early iterator return)', async () => {
    const { MemoryTaskProgressStore } = await import(
      '../dist/domains/cats/services/agents/invocation/MemoryTaskProgressStore.js'
    );
    const store = new MemoryTaskProgressStore();
    const deps = { ...makeDeps(), taskProgressStore: store };

    const ac = new AbortController();
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke() {
        yield {
          type: 'system_info',
          catId: 'codex',
          content: JSON.stringify({
            type: 'task_progress',
            catId: 'codex',
            tasks: [{ id: 't1', subject: 'A', status: 'in_progress' }],
          }),
          timestamp: Date.now(),
        };
        // no done/error — simulating request abort / early close
      },
    };

    const it = invokeSingleCat(deps, {
      catId: 'codex',
      service,
      prompt: 'test',
      userId: 'user1',
      threadId: 'thread-progress-aborted',
      isLastCat: true,
      signal: ac.signal,
    })[Symbol.asyncIterator]();

    // consume until we see task_progress so lastTasks is populated
    for (let i = 0; i < 5; i++) {
      const next = await it.next();
      assert.equal(next.done, false);
      if (next.value?.type === 'system_info') {
        try {
          const parsed = JSON.parse(next.value.content);
          if (parsed?.type === 'task_progress') break;
        } catch {
          // ignore
        }
      }
      if (i === 4) assert.fail('expected to receive task_progress before abort');
    }

    // abort and close early
    ac.abort();
    await it.return();

    const snap = await store.getSnapshot('thread-progress-aborted', 'codex');
    assert.ok(snap, 'snapshot should exist');
    assert.equal(snap.status, 'interrupted');
    assert.equal(snap.interruptReason, 'aborted');
  });

  it('does not downgrade completed snapshot when abort happens after done (consumer closes iterator)', async () => {
    const { MemoryTaskProgressStore } = await import(
      '../dist/domains/cats/services/agents/invocation/MemoryTaskProgressStore.js'
    );
    const store = new MemoryTaskProgressStore();
    const deps = { ...makeDeps(), taskProgressStore: store };

    const ac = new AbortController();
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke() {
        yield {
          type: 'system_info',
          catId: 'codex',
          content: JSON.stringify({
            type: 'task_progress',
            catId: 'codex',
            tasks: [{ id: 't1', subject: 'A', status: 'in_progress' }],
          }),
          timestamp: Date.now(),
        };
        yield { type: 'done', catId: 'codex', timestamp: Date.now() };
      },
    };

    const it = invokeSingleCat(deps, {
      catId: 'codex',
      service,
      prompt: 'test',
      userId: 'user1',
      threadId: 'thread-progress-abort-after-done',
      isLastCat: true,
      signal: ac.signal,
    })[Symbol.asyncIterator]();

    let sawDone = false;
    for (let i = 0; i < 20; i++) {
      const next = await it.next();
      assert.equal(next.done, false);
      if (next.value?.type === 'done') {
        sawDone = true;
        break;
      }
    }
    assert.ok(sawDone, 'expected to see done before abort');

    ac.abort();
    await it.return();

    const snap = await store.getSnapshot('thread-progress-abort-after-done', 'codex');
    assert.ok(snap, 'snapshot should exist');
    assert.equal(snap.status, 'completed');
    assert.equal(snap.interruptReason, undefined);
  });

  it('keeps completed status even if first finalize write fails then aborts after done', async () => {
    const store = (() => {
      const snaps = new Map();
      let failOnce = true;
      return {
        async setSnapshot(snap) {
          if (snap.status !== 'running' && failOnce) {
            failOnce = false;
            throw new Error('finalize boom once');
          }
          snaps.set(`${snap.threadId}:${snap.catId}`, snap);
        },
        async getSnapshot(threadId, catId) {
          return snaps.get(`${threadId}:${catId}`) ?? null;
        },
        async getThreadSnapshots() {
          return {};
        },
        async deleteSnapshot() {},
        async deleteThread() {},
      };
    })();

    const deps = { ...makeDeps(), taskProgressStore: store };
    const ac = new AbortController();
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke() {
        yield {
          type: 'system_info',
          catId: 'codex',
          content: JSON.stringify({
            type: 'task_progress',
            catId: 'codex',
            tasks: [{ id: 't1', subject: 'A', status: 'in_progress' }],
          }),
          timestamp: Date.now(),
        };
        yield { type: 'done', catId: 'codex', timestamp: Date.now() };
      },
    };

    const it = invokeSingleCat(deps, {
      catId: 'codex',
      service,
      prompt: 'test',
      userId: 'user1',
      threadId: 'thread-progress-finalize-fails-then-abort',
      isLastCat: true,
      signal: ac.signal,
    })[Symbol.asyncIterator]();

    // consume until done (first finalize will throw once)
    for (let i = 0; i < 20; i++) {
      const next = await it.next();
      assert.equal(next.done, false);
      if (next.value?.type === 'done') break;
      if (i === 19) assert.fail('expected to see done');
    }

    ac.abort();
    await it.return();

    const snap = await store.getSnapshot('thread-progress-finalize-fails-then-abort', 'codex');
    assert.ok(snap, 'snapshot should exist');
    assert.equal(snap.status, 'completed');
  });

  it('emits CAT_RESPONDED audit when service yields text + done (no errors)', async () => {
    const normalService = {
      async *invoke() {
        yield { type: 'text', catId: 'opus', content: 'hello', timestamp: Date.now() };
        yield { type: 'done', catId: 'opus', timestamp: Date.now() };
      },
    };

    await collect(
      invokeSingleCat(makeDeps(), {
        catId: 'opus',
        service: normalService,
        prompt: 'test',
        userId: 'user1',
        threadId: 'thread-normal',
        isLastCat: true,
      }),
    );

    await new Promise((r) => setTimeout(r, 150));

    const files = await readdir(tempDir);
    const auditContent = await readFile(join(tempDir, files[0]), 'utf-8');
    const events = auditContent
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l));
    const threadEvents = events.filter((e) => e.threadId === 'thread-normal');

    const responded = threadEvents.filter((e) => e.type === 'cat_responded');
    const catError = threadEvents.filter((e) => e.type === 'cat_error');

    assert.ok(responded.length > 0, 'should have cat_responded for normal path');
    assert.equal(catError.length, 0, 'should NOT have cat_error for normal path');
  });

  [
    { name: 'threshold', used: 160_000, window: 200_000, reason: 'threshold' },
    { name: 'budget', used: 90_000, window: 100_000, reason: 'budget_exhausted' },
    { name: 'deferred', used: 160_000, window: 200_000, reason: 'threshold' },
    { name: 'no-seal' },
    { name: 'replacement' },
  ].forEach(({ name, used, window, reason }) => {
    it(`#1580 archives exactly one real done in its owning session (${name})`, async (t) => {
      const { _setTestStrategyOverride, _clearTestStrategyOverrides } = await import(
        '../dist/config/session-strategy.js'
      );
      _setTestStrategyOverride('codex', { strategy: 'handoff', thresholds: { warn: 0.75, action: 0.85 } });
      t.after(_clearTestStrategyOverrides);
      const { resolveContextCapacity } = await import('../dist/config/context-capacity.js');
      const { SessionChainStore } = await import('../dist/domains/cats/services/stores/ports/SessionChainStore.js');
      const { SessionSealer } = await import('../dist/domains/cats/services/session/SessionSealer.js');
      const { TranscriptWriter } = await import('../dist/domains/cats/services/session/TranscriptWriter.js');
      const { TranscriptReader } = await import('../dist/domains/cats/services/session/TranscriptReader.js');
      const { TranscriptInvocationReader } = await import(
        '../dist/domains/cats/services/session/transcript-index/TranscriptInvocationReader.js'
      );
      const dataDir = join(testGlobalConfigRoot, 'transcripts');
      const store = new SessionChainStore();
      const writer = new TranscriptWriter({ dataDir });
      const sealer = new SessionSealer(store, writer);
      const finalizations = [];
      const finalize = sealer.finalize.bind(sealer);
      sealer.finalize = (args) => {
        const pending = finalize(args);
        finalizations.push(pending);
        return pending;
      };
      const threadId = `thread-1580-${name}`;
      const archivePath = (record) =>
        join(dataDir, 'threads', threadId, 'codex', 'sessions', record.id, 'events.jsonl');
      let oldArchive;
      const usage =
        used === undefined
          ? undefined
          : {
              inputTokens: used,
              lastTurnInputTokens: used,
              outputTokens: 10,
              contextWindowSize: window,
            };
      const service = {
        contextCapability: () => ({
          provider: 'test',
          carrier: 'test_stream',
          reportsRuntimeWindow: true,
          authoritativeUsage: true,
          nativeWindowControl: false,
          nativeCompressionControl: false,
          observesCompression: false,
          reason: 'isolated writer regression',
        }),
        async *invoke(prompt, options) {
          await options.beforeProviderLaunch({
            v: 1,
            message: { body: prompt },
            nativeInstructions: [],
            runtime: { provider: 'openai', carrier: 'app_server' },
            tools: { finalSurface: 'unknown' },
            providerNativeVisibility: 'unknown',
          });
          yield { type: 'session_init', catId: 'codex', sessionId: `cli-${name}`, timestamp: Date.now() };
          yield { type: 'text', catId: 'codex', content: 'real output', timestamp: Date.now() };
          if (name === 'replacement') {
            yield { type: 'session_init', catId: 'codex', sessionId: 'cli-replaced', timestamp: Date.now() };
            await Promise.all(finalizations);
            oldArchive = await readFile(archivePath(store.getChain('codex', threadId, 'user1')[0]), 'utf8');
            yield { type: 'error', catId: 'codex', error: 'model_not_found', timestamp: Date.now() };
          }
          if (name === 'deferred') {
            yield { type: 'agent_loop', catId: 'codex', metadata: { usage }, timestamp: Date.now() };
            yield { type: 'text', catId: 'codex', content: 'after threshold', timestamp: Date.now() };
          }
          yield {
            type: 'done',
            catId: 'codex',
            timestamp: Date.now(),
            ...(usage && name !== 'deferred' ? { metadata: { usage } } : {}),
          };
        },
      };
      const messages = await collect(
        invokeSingleCat(
          {
            ...makeDeps(),
            sessionChainStore: store,
            sessionSealer: sealer,
            transcriptWriter: writer,
          },
          {
            catId: 'codex',
            threadId,
            userId: 'user1',
            prompt: 'test',
            service,
            isLastCat: true,
            rebuildPromptAfterSessionSeal: async () => 'rebuilt test prompt',
            capacitySnapshot: {
              capacity: resolveContextCapacity({ catId: 'codex', memberWindowTokens: window ?? 200_000 }),
              capability: service.contextCapability(),
              memberWindowTokens: window ?? 200_000,
              nativeWindowTokens: window ?? 200_000,
              model: 'test-model',
              binding: { model: 'test-model', windowTokens: window ?? 200_000, source: 'service_spawn' },
            },
          },
        ),
      );
      assert.ok(
        messages.some((message) => message.type === 'done'),
        JSON.stringify(messages),
      );
      assert.deepEqual(
        messages.filter((message) => message.type === 'error').map((message) => message.error),
        name === 'replacement' ? ['model_not_found'] : [],
      );
      await Promise.all(finalizations);
      await writer.drainPendingWrites();
      const chain = store.getChain('codex', threadId, 'user1');
      const current = chain.at(-1);
      if (reason) {
        assert.equal(
          current.status,
          'sealed',
          JSON.stringify(messages.filter((message) => message.type === 'system_info')),
        );
        assert.equal(current.sealReason, reason);
        assert.equal(store.getActive('codex', threadId, 'user1'), null);
      } else {
        assert.equal(current.status, 'active');
        const active = await writer.readActiveEvents({
          sessionId: current.id,
          threadId: current.threadId,
          catId: current.catId,
          cliSessionId: current.cliSessionId,
          seq: current.seq,
        });
        assert.equal(active.filter((entry) => entry.event.type === 'done').length, 1);
        await sealer.requestSeal({ sessionId: current.id, reason: 'manual' });
        await sealer.finalize({ sessionId: current.id });
      }
      const archive = await readFile(archivePath(current), 'utf8');
      const events = archive
        .trim()
        .split('\n')
        .map((line) => JSON.parse(line));
      assert.equal(
        events.filter((entry) => entry.event.type === 'done').length,
        1,
        'sealed archive must retain done exactly once',
      );
      const done = events.find((entry) => entry.event.type === 'done');
      assert.equal(done.sessionId, current.id);
      assert.equal(done.invocationId, 'inv-1');
      if (reason) {
        assert.ok(
          events.findIndex((entry) => entry.event.type === 'done') <
            events.findIndex(
              (entry) =>
                entry.event.type === 'system_info' && JSON.parse(entry.event.content).type === 'session_seal_requested',
            ),
          'done must enter the archive before the seal marker',
        );
      }
      if (name === 'deferred') {
        assert.ok(events.some((entry) => entry.event.content === 'after threshold'));
      }
      if (name === 'no-seal') {
        assert.equal(events.at(-1).event.type, 'done');
        assert.equal(
          events.some(
            (entry) =>
              entry.event.type === 'system_info' && JSON.parse(entry.event.content).type === 'session_seal_requested',
          ),
          false,
        );
      }
      if (name === 'replacement') {
        assert.equal(
          await readFile(archivePath(chain[0]), 'utf8'),
          oldArchive,
          'replacement must not rewrite the old archive',
        );
        assert.equal(
          oldArchive
            .trim()
            .split('\n')
            .map((line) => JSON.parse(line))
            .some((entry) => entry.event.type === 'done'),
          false,
        );
      }
      // Reopen readers without live buffers: both list and detail must use the sealed archive.
      const indexedSession = store.get(current.id);
      const index = new TranscriptInvocationReader(new TranscriptReader({ dataDir }));
      const list = await index.list([indexedSession], 10);
      const summary = list.invocations[0];
      const detail = await index.readInvocation([indexedSession], summary.invocationId);
      assert.equal(summary.status, name === 'replacement' ? 'error' : 'done');
      assert.deepEqual(detail.get(current.id).summary, summary);
      assert.equal(await readFile(archivePath(current), 'utf8'), archive, 'reading must preserve the archive');
    });
  });

  it('F8: yields invocation_usage system_info when done has metadata.usage', async () => {
    const usageService = {
      async *invoke() {
        yield { type: 'text', catId: 'opus', content: 'answer', timestamp: Date.now() };
        yield {
          type: 'done',
          catId: 'opus',
          timestamp: Date.now(),
          metadata: {
            provider: 'anthropic',
            model: 'opus',
            usage: { inputTokens: 1000, outputTokens: 500, costUsd: 0.03 },
          },
        };
      },
    };

    const msgs = await collect(
      invokeSingleCat(makeDeps(), {
        catId: 'opus',
        service: usageService,
        prompt: 'test',
        userId: 'user1',
        threadId: 'thread-usage',
        isLastCat: true,
      }),
    );

    const usageInfos = msgs.filter((m) => {
      if (m.type !== 'system_info') return false;
      try {
        const parsed = JSON.parse(m.content);
        return parsed.type === 'invocation_usage';
      } catch {
        return false;
      }
    });

    assert.equal(usageInfos.length, 1, 'should yield exactly one invocation_usage system_info');
    const payload = JSON.parse(usageInfos[0].content);
    assert.equal(payload.catId, 'opus');
    assert.equal(payload.usage.inputTokens, 1000);
    assert.equal(payload.usage.outputTokens, 500);
    assert.equal(payload.usage.costUsd, 0.03);
  });

  it('F319 Phase E.1: invocation_usage carries the observed served facts so live bubbles see them without a reload', async () => {
    const servedService = {
      async *invoke() {
        yield { type: 'text', catId: 'codex-sol', content: 'OK', timestamp: Date.now() };
        yield {
          type: 'done',
          catId: 'codex-sol',
          timestamp: Date.now(),
          metadata: {
            provider: 'openai',
            model: 'gpt-5.6-sol',
            usage: { inputTokens: 10, outputTokens: 2 },
            servedModel: 'gpt-5.6-sol',
            servedResponseId: 'resp_live_1',
            servedModelSource: 'ws_response_object',
            modelVerified: true,
            upstreamTurnStateLength: 312,
            upstreamSafetyBufferingFasterModel: 'gpt-5.6-luna',
            upstreamSafetyBuffering: false,
          },
        };
      },
    };
    const msgs = await collect(
      invokeSingleCat(makeDeps(), {
        catId: 'codex-sol',
        service: servedService,
        prompt: 'test',
        userId: 'user1',
        threadId: 'thread-served-live',
        isLastCat: true,
      }),
    );
    const payload = msgs
      .filter((m) => m.type === 'system_info')
      .map((m) => JSON.parse(m.content))
      .find((p) => p.type === 'invocation_usage');
    assert.ok(payload, 'invocation_usage must be emitted');
    assert.deepEqual(payload.served, {
      servedModel: 'gpt-5.6-sol',
      servedResponseId: 'resp_live_1',
      servedModelSource: 'ws_response_object',
      upstreamTurnStateLength: 312,
      upstreamSafetyBufferingFasterModel: 'gpt-5.6-luna',
      upstreamSafetyBuffering: false,
    });
  });

  it('F319 Phase E.1: no served facts observed → invocation_usage has no served key (unobserved stays absent)', async () => {
    const plainService = {
      async *invoke() {
        yield { type: 'text', catId: 'opus', content: 'hi', timestamp: Date.now() };
        yield {
          type: 'done',
          catId: 'opus',
          timestamp: Date.now(),
          metadata: { provider: 'anthropic', model: 'opus', usage: { inputTokens: 1, outputTokens: 1 } },
        };
      },
    };
    const msgs = await collect(
      invokeSingleCat(makeDeps(), {
        catId: 'opus',
        service: plainService,
        prompt: 'test',
        userId: 'user1',
        threadId: 'thread-served-none',
        isLastCat: true,
      }),
    );
    const payload = msgs
      .filter((m) => m.type === 'system_info')
      .map((m) => JSON.parse(m.content))
      .find((p) => p.type === 'invocation_usage');
    assert.ok(payload);
    assert.equal(Object.hasOwn(payload, 'served'), false);
  });

  it('F8: does not yield invocation_usage when done has no usage', async () => {
    const noUsageService = {
      async *invoke() {
        yield { type: 'text', catId: 'opus', content: 'hello', timestamp: Date.now() };
        yield { type: 'done', catId: 'opus', timestamp: Date.now() };
      },
    };

    const msgs = await collect(
      invokeSingleCat(makeDeps(), {
        catId: 'opus',
        service: noUsageService,
        prompt: 'test',
        userId: 'user1',
        threadId: 'thread-no-usage',
        isLastCat: true,
      }),
    );

    const usageInfos = msgs.filter((m) => {
      if (m.type !== 'system_info') return false;
      try {
        const parsed = JSON.parse(m.content);
        return parsed.type === 'invocation_usage';
      } catch {
        return false;
      }
    });

    assert.equal(usageInfos.length, 0, 'should not yield invocation_usage when no usage data');
  });

  it('F24: creates SessionRecord on session_init when sessionChainStore provided', async () => {
    const { SessionChainStore } = await import('../dist/domains/cats/services/stores/ports/SessionChainStore.js');
    const sessionChainStore = new SessionChainStore();

    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke() {
        yield { type: 'session_init', catId: 'opus', sessionId: 'cli-sess-abc', timestamp: Date.now() };
        yield { type: 'text', catId: 'opus', content: 'hello', timestamp: Date.now() };
        yield { type: 'done', catId: 'opus', timestamp: Date.now() };
      },
    };

    const deps = { ...makeDeps(), sessionChainStore };
    await collect(
      invokeSingleCat(deps, {
        catId: 'opus',
        service,
        prompt: 'test',
        userId: 'user1',
        threadId: 'thread-f24-init',
        isLastCat: true,
      }),
    );

    const active = sessionChainStore.getActive('opus', 'thread-f24-init');
    assert.ok(active, 'should have created an active SessionRecord');
    assert.equal(active.cliSessionId, 'cli-sess-abc');
    assert.equal(active.catId, 'opus');
    assert.equal(active.threadId, 'thread-f24-init');
    assert.equal(active.status, 'active');
  });

  it('#1329 creates a one-node logical chain even when the carrier emits no session_init', async () => {
    const { SessionChainStore } = await import('../dist/domains/cats/services/stores/ports/SessionChainStore.js');
    const sessionChainStore = new SessionChainStore();
    const transcriptSessions = [];
    const transcriptWriter = {
      appendEvent: (session) => transcriptSessions.push(session),
    };
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke() {
        yield { type: 'text', catId: 'opus', content: 'logical session output', timestamp: Date.now() };
        yield { type: 'done', catId: 'opus', timestamp: Date.now() };
      },
    };

    await collect(
      invokeSingleCat(
        { ...makeDeps(), sessionChainStore, transcriptWriter },
        {
          catId: 'opus',
          service,
          prompt: 'test',
          userId: 'user1',
          threadId: 'thread-one-node-no-init',
          isLastCat: true,
        },
      ),
    );

    const chain = sessionChainStore.getChain('opus', 'thread-one-node-no-init');
    assert.equal(chain.length, 1);
    assert.equal(chain[0].cliSessionId, undefined, 'runtime ID remains optional late-bound metadata');
    assert.equal(chain[0].status, 'active');
    assert.ok(transcriptSessions.length > 0);
    assert.equal(
      transcriptSessions.some((session) => session.cliSessionId !== undefined),
      false,
      'logical transcript envelopes must not fabricate the Clowder session ID as a provider runtime ID',
    );
  });

  it('#1329 fails closed before provider launch when logical session creation fails', async () => {
    const { SessionChainStore } = await import('../dist/domains/cats/services/stores/ports/SessionChainStore.js');
    const sessionChainStore = new SessionChainStore();
    sessionChainStore.getOrCreateActive = () => {
      throw new Error('deliberate logical session store failure');
    };
    let invokeCount = 0;
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke() {
        invokeCount += 1;
        yield { type: 'done', catId: 'opus', timestamp: Date.now() };
      },
    };

    const messages = await collect(
      invokeSingleCat(
        { ...makeDeps(), sessionChainStore },
        {
          catId: 'opus',
          service,
          prompt: 'must not reach provider',
          userId: 'user-session-store-failure',
          threadId: 'thread-session-store-failure',
          isLastCat: true,
        },
      ),
    );

    assert.equal(invokeCount, 0, 'provider must not launch without the required logical session record');
    assert.ok(
      messages.some(
        (message) => message.type === 'error' && String(message.error).includes('logical session store failure'),
      ),
      'the invocation must surface the session-store failure',
    );
    assert.ok(
      messages.some((message) => message.type === 'done'),
      'the failed invocation still terminates',
    );
  });

  it('#1329 isolates logical session policy by user on the shared default thread', async () => {
    const { SessionChainStore } = await import('../dist/domains/cats/services/stores/ports/SessionChainStore.js');
    const sessionChainStore = new SessionChainStore();
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke() {
        yield { type: 'done', catId: 'opus', timestamp: Date.now() };
      },
    };
    const policy = (strategy, revision) => ({
      config: { strategy, thresholds: { warn: 0.8, action: 0.9 } },
      source: 'runtime_override',
      revision,
      changedAt: 10,
      execution: { status: 'unavailable', missingCapabilities: [] },
    });
    const deps = { ...makeDeps(), sessionChainStore };

    await collect(
      invokeSingleCat(deps, {
        catId: 'opus',
        service,
        prompt: 'owner A',
        userId: 'user-a',
        threadId: 'default',
        isLastCat: true,
        sessionPolicySnapshot: policy('compress', 'revision-a'),
      }),
    );
    await collect(
      invokeSingleCat(deps, {
        catId: 'opus',
        service,
        prompt: 'owner B',
        userId: 'user-b',
        threadId: 'default',
        isLastCat: true,
        sessionPolicySnapshot: policy('handoff', 'revision-b'),
      }),
    );

    const ownerA = sessionChainStore.getActive('opus', 'default', 'user-a');
    const ownerB = sessionChainStore.getActive('opus', 'default', 'user-b');
    assert.ok(ownerA);
    assert.ok(ownerB);
    assert.notEqual(ownerA.id, ownerB.id);
    assert.equal(ownerA.appliedPolicy.revision, 'revision-a');
    assert.equal(ownerB.appliedPolicy.revision, 'revision-b');
    assert.equal(sessionChainStore.getChain('opus', 'default', 'user-a').length, 1);
    assert.equal(sessionChainStore.getChain('opus', 'default', 'user-b').length, 1);
  });

  it('keeps an approved sealed history separate when the first replacement launch fails before assigning a native ID', async () => {
    const { SessionChainStore } = await import('../dist/domains/cats/services/stores/ports/SessionChainStore.js');
    const sessionChainStore = new SessionChainStore();
    const owner = { catId: 'codex', userId: 'owner', threadId: 'thread-recovered' };
    const old = sessionChainStore.create({ ...owner, cliSessionId: 'sealed-native' });
    sessionChainStore.transitionToSealing(old.id, 'codex_legacy_history_recovery:original-failed-message');
    sessionChainStore.update(old.id, { status: 'sealed' });
    const { watcherSessionChainKey } = await import('../dist/domains/cats/services/session/session-scope.js');
    const watcher = sessionChainStore.create({
      ...owner,
      sessionPurpose: 'watcher',
      chainKey: watcherSessionChainKey(owner.userId, owner.catId, owner.threadId),
    });
    let pointer = old.cliSessionId;
    const observed = [];
    const deps = {
      ...makeDeps(),
      sessionChainStore,
      sessionManager: {
        get: async () => pointer,
        store: async (_user, _cat, _thread, id) => {
          pointer = id;
        },
        delete: async () => assert.fail('Recovery must preserve the prior runtime pointer until replacement'),
      },
    };
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      requiresExactSavedResume: () => true,
      async *invoke(_prompt, options) {
        observed.push(options.cliSessionId);
        if (observed.length === 1) {
          yield {
            type: 'error',
            catId: owner.catId,
            error: 'plugin unavailable before native start',
            timestamp: Date.now(),
          };
        } else {
          yield { type: 'session_init', catId: owner.catId, sessionId: 'recovered-native', timestamp: Date.now() };
        }
        yield { type: 'done', catId: owner.catId, timestamp: Date.now() };
      },
    };
    const run = () => collect(invokeSingleCat(deps, { ...owner, service, prompt: 'read progress', isLastCat: true }));
    const initial = await run();
    assert.ok(initial.some((event) => event.error === 'plugin unavailable before native start'));
    const fresh = sessionChainStore.getActive(owner.catId, owner.threadId, owner.userId);
    assert.ok(fresh && fresh.id !== old.id);
    assert.equal(fresh.cliSessionId, undefined);
    assert.equal(pointer, old.cliSessionId);

    const foreign = sessionChainStore.create({ ...owner, threadId: 'unrelated', cliSessionId: 'unrelated-native' });
    pointer = foreign.cliSessionId;
    assert.ok((await run()).some((event) => event.error?.includes('session_runtime_id_binding_conflict')));
    assert.deepEqual(observed, [undefined]);
    pointer = old.cliSessionId;

    const retry = await run();
    assert.deepEqual(
      retry.filter((event) => event.type === 'error'),
      [],
    );
    assert.deepEqual(observed, [undefined, undefined]);
    assert.equal(sessionChainStore.get(fresh.id).cliSessionId, 'recovered-native');
    assert.equal(sessionChainStore.getByCliSessionId('sealed-native').id, old.id);
    assert.equal(sessionChainStore.get(old.id).status, 'sealed');
    assert.equal(sessionChainStore.get(watcher.id).cliSessionId, undefined);
    assert.equal(sessionChainStore.getByCliSessionId('unrelated-native').id, foreign.id);
    assert.equal(pointer, 'recovered-native');
    assert.ok(!(await run()).some((event) => event.type === 'error'));
    assert.deepEqual(observed, [undefined, undefined, 'recovered-native']);
  });

  it('#1329 never resumes a runtime ID owned by another logical session', async () => {
    const { SessionChainStore } = await import('../dist/domains/cats/services/stores/ports/SessionChainStore.js');
    const sessionChainStore = new SessionChainStore();
    sessionChainStore.create({
      cliSessionId: 'cli-owned-by-a',
      threadId: 'default',
      catId: 'opus',
      userId: 'user-a',
    });
    let optionsSeen;
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke(_prompt, options) {
        optionsSeen = options;
        yield { type: 'done', catId: 'opus', timestamp: Date.now() };
      },
    };

    await collect(
      invokeSingleCat(
        {
          ...makeDeps(),
          sessionChainStore,
          sessionManager: {
            get: async () => 'cli-owned-by-a',
            store: async () => {},
            delete: async () => {},
          },
        },
        {
          catId: 'opus',
          service,
          prompt: 'owner B',
          userId: 'user-b',
          threadId: 'default',
          isLastCat: true,
        },
      ),
    );

    assert.equal(optionsSeen.cliSessionId, undefined);
    assert.equal(sessionChainStore.getActive('opus', 'default', 'user-a').cliSessionId, 'cli-owned-by-a');
    assert.equal(sessionChainStore.getActive('opus', 'default', 'user-b').cliSessionId, undefined);
  });

  it('#1329 fails session_init when its runtime ID belongs to another logical session', async () => {
    const { SessionChainStore } = await import('../dist/domains/cats/services/stores/ports/SessionChainStore.js');
    const sessionChainStore = new SessionChainStore();
    const runtimeOwner = sessionChainStore.create({
      cliSessionId: 'cli-owned-by-a',
      threadId: 'thread-runtime-owner',
      catId: 'codex',
      userId: 'user-a',
    });
    const storedSessionIds = [];
    let providerContinuedAfterInit = false;
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke() {
        yield { type: 'session_init', catId: 'opus', sessionId: 'cli-owned-by-a', timestamp: Date.now() };
        providerContinuedAfterInit = true;
        yield { type: 'text', catId: 'opus', content: 'must not escape', timestamp: Date.now() };
        yield { type: 'done', catId: 'opus', timestamp: Date.now() };
      },
    };

    const messages = await collect(
      invokeSingleCat(
        {
          ...makeDeps(),
          sessionChainStore,
          sessionManager: {
            get: async () => undefined,
            store: async (_userId, _catId, _threadId, sessionId) => storedSessionIds.push(sessionId),
            delete: async () => {},
          },
        },
        {
          catId: 'opus',
          service,
          prompt: 'owner B',
          userId: 'user-b',
          threadId: 'thread-runtime-consumer',
          isLastCat: true,
        },
      ),
    );

    assert.equal(providerContinuedAfterInit, false, 'binding conflict must terminate the provider stream');
    assert.deepEqual(storedSessionIds, [], 'a rejected runtime ID must not enter the resume store');
    assert.ok(
      messages.some(
        (message) => message.type === 'error' && String(message.error).includes('session_runtime_id_binding_conflict'),
      ),
      'the binding conflict must be surfaced as an invocation error',
    );
    assert.equal(sessionChainStore.getActive('opus', 'thread-runtime-consumer', 'user-b').cliSessionId, undefined);
    assert.equal(sessionChainStore.getByCliSessionId('cli-owned-by-a').id, runtimeOwner.id);
  });

  it('#1329 rejects an ephemeral runtime-ID rotation claimed by another logical session', async () => {
    const { SessionChainStore } = await import('../dist/domains/cats/services/stores/ports/SessionChainStore.js');
    const sessionChainStore = new SessionChainStore();
    const active = sessionChainStore.create({
      cliSessionId: 'acp-owner-b-original',
      threadId: 'thread-ephemeral-consumer',
      catId: 'gemini',
      userId: 'user-b',
    });
    const runtimeOwner = sessionChainStore.create({
      cliSessionId: 'acp-owned-by-a',
      threadId: 'thread-ephemeral-owner',
      catId: 'gemini',
      userId: 'user-a',
    });
    const storedSessionIds = [];
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke() {
        yield {
          type: 'session_init',
          catId: 'gemini',
          sessionId: 'acp-owned-by-a',
          ephemeralSession: true,
          timestamp: Date.now(),
        };
        yield { type: 'done', catId: 'gemini', timestamp: Date.now() };
      },
    };

    const messages = await collect(
      invokeSingleCat(
        {
          ...makeDeps(),
          sessionChainStore,
          sessionManager: {
            get: async () => 'acp-owner-b-original',
            store: async (_userId, _catId, _threadId, sessionId) => storedSessionIds.push(sessionId),
            delete: async () => {},
          },
        },
        {
          catId: 'gemini',
          service,
          prompt: 'owner B',
          userId: 'user-b',
          threadId: 'thread-ephemeral-consumer',
          isLastCat: true,
        },
      ),
    );

    assert.deepEqual(storedSessionIds, [], 'a rejected ephemeral ID must not enter the resume store');
    assert.ok(
      messages.some(
        (message) => message.type === 'error' && String(message.error).includes('session_runtime_id_binding_conflict'),
      ),
    );
    assert.equal(sessionChainStore.get(active.id).cliSessionId, 'acp-owner-b-original');
    assert.equal(sessionChainStore.getByCliSessionId('acp-owned-by-a').id, runtimeOwner.id);
  });

  it('#1329 scopes every invocation capacity-pin lookup to the session owner', async () => {
    const { SessionChainStore } = await import('../dist/domains/cats/services/stores/ports/SessionChainStore.js');
    const sessionChainStore = new SessionChainStore();
    const getActive = sessionChainStore.getActive.bind(sessionChainStore);
    const unscopedLookups = [];
    sessionChainStore.getActive = (catId, threadId, ownerUserId) => {
      if (ownerUserId === undefined) unscopedLookups.push({ catId, threadId });
      return getActive(catId, threadId, ownerUserId);
    };
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke() {
        yield { type: 'session_init', catId: 'opus', sessionId: 'cli-owner-scoped-pin', timestamp: Date.now() };
        yield {
          type: 'done',
          catId: 'opus',
          timestamp: Date.now(),
          metadata: {
            usage: {
              inputTokens: 1_000,
              outputTokens: 10,
              contextWindowSize: 100_000,
            },
          },
        };
      },
    };

    await collect(
      invokeSingleCat(
        { ...makeDeps(), sessionChainStore },
        {
          catId: 'opus',
          service,
          prompt: 'test',
          userId: 'user-owner-scoped-pin',
          threadId: 'default',
          isLastCat: true,
        },
      ),
    );

    assert.deepEqual(unscopedLookups, []);
  });

  it('#1329 does not promote prior-invocation health into this invocation usage proof', async () => {
    const { SessionChainStore } = await import('../dist/domains/cats/services/stores/ports/SessionChainStore.js');
    const sessionChainStore = new SessionChainStore();
    const prior = sessionChainStore.create({
      cliSessionId: 'cli-prior-health',
      threadId: 'thread-prior-health-proof',
      catId: 'codex',
      userId: 'user1',
    });
    sessionChainStore.update(prior.id, {
      contextHealth: {
        usedTokens: 90_000,
        windowTokens: 100_000,
        fillRatio: 0.9,
        source: 'exact',
        usedFrom: 'context',
        measuredAt: Date.now(),
      },
    });
    const capability = {
      provider: 'openai',
      carrier: 'exec_json',
      reportsRuntimeWindow: true,
      authoritativeUsage: true,
      usageTelemetry: 'available',
      nativeWindowControl: true,
      nativeCompressionControl: true,
      observesCompression: true,
      reason: 'test carrier',
    };
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      contextCapability: () => capability,
      async *invoke() {
        yield {
          type: 'done',
          catId: 'codex',
          timestamp: Date.now(),
          metadata: {
            usage: {
              contextUsedTokens: 10_000,
              contextWindowSize: 100_000,
            },
          },
        };
      },
    };
    const sessionSealer = {
      async requestSeal() {
        assert.fail('prior-invocation health must not trigger a seal');
      },
      async finalize() {},
    };

    const messages = await collect(
      invokeSingleCat(
        { ...makeDeps(), sessionChainStore, sessionSealer },
        {
          catId: 'codex',
          service,
          capacitySnapshot: {
            capacity: {
              windowTokens: 100_000,
              inputCeilingTokens: 95_000,
              source: 'reported',
              provenance: 'same carrier report',
              actionable: true,
            },
            capability,
            memberWindowTokens: null,
            model: 'gpt-test',
          },
          prompt: 'test',
          userId: 'user1',
          threadId: 'thread-prior-health-proof',
          isLastCat: true,
          rebuildPromptAfterSessionSeal: async () => 'rebuilt',
        },
      ),
    );

    const created = messages
      .filter((message) => message.type === 'system_info')
      .map((message) => JSON.parse(message.content))
      .find((payload) => payload.type === 'invocation_created');
    assert.deepEqual(created.effectiveStrategy.execution, {
      status: 'unavailable',
      missingCapabilities: ['authoritative_usage'],
    });
    const transition = messages
      .filter((message) => message.type === 'system_info')
      .map((message) => JSON.parse(message.content))
      .find((payload) => payload.type === 'session_policy_execution');
    assert.equal(transition.previousExecution.status, 'unavailable');
    assert.equal(transition.effectiveStrategy.execution.status, 'active');
    assert.deepEqual(sessionChainStore.get(prior.id).appliedPolicy.execution, {
      status: 'active',
      missingCapabilities: [],
    });
  });

  it('F325 records authoritative usage without an unresolved window authorizing handoff', async () => {
    const { SessionChainStore } = await import('../dist/domains/cats/services/stores/ports/SessionChainStore.js');
    const sessionChainStore = new SessionChainStore();
    const record = sessionChainStore.create({
      cliSessionId: 'cli-unresolved-window',
      threadId: 'thread-unresolved-window',
      catId: 'gemini',
      userId: 'user1',
    });
    const capacitySnapshot = makeUnresolvedCapacitySnapshot('gemini', 'agy_stream_json');
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      contextCapability: () => capacitySnapshot.capability,
      async *invoke() {
        yield {
          type: 'done',
          catId: 'gemini',
          timestamp: Date.now(),
          metadata: { usage: { lastTurnInputTokens: 66_525, inputTokens: 200_000, isCumulativeUsage: true } },
        };
      },
    };
    const messages = await collect(
      invokeSingleCat(
        {
          ...makeDeps(),
          sessionChainStore,
          sessionSealer: {
            async requestSeal() {
              assert.fail('unknown capacity cannot authorize a handoff');
            },
            async finalize() {},
          },
        },
        {
          catId: 'gemini',
          service,
          capacitySnapshot,
          prompt: 'test',
          userId: 'user1',
          threadId: 'thread-unresolved-window',
          isLastCat: true,
          rebuildPromptAfterSessionSeal: async () => 'rebuilt',
        },
      ),
    );
    const infos = messages
      .filter((message) => message.type === 'system_info')
      .map((message) => JSON.parse(message.content));
    const created = infos.find((payload) => payload.type === 'invocation_created');
    assert.ok(created.effectiveStrategy.execution.missingCapabilities.includes('authoritative_usage'));
    const persisted = sessionChainStore.get(record.id).appliedPolicy.execution;
    assert.equal(persisted.status, 'unavailable');
    assert.ok(
      !persisted.missingCapabilities.includes('authoritative_usage'),
      'current per-turn usage must be recorded even without capacity',
    );
    assert.ok(persisted.missingCapabilities.includes('effective_input_ceiling'));
    assert.ok(persisted.missingCapabilities.includes('carrier_binding'));
    const transition = infos.find((payload) => payload.type === 'session_policy_execution');
    assert.deepEqual(transition.effectiveStrategy.execution, persisted);
    assert.equal(
      infos.some((payload) => payload.type === 'context_health'),
      false,
    );
    assert.equal(sessionChainStore.get(record.id).capacityPin, undefined);
  });

  for (const [matchingModel, effectiveModel, verifiedInit] of [
    [true, 'gemini-4-carbon-high', false],
    [false, 'gemini-4-carbon-high', false],
    [true, 'gemini-4-carbon-low', true],
    [false, 'gemini-4-carbon-low', true],
    [true, 'gemini-4-carbon-low', false],
  ])
    it(`F325 observed checkpoint capacity reaches the actual handoff consumer (matching=${matchingModel}, model=${effectiveModel}, init=${verifiedInit})`, async () => {
      const { SessionChainStore } = await import('../dist/domains/cats/services/stores/ports/SessionChainStore.js');
      const store = new SessionChainStore();
      const threadId = `thread-observed-checkpoint-${matchingModel}-${effectiveModel}-${verifiedInit}`;
      const record = store.create({
        cliSessionId: 'cli-observed-checkpoint',
        threadId,
        catId: 'gemini',
        userId: 'user1',
      });
      const capability = {
        provider: 'google',
        carrier: 'agy_stream_json',
        reportsRuntimeWindow: false,
        authoritativeUsage: true,
        usageTelemetry: 'available',
        nativeWindowControl: false,
        nativeCompressionControl: true,
        observesCompression: true,
        reason: 'verified native fixture',
      };
      let seals = 0;
      const service = {
        l0CompilerFn: dummyL0CompilerFn,
        contextCapability: () => capability,
        async *invoke(_prompt, options) {
          if (effectiveModel.endsWith('-low')) assert.equal(options.reasoningEffortOverride, 'low');
          if (verifiedInit)
            yield {
              type: 'session_init',
              catId: 'gemini',
              sessionId: 'cli-observed-checkpoint',
              timestamp: Date.now(),
              nativeSessionBinding: {
                v: 1,
                carrier: 'agy_stream_json',
                cliSessionId: 'cli-observed-checkpoint',
                model: effectiveModel,
                agentName: 'cat-cafe-gemini',
                permissionMode: 'always-proceed',
                workspaceRoot: process.cwd(),
                profileHome: '/tmp/f325-capacity-profile',
                l0Hash: 'fixture',
              },
            };
          yield {
            type: 'done',
            catId: 'gemini',
            timestamp: Date.now(),
            metadata: {
              provider: 'google',
              model: effectiveModel,
              usage: { lastTurnInputTokens: 480000, inputTokens: 480000 },
              contextWindowObservation: {
                provider: 'google',
                carrier: 'agy_stream_json',
                model: matchingModel ? effectiveModel : 'another-model',
                cliVersion: '1.5.9',
                scopeId: 'a'.repeat(64),
                windowTokens: 511499,
                observedAt: Date.now(),
                evidenceRef: 'agy_native_checkpoint:fixture:1',
              },
            },
          };
        },
      };
      const messages = await collect(
        invokeSingleCat(
          {
            ...makeDeps(),
            sessionChainStore: store,
            ...(effectiveModel.endsWith('-low')
              ? {
                  threadStore: { get: () => null, getMemberEffort: () => 'low' },
                }
              : {}),
            sessionSealer: {
              async requestSeal() {
                seals++;
                return { status: 'sealing' };
              },
              async finalize() {},
            },
          },
          {
            catId: 'gemini',
            service,
            capacitySnapshot: {
              ...makeUnresolvedCapacitySnapshot('gemini'),
              capability,
              model: 'gemini-4-carbon-high',
              memberWindowTokens: null,
              nativeWindowTokens: null,
            },
            prompt: 'test',
            userId: 'user1',
            threadId,
            isLastCat: true,
            rebuildPromptAfterSessionSeal: async () => 'rebuilt',
          },
        ),
      );
      assert.equal(
        messages.some((message) => message.type === 'error'),
        false,
        JSON.stringify(messages.filter((message) => message.type === 'error')),
      );
      const persisted = store.get(record.id);
      const active = matchingModel && (effectiveModel === 'gemini-4-carbon-high' || verifiedInit);
      assert.equal(persisted.appliedPolicy.execution.status, active ? 'active' : 'unavailable');
      assert.equal(seals, active ? 1 : 0, 'only current verified model evidence can authorize automatic handoff');
      if (active) {
        assert.equal(persisted.capacityPin.source, 'observed');
        assert.equal(persisted.capacityPin.windowTokens, 511499);
        assert.equal(persisted.contextHealth.usedTokens, 480000);
      } else assert.equal(persisted.capacityPin, undefined);
    });

  it('F211 A2: repeated Antigravity cascade updates runtime metadata without creating a new SessionRecord', async () => {
    const { SessionChainStore } = await import('../dist/domains/cats/services/stores/ports/SessionChainStore.js');
    const { RuntimeSessionStore } = await import(
      '../dist/domains/cats/services/runtime-session/RuntimeSessionStore.js'
    );
    const sessionChainStore = new SessionChainStore();
    const runtimeSessionStore = new RuntimeSessionStore();

    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke() {
        yield {
          type: 'session_init',
          catId: 'antig-opus',
          sessionId: 'cascade-repeat',
          sessionLifecycle: {
            runtime: 'antigravity-desktop',
            runtimeSessionId: 'cascade-repeat',
          },
          metadata: { provider: 'antigravity', model: 'claude-opus-4-6', modelVerified: true },
          timestamp: Date.now(),
        };
        yield { type: 'done', catId: 'antig-opus', timestamp: Date.now() };
      },
    };

    const deps = { ...makeDeps(), sessionChainStore, runtimeSessionStore };
    const params = {
      catId: 'antig-opus',
      service,
      prompt: 'test',
      userId: 'user1',
      threadId: 'thread-f211-repeat',
      isLastCat: true,
    };

    await collect(invokeSingleCat(deps, params));
    const firstActive = sessionChainStore.getActive('antig-opus', 'thread-f211-repeat');
    const firstRuntime = runtimeSessionStore.getByRuntimeSession('antigravity-desktop', 'cascade-repeat');
    assert.ok(firstActive);
    assert.ok(firstRuntime);
    assert.equal(firstRuntime.sessionId, firstActive.id, 'runtime metadata must point at internal SessionRecord id');
    await new Promise((resolve) => setTimeout(resolve, 2));

    await collect(invokeSingleCat(deps, params));
    const chain = sessionChainStore.getChain('antig-opus', 'thread-f211-repeat');
    const secondActive = sessionChainStore.getActive('antig-opus', 'thread-f211-repeat');
    const secondRuntime = runtimeSessionStore.getByRuntimeSession('antigravity-desktop', 'cascade-repeat');

    assert.equal(chain.length, 1, 'same Antigravity cascade must not create a second SessionRecord');
    assert.equal(secondActive.id, firstActive.id);
    assert.equal(secondRuntime.sessionId, firstActive.id);
    assert.ok(
      secondRuntime.lifecycle.lastObservedAt > firstRuntime.lifecycle.lastObservedAt,
      'runtime metadata lastObservedAt must refresh on repeated session_init',
    );
  });

  it('F211 A2: Antigravity rotation seals old SessionRecord with lifecycle sealReason', async () => {
    const { SessionChainStore } = await import('../dist/domains/cats/services/stores/ports/SessionChainStore.js');
    const { RuntimeSessionStore } = await import(
      '../dist/domains/cats/services/runtime-session/RuntimeSessionStore.js'
    );
    const sessionChainStore = new SessionChainStore();
    const runtimeSessionStore = new RuntimeSessionStore();
    sessionChainStore.create({
      cliSessionId: 'cascade-old',
      threadId: 'thread-f211-rotate',
      catId: 'antig-opus',
      userId: 'user1',
    });
    const sealCalls = [];
    const sessionSealer = {
      requestSeal: async (args) => {
        sealCalls.push(args);
        return { accepted: true, status: 'sealing' };
      },
      finalize: async () => {},
      reconcileStuck: async () => 0,
      reconcileAllStuck: async () => 0,
    };
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke() {
        yield {
          type: 'session_init',
          catId: 'antig-opus',
          sessionId: 'cascade-new',
          sessionLifecycle: {
            runtime: 'antigravity-desktop',
            runtimeSessionId: 'cascade-new',
            previousRuntimeSessionId: 'cascade-old',
            sealReason: 'model_capacity',
            drainResult: 'complete',
          },
          metadata: { provider: 'antigravity', model: 'claude-opus-4-6' },
          timestamp: Date.now(),
        };
        yield { type: 'done', catId: 'antig-opus', timestamp: Date.now() };
      },
    };

    await collect(
      invokeSingleCat(
        { ...makeDeps(), sessionChainStore, sessionSealer, runtimeSessionStore },
        {
          catId: 'antig-opus',
          service,
          prompt: 'test',
          userId: 'user1',
          threadId: 'thread-f211-rotate',
          isLastCat: true,
        },
      ),
    );

    assert.equal(sealCalls.length, 1);
    assert.equal(sealCalls[0].reason, 'model_capacity');
    const active = sessionChainStore.getActive('antig-opus', 'thread-f211-rotate');
    const runtime = runtimeSessionStore.getByRuntimeSession('antigravity-desktop', 'cascade-new');
    assert.equal(runtime.sessionId, active.id);
    assert.equal(runtime.lifecycle.unexpectedRuntimeSessionSwitch, undefined);
  });

  it('F201: marks zero-message automatic retry attempts as runtime retry fragments', async () => {
    const { SessionChainStore } = await import('../dist/domains/cats/services/stores/ports/SessionChainStore.js');
    const { RuntimeSessionStore } = await import(
      '../dist/domains/cats/services/runtime-session/RuntimeSessionStore.js'
    );
    const sessionChainStore = new SessionChainStore();
    const runtimeSessionStore = new RuntimeSessionStore();
    const oldRecord = sessionChainStore.create({
      cliSessionId: 'cascade-fragment-old',
      threadId: 'thread-f201-retry-fragment',
      catId: 'antig-opus',
      userId: 'user1',
    });
    runtimeSessionStore.upsert({
      sessionId: oldRecord.id,
      runtime: 'antigravity-desktop',
      runtimeSessionId: 'cascade-fragment-old',
      threadId: 'thread-f201-retry-fragment',
      catId: 'antig-opus',
      userId: 'user1',
      surface: 'cat-cafe-dispatch',
      identityHistory: [{ catId: 'antig-opus', model: 'claude-opus-4-6', from: 1000, source: 'session_init' }],
      lifecycle: { state: 'active', startedAt: 1000, lastObservedAt: 1000 },
    });
    const sessionSealer = {
      requestSeal: async () => ({ accepted: true, status: 'sealing' }),
      finalize: async () => {},
      reconcileStuck: async () => 0,
      reconcileAllStuck: async () => 0,
    };
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke() {
        yield {
          type: 'session_init',
          catId: 'antig-opus',
          sessionId: 'cascade-fragment-next',
          sessionLifecycle: {
            runtime: 'antigravity-desktop',
            runtimeSessionId: 'cascade-fragment-next',
            previousRuntimeSessionId: 'cascade-fragment-old',
            sealReason: 'tool_conflict',
            drainResult: 'complete',
          },
          metadata: { provider: 'antigravity', model: 'claude-opus-4-6' },
          timestamp: Date.now(),
        };
        yield { type: 'done', catId: 'antig-opus', timestamp: Date.now() };
      },
    };

    await collect(
      invokeSingleCat(
        { ...makeDeps(), sessionChainStore, sessionSealer, runtimeSessionStore },
        {
          catId: 'antig-opus',
          service,
          prompt: 'test',
          userId: 'user1',
          threadId: 'thread-f201-retry-fragment',
          isLastCat: true,
        },
      ),
    );

    const oldRuntime = runtimeSessionStore.getByRuntimeSession('antigravity-desktop', 'cascade-fragment-old');
    const nextRuntime = runtimeSessionStore.getByRuntimeSession('antigravity-desktop', 'cascade-fragment-next');

    assert.equal(oldRuntime.lifecycle.state, 'sealed');
    assert.deepEqual(oldRuntime.lifecycle.retryFragment, {
      kind: 'retry',
      retryReason: 'tool_conflict',
      nextRuntimeSessionId: 'cascade-fragment-next',
      detectedAt: oldRuntime.lifecycle.lastObservedAt,
    });
    assert.equal(nextRuntime.lifecycle.retryFragment, undefined, 'the successful fresh cascade is not the fragment');
  });

  it('F201: does not mark retry attempts that already emitted partial output', async () => {
    const { SessionChainStore } = await import('../dist/domains/cats/services/stores/ports/SessionChainStore.js');
    const { RuntimeSessionStore } = await import(
      '../dist/domains/cats/services/runtime-session/RuntimeSessionStore.js'
    );
    const sessionChainStore = new SessionChainStore();
    const runtimeSessionStore = new RuntimeSessionStore();
    const oldRecord = sessionChainStore.create({
      cliSessionId: 'cascade-partial-output-old',
      threadId: 'thread-f201-partial-output-retry',
      catId: 'antig-opus',
      userId: 'user1',
    });
    runtimeSessionStore.upsert({
      sessionId: oldRecord.id,
      runtime: 'antigravity-desktop',
      runtimeSessionId: 'cascade-partial-output-old',
      threadId: 'thread-f201-partial-output-retry',
      catId: 'antig-opus',
      userId: 'user1',
      surface: 'cat-cafe-dispatch',
      identityHistory: [{ catId: 'antig-opus', model: 'claude-opus-4-6', from: 1000, source: 'session_init' }],
      lifecycle: { state: 'active', startedAt: 1000, lastObservedAt: 1000 },
    });
    const sessionSealer = {
      requestSeal: async () => ({ accepted: true, status: 'sealing' }),
      finalize: async () => {},
      reconcileStuck: async () => 0,
      reconcileAllStuck: async () => 0,
    };
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke() {
        yield {
          type: 'text',
          catId: 'antig-opus',
          content: 'partial answer that reached the user',
          timestamp: Date.now(),
        };
        yield {
          type: 'session_init',
          catId: 'antig-opus',
          sessionId: 'cascade-partial-output-next',
          sessionLifecycle: {
            runtime: 'antigravity-desktop',
            runtimeSessionId: 'cascade-partial-output-next',
            previousRuntimeSessionId: 'cascade-partial-output-old',
            sealReason: 'tool_conflict',
            drainResult: 'complete',
          },
          metadata: { provider: 'antigravity', model: 'claude-opus-4-6' },
          timestamp: Date.now(),
        };
        yield { type: 'done', catId: 'antig-opus', timestamp: Date.now() };
      },
    };

    const messages = await collect(
      invokeSingleCat(
        { ...makeDeps(), sessionChainStore, sessionSealer, runtimeSessionStore },
        {
          catId: 'antig-opus',
          service,
          prompt: 'test',
          userId: 'user1',
          threadId: 'thread-f201-partial-output-retry',
          isLastCat: true,
        },
      ),
    );

    const oldRuntime = runtimeSessionStore.getByRuntimeSession('antigravity-desktop', 'cascade-partial-output-old');
    const oldRecordAfter = sessionChainStore.get(oldRecord.id);

    assert.equal(
      messages.some((msg) => msg.type === 'text' && msg.content.includes('partial answer')),
      true,
    );
    assert.equal(oldRecordAfter.messageCount, 1);
    assert.equal(oldRuntime.lifecycle.state, 'sealed');
    assert.equal(oldRuntime.lifecycle.retryFragment, undefined);
  });

  it('F201: marks already-sealed automatic retry attempts as runtime retry fragments', async () => {
    const { SessionChainStore } = await import('../dist/domains/cats/services/stores/ports/SessionChainStore.js');
    const { RuntimeSessionStore } = await import(
      '../dist/domains/cats/services/runtime-session/RuntimeSessionStore.js'
    );
    const sessionChainStore = new SessionChainStore();
    const runtimeSessionStore = new RuntimeSessionStore();
    const oldRecord = sessionChainStore.create({
      cliSessionId: 'cascade-fragment-old-sealed',
      threadId: 'thread-f201-sealed-retry-fragment',
      catId: 'antig-opus',
      userId: 'user1',
    });
    sessionChainStore.update(oldRecord.id, {
      status: 'sealed',
      sealedAt: 1000,
      sealReason: 'tool_conflict',
    });
    runtimeSessionStore.upsert({
      sessionId: oldRecord.id,
      runtime: 'antigravity-desktop',
      runtimeSessionId: 'cascade-fragment-old-sealed',
      threadId: 'thread-f201-sealed-retry-fragment',
      catId: 'antig-opus',
      userId: 'user1',
      surface: 'cat-cafe-dispatch',
      identityHistory: [{ catId: 'antig-opus', model: 'claude-opus-4-6', from: 1000, source: 'session_init' }],
      lifecycle: { state: 'sealed', startedAt: 1000, lastObservedAt: 1000, sealReason: 'tool_conflict' },
    });
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke() {
        yield {
          type: 'session_init',
          catId: 'antig-opus',
          sessionId: 'cascade-fragment-next-sealed',
          sessionLifecycle: {
            runtime: 'antigravity-desktop',
            runtimeSessionId: 'cascade-fragment-next-sealed',
            previousRuntimeSessionId: 'cascade-fragment-old-sealed',
            sealReason: 'tool_conflict',
            drainResult: 'complete',
          },
          metadata: { provider: 'antigravity', model: 'claude-opus-4-6' },
          timestamp: Date.now(),
        };
        yield { type: 'done', catId: 'antig-opus', timestamp: Date.now() };
      },
    };

    await collect(
      invokeSingleCat(
        { ...makeDeps(), sessionChainStore, runtimeSessionStore },
        {
          catId: 'antig-opus',
          service,
          prompt: 'test',
          userId: 'user1',
          threadId: 'thread-f201-sealed-retry-fragment',
          isLastCat: true,
        },
      ),
    );

    const oldRuntime = runtimeSessionStore.getByRuntimeSession('antigravity-desktop', 'cascade-fragment-old-sealed');
    const nextRuntime = runtimeSessionStore.getByRuntimeSession('antigravity-desktop', 'cascade-fragment-next-sealed');

    assert.equal(oldRuntime.lifecycle.state, 'sealed');
    assert.deepEqual(oldRuntime.lifecycle.retryFragment, {
      kind: 'retry',
      retryReason: 'tool_conflict',
      nextRuntimeSessionId: 'cascade-fragment-next-sealed',
      detectedAt: oldRuntime.lifecycle.lastObservedAt,
    });
    assert.equal(nextRuntime.lifecycle.retryFragment, undefined, 'the successful fresh cascade is not the fragment');
  });

  it('F201: does not mark a mismatched declared previous runtime as a retry fragment', async () => {
    const { SessionChainStore } = await import('../dist/domains/cats/services/stores/ports/SessionChainStore.js');
    const { RuntimeSessionStore } = await import(
      '../dist/domains/cats/services/runtime-session/RuntimeSessionStore.js'
    );
    const sessionChainStore = new SessionChainStore();
    const runtimeSessionStore = new RuntimeSessionStore();
    const declaredPreviousRecord = sessionChainStore.create({
      cliSessionId: 'cascade-declared-previous',
      threadId: 'thread-f201-mismatched-previous',
      catId: 'antig-opus',
      userId: 'user1',
    });
    sessionChainStore.update(declaredPreviousRecord.id, {
      status: 'sealed',
      sealedAt: 1000,
      sealReason: 'tool_conflict',
    });
    const activeRecord = sessionChainStore.create({
      cliSessionId: 'cascade-actual-active',
      threadId: 'thread-f201-mismatched-previous',
      catId: 'antig-opus',
      userId: 'user1',
    });
    runtimeSessionStore.upsert({
      sessionId: declaredPreviousRecord.id,
      runtime: 'antigravity-desktop',
      runtimeSessionId: 'cascade-declared-previous',
      threadId: 'thread-f201-mismatched-previous',
      catId: 'antig-opus',
      userId: 'user1',
      surface: 'cat-cafe-dispatch',
      identityHistory: [{ catId: 'antig-opus', model: 'claude-opus-4-6', from: 900, source: 'session_init' }],
      lifecycle: { state: 'sealed', startedAt: 900, lastObservedAt: 1000, sealReason: 'tool_conflict' },
    });
    runtimeSessionStore.upsert({
      sessionId: activeRecord.id,
      runtime: 'antigravity-desktop',
      runtimeSessionId: 'cascade-actual-active',
      threadId: 'thread-f201-mismatched-previous',
      catId: 'antig-opus',
      userId: 'user1',
      surface: 'cat-cafe-dispatch',
      identityHistory: [{ catId: 'antig-opus', model: 'claude-opus-4-6', from: 1000, source: 'session_init' }],
      lifecycle: { state: 'active', startedAt: 1000, lastObservedAt: 1000 },
    });
    const sessionSealer = {
      requestSeal: async () => ({ accepted: true, status: 'sealing' }),
      finalize: async () => {},
      reconcileStuck: async () => 0,
      reconcileAllStuck: async () => 0,
    };
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke() {
        yield {
          type: 'session_init',
          catId: 'antig-opus',
          sessionId: 'cascade-new-mismatched',
          sessionLifecycle: {
            runtime: 'antigravity-desktop',
            runtimeSessionId: 'cascade-new-mismatched',
            previousRuntimeSessionId: 'cascade-declared-previous',
            sealReason: 'tool_conflict',
            drainResult: 'complete',
          },
          metadata: { provider: 'antigravity', model: 'claude-opus-4-6' },
          timestamp: Date.now(),
        };
        yield { type: 'done', catId: 'antig-opus', timestamp: Date.now() };
      },
    };

    await collect(
      invokeSingleCat(
        { ...makeDeps(), sessionChainStore, sessionSealer, runtimeSessionStore },
        {
          catId: 'antig-opus',
          service,
          prompt: 'test',
          userId: 'user1',
          threadId: 'thread-f201-mismatched-previous',
          isLastCat: true,
        },
      ),
    );

    const declaredRuntime = runtimeSessionStore.getByRuntimeSession('antigravity-desktop', 'cascade-declared-previous');
    const actualRuntime = runtimeSessionStore.getByRuntimeSession('antigravity-desktop', 'cascade-actual-active');
    assert.equal(declaredRuntime.lifecycle.retryFragment, undefined);
    assert.equal(actualRuntime.lifecycle.sealReason, 'unexpected_runtime_session_switch');
  });

  it('F211 D: Antigravity switch without previous runtime id is diagnosed as unexpected', async () => {
    const { SessionChainStore } = await import('../dist/domains/cats/services/stores/ports/SessionChainStore.js');
    const { RuntimeSessionStore } = await import(
      '../dist/domains/cats/services/runtime-session/RuntimeSessionStore.js'
    );
    const sessionChainStore = new SessionChainStore();
    const runtimeSessionStore = new RuntimeSessionStore();
    const oldRecord = sessionChainStore.create({
      cliSessionId: 'cascade-old-unexpected',
      threadId: 'thread-f211-unexpected-switch',
      catId: 'antig-opus',
      userId: 'user1',
    });
    runtimeSessionStore.upsert({
      sessionId: oldRecord.id,
      runtime: 'antigravity-desktop',
      runtimeSessionId: 'cascade-old-unexpected',
      threadId: 'thread-f211-unexpected-switch',
      catId: 'antig-opus',
      userId: 'user1',
      surface: 'cat-cafe-dispatch',
      identityHistory: [{ catId: 'antig-opus', model: 'claude-opus-4-6', from: 1000, source: 'session_init' }],
      lifecycle: { state: 'active', startedAt: 1000, lastObservedAt: 1000 },
    });
    const sealCalls = [];
    const sessionSealer = {
      requestSeal: async (args) => {
        sealCalls.push(args);
        return { accepted: true, status: 'sealing' };
      },
      finalize: async () => {},
      reconcileStuck: async () => 0,
      reconcileAllStuck: async () => 0,
    };
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke() {
        yield {
          type: 'session_init',
          catId: 'antig-opus',
          sessionId: 'cascade-new-unexpected',
          sessionLifecycle: {
            runtime: 'antigravity-desktop',
            runtimeSessionId: 'cascade-new-unexpected',
          },
          metadata: { provider: 'antigravity', model: 'claude-opus-4-6' },
          timestamp: Date.now(),
        };
        yield { type: 'done', catId: 'antig-opus', timestamp: Date.now() };
      },
    };

    await collect(
      invokeSingleCat(
        { ...makeDeps(), sessionChainStore, sessionSealer, runtimeSessionStore },
        {
          catId: 'antig-opus',
          service,
          prompt: 'test',
          userId: 'user1',
          threadId: 'thread-f211-unexpected-switch',
          isLastCat: true,
        },
      ),
    );

    assert.equal(sealCalls.length, 1);
    assert.equal(sealCalls[0].reason, 'unexpected_runtime_session_switch');
    const oldRuntime = runtimeSessionStore.getByRuntimeSession('antigravity-desktop', 'cascade-old-unexpected');
    const active = sessionChainStore.getActive('antig-opus', 'thread-f211-unexpected-switch');
    const currentRuntime = runtimeSessionStore.getByRuntimeSession('antigravity-desktop', 'cascade-new-unexpected');
    assert.equal(oldRuntime.lifecycle.state, 'sealed');
    assert.equal(oldRuntime.lifecycle.sealReason, 'unexpected_runtime_session_switch');
    assert.equal(currentRuntime.sessionId, active.id);
    assert.deepEqual(currentRuntime.lifecycle.unexpectedRuntimeSessionSwitch, {
      detectedAt: currentRuntime.lifecycle.lastObservedAt,
      previousSessionId: oldRecord.id,
      previousRuntimeSessionId: 'cascade-old-unexpected',
      currentRuntimeSessionId: 'cascade-new-unexpected',
      reason: 'missing_previous_runtime_session_id',
    });
  });

  it('F211 A2: degraded Antigravity rotation leaves old runtime metadata seal-pending for reaper', async () => {
    const { SessionChainStore } = await import('../dist/domains/cats/services/stores/ports/SessionChainStore.js');
    const { RuntimeSessionStore } = await import(
      '../dist/domains/cats/services/runtime-session/RuntimeSessionStore.js'
    );
    const sessionChainStore = new SessionChainStore();
    const runtimeSessionStore = new RuntimeSessionStore();
    const oldRecord = sessionChainStore.create({
      cliSessionId: 'cascade-old-pending',
      threadId: 'thread-f211-pending-rotate',
      catId: 'antig-opus',
      userId: 'user1',
    });
    runtimeSessionStore.upsert({
      sessionId: oldRecord.id,
      runtime: 'antigravity-desktop',
      runtimeSessionId: 'cascade-old-pending',
      threadId: 'thread-f211-pending-rotate',
      catId: 'antig-opus',
      userId: 'user1',
      surface: 'cat-cafe-dispatch',
      identityHistory: [{ catId: 'antig-opus', model: 'claude-opus-4-6', from: 1000, source: 'session_init' }],
      lifecycle: { state: 'active', startedAt: 1000, lastObservedAt: 1000 },
    });
    const sessionSealer = {
      requestSeal: async () => ({ accepted: true, status: 'sealing' }),
      finalize: async () => {},
      reconcileStuck: async () => 0,
      reconcileAllStuck: async () => 0,
    };
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke() {
        yield {
          type: 'session_init',
          catId: 'antig-opus',
          sessionId: 'cascade-new-pending',
          sessionLifecycle: {
            runtime: 'antigravity-desktop',
            runtimeSessionId: 'cascade-new-pending',
            previousRuntimeSessionId: 'cascade-old-pending',
            sealReason: 'stream_error',
            drainResult: 'best_effort_quiet_window',
            degraded: true,
            degradedReason: 'trajectory did not satisfy quiet window',
          },
          metadata: { provider: 'antigravity', model: 'claude-opus-4-6' },
          timestamp: Date.now(),
        };
        yield { type: 'done', catId: 'antig-opus', timestamp: Date.now() };
      },
    };

    await collect(
      invokeSingleCat(
        { ...makeDeps(), sessionChainStore, sessionSealer, runtimeSessionStore },
        {
          catId: 'antig-opus',
          service,
          prompt: 'test',
          userId: 'user1',
          threadId: 'thread-f211-pending-rotate',
          isLastCat: true,
        },
      ),
    );

    const oldRuntime = runtimeSessionStore.getByRuntimeSession('antigravity-desktop', 'cascade-old-pending');
    assert.equal(oldRuntime.lifecycle.state, 'runtime_seal_pending');
    assert.equal(oldRuntime.lifecycle.sealReason, 'stream_error');
    assert.equal(oldRuntime.lifecycle.drainResult, 'best_effort_quiet_window');
    assert.equal(oldRuntime.lifecycle.retryCount, 0);
    assert.match(oldRuntime.lifecycle.lastFailureReason, /quiet window/i);
  });

  it('F211 A2: unresolved runtime active binding is marked runtime_conflict_pending', async () => {
    const { SessionChainStore } = await import('../dist/domains/cats/services/stores/ports/SessionChainStore.js');
    const { RuntimeSessionStore } = await import(
      '../dist/domains/cats/services/runtime-session/RuntimeSessionStore.js'
    );
    const sessionChainStore = new SessionChainStore();
    const runtimeSessionStore = new RuntimeSessionStore();
    runtimeSessionStore.upsert({
      sessionId: 'missing-session-record',
      runtime: 'antigravity-desktop',
      runtimeSessionId: 'cascade-stale',
      threadId: 'thread-f211-conflict',
      catId: 'antig-opus',
      surface: 'cat-cafe-dispatch',
      identityHistory: [{ catId: 'antig-opus', model: 'claude-opus-4-6', from: 1000, source: 'session_init' }],
      lifecycle: { state: 'active', startedAt: 1000, lastObservedAt: 1000 },
    });
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke() {
        yield {
          type: 'session_init',
          catId: 'antig-opus',
          sessionId: 'cascade-current',
          sessionLifecycle: {
            runtime: 'antigravity-desktop',
            runtimeSessionId: 'cascade-current',
          },
          metadata: { provider: 'antigravity', model: 'claude-opus-4-6' },
          timestamp: Date.now(),
        };
        yield { type: 'done', catId: 'antig-opus', timestamp: Date.now() };
      },
    };

    await collect(
      invokeSingleCat(
        { ...makeDeps(), sessionChainStore, runtimeSessionStore },
        {
          catId: 'antig-opus',
          service,
          prompt: 'test',
          userId: 'user1',
          threadId: 'thread-f211-conflict',
          isLastCat: true,
        },
      ),
    );

    const staleRuntime = runtimeSessionStore.getBySessionId('missing-session-record');
    const active = sessionChainStore.getActive('antig-opus', 'thread-f211-conflict');
    const currentRuntime = runtimeSessionStore.getByRuntimeSession('antigravity-desktop', 'cascade-current');
    assert.equal(staleRuntime.lifecycle.state, 'runtime_conflict_pending');
    assert.match(staleRuntime.lifecycle.lastFailureReason, /missing SessionRecord/i);
    assert.equal(currentRuntime.sessionId, active.id);
  });

  it('F211 A2: does not bind new Antigravity runtime metadata when replacement failed', async () => {
    const { SessionChainStore } = await import('../dist/domains/cats/services/stores/ports/SessionChainStore.js');
    const { RuntimeSessionStore } = await import(
      '../dist/domains/cats/services/runtime-session/RuntimeSessionStore.js'
    );
    const sessionChainStore = new SessionChainStore();
    const runtimeSessionStore = new RuntimeSessionStore();
    const oldRecord = sessionChainStore.create({
      cliSessionId: 'cascade-old-rejected',
      threadId: 'thread-f211-rejected-rotate',
      catId: 'antig-opus',
      userId: 'user1',
    });
    runtimeSessionStore.upsert({
      sessionId: oldRecord.id,
      runtime: 'antigravity-desktop',
      runtimeSessionId: 'cascade-old-rejected',
      threadId: 'thread-f211-rejected-rotate',
      catId: 'antig-opus',
      userId: 'user1',
      surface: 'cat-cafe-dispatch',
      identityHistory: [{ catId: 'antig-opus', model: 'claude-opus-4-6', from: 1000, source: 'session_init' }],
      lifecycle: { state: 'active', startedAt: 1000, lastObservedAt: 1000 },
    });
    const sessionSealer = {
      requestSeal: async () => ({ accepted: false, status: 'active' }),
      finalize: async () => {
        throw new Error('finalize must not run when requestSeal is not accepted');
      },
      reconcileStuck: async () => 0,
      reconcileAllStuck: async () => 0,
    };
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke() {
        yield {
          type: 'session_init',
          catId: 'antig-opus',
          sessionId: 'cascade-new-rejected',
          sessionLifecycle: {
            runtime: 'antigravity-desktop',
            runtimeSessionId: 'cascade-new-rejected',
            previousRuntimeSessionId: 'cascade-old-rejected',
            sealReason: 'cli_session_replaced',
            drainResult: 'complete',
          },
          metadata: { provider: 'antigravity', model: 'claude-opus-4-6' },
          timestamp: Date.now(),
        };
        yield { type: 'done', catId: 'antig-opus', timestamp: Date.now() };
      },
    };

    await collect(
      invokeSingleCat(
        { ...makeDeps(), sessionChainStore, sessionSealer, runtimeSessionStore },
        {
          catId: 'antig-opus',
          service,
          prompt: 'test',
          userId: 'user1',
          threadId: 'thread-f211-rejected-rotate',
          isLastCat: true,
        },
      ),
    );

    const chain = sessionChainStore.getChain('antig-opus', 'thread-f211-rejected-rotate');
    const active = sessionChainStore.getActive('antig-opus', 'thread-f211-rejected-rotate');
    const oldRuntime = runtimeSessionStore.getByRuntimeSession('antigravity-desktop', 'cascade-old-rejected');
    const rejectedRuntime = runtimeSessionStore.getByRuntimeSession('antigravity-desktop', 'cascade-new-rejected');

    assert.equal(chain.length, 1, 'failed replacement must not create a new SessionRecord');
    assert.equal(active.id, oldRecord.id);
    assert.ok(oldRuntime, 'old runtime binding must stay intact');
    assert.equal(oldRuntime.sessionId, oldRecord.id);
    assert.equal(oldRuntime.lifecycle.state, 'active');
    assert.equal(rejectedRuntime, null, 'new runtime must not be bound to stale active SessionRecord');
  });

  it('stores route-state continuity capsule on SessionRecord during session_init', async () => {
    const { SessionChainStore } = await import('../dist/domains/cats/services/stores/ports/SessionChainStore.js');
    const { buildCapsuleFromRouteState } = await import(
      '../dist/domains/cats/services/agents/invocation/CollaborationContinuityCapsule.js'
    );
    const sessionChainStore = new SessionChainStore();
    const continuityCapsule = buildCapsuleFromRouteState({
      threadId: 'thread-f24-continuity',
      catId: 'opus',
      mode: 'serial',
      chainIndex: 1,
      chainTotal: 2,
      directMessageFrom: 'codex',
      a2aTriggerMessageId: 'msg-current',
      a2aEnabled: true,
      a2aDepth: 1,
      maxA2ADepth: 15,
    });

    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke() {
        yield { type: 'session_init', catId: 'opus', sessionId: 'cli-continuity', timestamp: Date.now() };
        yield { type: 'done', catId: 'opus', timestamp: Date.now() };
      },
    };

    const deps = { ...makeDeps(), sessionChainStore };
    await collect(
      invokeSingleCat(deps, {
        catId: 'opus',
        service,
        prompt: 'test',
        userId: 'user1',
        threadId: 'thread-f24-continuity',
        isLastCat: true,
        continuityCapsule,
      }),
    );

    const active = sessionChainStore.getActive('opus', 'thread-f24-continuity');
    assert.ok(active, 'should have created an active SessionRecord');
    assert.deepEqual(active.continuityCapsule, continuityCapsule);
  });

  it('active_writer_reborn seals by replacement mechanism but emits runtime-replacement continuity provenance', async () => {
    const { SessionChainStore } = await import('../dist/domains/cats/services/stores/ports/SessionChainStore.js');
    const { buildCapsuleFromRouteState, formatContinuationPrompt } = await import(
      '../dist/domains/cats/services/agents/invocation/CollaborationContinuityCapsule.js'
    );
    const sessionChainStore = new SessionChainStore();
    const oldRecord = sessionChainStore.create({
      cliSessionId: 'native-old',
      threadId: 'thread-active-writer-recovery',
      catId: 'codex',
      userId: 'user1',
    });
    const sessionSealer = {
      requestSeal: async ({ sessionId, reason }) => {
        sessionChainStore.update(sessionId, { status: 'sealing', sealReason: reason, updatedAt: Date.now() });
        return { accepted: true, status: 'sealing', sessionId };
      },
      finalize: async ({ sessionId }) => {
        sessionChainStore.update(sessionId, { status: 'sealed', sealedAt: Date.now(), updatedAt: Date.now() });
      },
      reconcileStuck: async () => 0,
      reconcileAllStuck: async () => 0,
    };
    const replacement = {
      cause: 'active_writer_reborn',
      previousNativeThreadId: 'native-old',
      detectedAt: 1_786_630_000,
      attempt: 1,
      diagnostics: {
        observedAt: 1_786_630_000,
        classification: 'native_active_turn_without_local_lease',
        confidence: 'medium',
        localHostLease: { state: 'not_observed', source: 'carrier_affinity' },
        nativeThread: {
          readOutcome: 'succeeded',
          threadId: 'native-old',
          status: 'active',
          activeTurn: { turnId: 'turn-old', startedAt: 1_786_629_000 },
        },
        writerClientIdentity: 'unavailable',
      },
    };
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke() {
        yield {
          type: 'session_init',
          catId: 'codex',
          sessionId: 'native-fresh',
          sessionReplacement: replacement,
          timestamp: Date.now(),
        };
        yield { type: 'done', catId: 'codex', timestamp: Date.now() };
      },
    };
    const continuityCapsule = buildCapsuleFromRouteState({
      threadId: 'thread-active-writer-recovery',
      catId: 'codex',
      mode: 'independent',
      a2aEnabled: true,
    });

    const msgs = await collect(
      invokeSingleCat(
        { ...makeDeps(), sessionChainStore, sessionSealer },
        {
          catId: 'codex',
          service,
          prompt: 'continue',
          userId: 'user1',
          threadId: 'thread-active-writer-recovery',
          isLastCat: true,
          continuityCapsule,
        },
      ),
    );

    const chain = sessionChainStore.getChain('codex', 'thread-active-writer-recovery');
    const sealed = chain.find((record) => record.id === oldRecord.id);
    const active = chain.find((record) => record.status === 'active');
    assert.equal(sealed.sealReason, 'cli_session_replaced', 'seal reason remains the mechanism');
    assert.equal(sealed.continuityCapsule.continuationReason, 'runtime_replacement');
    assert.deepEqual(sealed.continuityCapsule.replacement, replacement);
    assert.equal(active.cliSessionId, 'native-fresh');

    const sealEvent = msgs.find((message) => {
      if (message.type !== 'system_info') return false;
      try {
        return JSON.parse(message.content).type === 'session_seal_requested';
      } catch {
        return false;
      }
    });
    assert.ok(sealEvent, 'runtime replacement must emit a continuation carrier');
    const payload = JSON.parse(sealEvent.content);
    assert.equal(payload.continuityCapsule.continuationReason, 'runtime_replacement');
    assert.deepEqual(payload.continuityCapsule.replacement, replacement);
    assert.equal(payload.continuityCapsule.seal.reason, 'cli_session_replaced');

    assert.equal(payload.continuityDiagnostics.boundary, 'runtime_replacement');
    assert.equal(payload.continuityDiagnostics.sealMechanism, 'cli_session_replaced');
    assert.deepEqual(payload.continuityDiagnostics.replacement, replacement);

    const prompt = formatContinuationPrompt(payload.continuityCapsule);
    assert.match(prompt, /automatic native runtime recovery/i);
    assert.doesNotMatch(prompt, /threshold|manual|handoff/i);
  });

  it('oversized native replacement blocks provider progress until old SessionRecord is sealed and successor is bound', async () => {
    const { SessionChainStore } = await import('../dist/domains/cats/services/stores/ports/SessionChainStore.js');
    const { buildCapsuleFromRouteState } = await import(
      '../dist/domains/cats/services/agents/invocation/CollaborationContinuityCapsule.js'
    );
    const sessionChainStore = new SessionChainStore();
    const oldRecord = sessionChainStore.create({
      cliSessionId: 'native-oversized',
      threadId: 'thread-oversized-rollover',
      catId: 'codex',
      userId: 'user1',
    });
    let providerAdvanced = false;
    let resolveFinalizeStarted;
    let resolveFinalize;
    const finalizeStarted = new Promise((resolve) => {
      resolveFinalizeStarted = resolve;
    });
    const finalizeGate = new Promise((resolve) => {
      resolveFinalize = resolve;
    });
    const sessionSealer = {
      requestSeal: async ({ sessionId, reason }) => {
        sessionChainStore.transitionToSealing(sessionId, reason);
        return { accepted: true, status: 'sealing', sessionId };
      },
      finalize: async ({ sessionId }) => {
        resolveFinalizeStarted();
        await finalizeGate;
        sessionChainStore.update(sessionId, { status: 'sealed', sealedAt: Date.now(), updatedAt: Date.now() });
        return { sealed: true, clean: true };
      },
      reconcileStuck: async () => 0,
      reconcileAllStuck: async () => 0,
    };
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke() {
        yield {
          type: 'session_init',
          catId: 'codex',
          sessionId: 'native-cold',
          sessionReplacement: {
            cause: 'native_resume_rejected',
            previousNativeThreadId: 'native-oversized',
            detectedAt: 1_787_642_000_000,
            rejection: 'max_payload_size_exceeded',
          },
          timestamp: Date.now(),
        };
        providerAdvanced = true;
        yield { type: 'done', catId: 'codex', timestamp: Date.now() };
      },
    };

    const collecting = collect(
      invokeSingleCat(
        { ...makeDeps(), sessionChainStore, sessionSealer },
        {
          catId: 'codex',
          service,
          prompt: 'continue',
          userId: 'user1',
          threadId: 'thread-oversized-rollover',
          isLastCat: true,
          continuityCapsule: buildCapsuleFromRouteState({
            threadId: 'thread-oversized-rollover',
            catId: 'codex',
            mode: 'independent',
            a2aEnabled: true,
          }),
        },
      ),
    );

    await finalizeStarted;
    await new Promise((resolve) => setImmediate(resolve));
    assert.equal(providerAdvanced, false, 'provider generator must remain paused before final seal commits');
    assert.equal(sessionChainStore.get(oldRecord.id).status, 'sealing');

    resolveFinalize();
    const msgs = await collecting;
    assert.equal(providerAdvanced, true);
    assert.equal(sessionChainStore.get(oldRecord.id).status, 'sealed');
    assert.equal(sessionChainStore.getActive('codex', 'thread-oversized-rollover').cliSessionId, 'native-cold');
    const lifecycle = msgs
      .filter((message) => message.type === 'system_info')
      .map((message) => JSON.parse(message.content))
      .filter((payload) => payload.type === 'session_rollover_lifecycle');
    assert.deepEqual(
      lifecycle.map(({ status, reason }) => ({ status, reason })),
      [
        { status: 'pending', reason: 'oversized_retire' },
        { status: 'succeeded', reason: 'oversized_retire' },
      ],
    );
  });

  it('oversized native replacement fails before provider progress when the old SessionRecord cannot finalize', async () => {
    const { SessionChainStore } = await import('../dist/domains/cats/services/stores/ports/SessionChainStore.js');
    const sessionChainStore = new SessionChainStore();
    const oldRecord = sessionChainStore.create({
      cliSessionId: 'native-oversized-fail',
      threadId: 'thread-oversized-rollover-fail',
      catId: 'codex',
      userId: 'user1',
    });
    let providerAdvanced = false;
    const sessionSealer = {
      requestSeal: async ({ sessionId, reason }) => {
        sessionChainStore.transitionToSealing(sessionId, reason);
        return { accepted: true, status: 'sealing', sessionId };
      },
      finalize: async () => ({ sealed: false, clean: false }),
      reconcileStuck: async () => 0,
      reconcileAllStuck: async () => 0,
    };
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke() {
        yield {
          type: 'session_init',
          catId: 'codex',
          sessionId: 'native-cold-never-bound',
          sessionReplacement: {
            cause: 'native_resume_rejected',
            previousNativeThreadId: 'native-oversized-fail',
            detectedAt: 1_787_642_000_001,
            rejection: 'max_payload_size_exceeded',
          },
          timestamp: Date.now(),
        };
        providerAdvanced = true;
        yield { type: 'done', catId: 'codex', timestamp: Date.now() };
      },
    };

    const msgs = await collect(
      invokeSingleCat(
        { ...makeDeps(), sessionChainStore, sessionSealer },
        {
          catId: 'codex',
          service,
          prompt: 'continue',
          userId: 'user1',
          threadId: 'thread-oversized-rollover-fail',
          isLastCat: true,
        },
      ),
    );

    assert.equal(providerAdvanced, false, 'failed finalize must close the provider iterator before its turn');
    assert.equal(sessionChainStore.get(oldRecord.id).status, 'sealing');
    assert.equal(sessionChainStore.getChain('codex', 'thread-oversized-rollover-fail').length, 1);
    const lifecycle = msgs
      .filter((message) => message.type === 'system_info')
      .map((message) => JSON.parse(message.content))
      .filter((payload) => payload.type === 'session_rollover_lifecycle');
    assert.equal(lifecycle.at(-1)?.status, 'failed');
    assert.equal(lifecycle.at(-1)?.failureStage, 'seal_finalize');
    assert.equal(
      msgs.some((message) => message.type === 'error'),
      true,
    );
  });

  it('oversized native replacement commits epoch+1 cold before the replacement prompt is built', async () => {
    const { SessionChainStore } = await import('../dist/domains/cats/services/stores/ports/SessionChainStore.js');
    const { buildCapsuleFromRouteState } = await import(
      '../dist/domains/cats/services/agents/invocation/CollaborationContinuityCapsule.js'
    );
    const sessionChainStore = new SessionChainStore();
    const oldRecord = sessionChainStore.create({
      cliSessionId: 'native-oversized-epoch',
      threadId: 'thread-oversized-epoch',
      catId: 'codex',
      userId: 'user1',
    });
    const contextEpochOwner = new ContextEpochOwner(new InMemoryContextEpochStore());
    const seeded = await contextEpochOwner.resolve({
      userId: 'user1',
      catId: 'codex',
      threadId: 'thread-oversized-epoch',
      disposition: {
        state: 'fresh',
        reason: 'no_prior_session',
        evidenceRef: 'seed:native-oversized-epoch',
        runtimeSessionId: 'native-oversized-epoch',
      },
    });
    await contextEpochOwner.confirmColdConsumed({
      userId: 'user1',
      catId: 'codex',
      threadId: 'thread-oversized-epoch',
      contextEpoch: seeded.contextEpoch,
    });
    const sessionSealer = {
      requestSeal: async ({ sessionId, reason }) => {
        sessionChainStore.transitionToSealing(sessionId, reason);
        return { accepted: true, status: 'sealing', sessionId };
      },
      finalize: async ({ sessionId }) => {
        sessionChainStore.update(sessionId, { status: 'sealed', sealedAt: Date.now(), updatedAt: Date.now() });
        return { sealed: true, clean: true };
      },
      reconcileStuck: async () => 0,
      reconcileAllStuck: async () => 0,
    };
    const decisions = [];
    const prompts = [];
    const exposed = [];
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      contextCapability: () => ({
        provider: 'openai',
        carrier: 'app_server',
        reportsRuntimeWindow: false,
        authoritativeUsage: false,
        usageTelemetry: 'unavailable',
        nativeWindowControl: false,
        nativeCompressionControl: false,
        observesCompression: true,
        reason: 'test',
      }),
      async *invoke() {
        throw new Error('app_server must use continuity preflight');
      },
      async *invokeWithContinuityPreflight(preflight) {
        yield {
          type: 'session_init',
          catId: 'codex',
          sessionId: 'native-cold-epoch',
          sessionReplacement: {
            cause: 'native_resume_rejected',
            previousNativeThreadId: 'native-oversized-epoch',
            detectedAt: 1_787_642_000_002,
            rejection: 'max_payload_size_exceeded',
          },
          timestamp: Date.now(),
        };
        assert.equal(sessionChainStore.get(oldRecord.id).status, 'sealed');
        assert.equal(
          sessionChainStore.getActive('codex', 'thread-oversized-epoch', 'user1').cliSessionId,
          'native-cold-epoch',
        );
        const settled = await preflight.settle({
          evidence: {
            kind: 'replaced',
            requestedRuntimeSessionId: 'native-oversized-epoch',
            runtimeSessionId: 'native-cold-epoch',
          },
        });
        prompts.push(settled.prompt);
        yield { type: 'text', catId: 'codex', content: 'continued from cold navigation', timestamp: Date.now() };
        yield { type: 'done', catId: 'codex', timestamp: Date.now() };
      },
    };

    await collect(
      invokeSingleCat(
        { ...makeDeps(), sessionChainStore, sessionSealer, contextEpochOwner },
        {
          catId: 'codex',
          service,
          prompt: 'route prompt must be replaced',
          userId: 'user1',
          threadId: 'thread-oversized-epoch',
          isLastCat: true,
          contextPromptFactory: async ({ decision }) => {
            decisions.push(decision);
            return {
              prompt: `cold-navigation-epoch-${decision.contextEpoch}`,
              promptMessageIds: [`msg-cold-${decision.contextEpoch}`],
            };
          },
          onPromptMessagesExposed: async ({ messageIds }) => {
            exposed.push(...messageIds);
          },
          continuityCapsule: buildCapsuleFromRouteState({
            threadId: 'thread-oversized-epoch',
            catId: 'codex',
            mode: 'independent',
            a2aEnabled: true,
          }),
        },
      ),
    );

    assert.equal(decisions.length, 1);
    assert.equal(decisions[0].transition, 'replaced');
    assert.equal(decisions[0].contextEpoch, 2);
    assert.equal(decisions[0].contextMode, 'cold');
    assert.match(prompts[0], /cold-navigation-epoch-2/);
    assert.doesNotMatch(prompts[0], /route prompt must be replaced/);
    assert.deepEqual(exposed, ['msg-cold-2']);
    const resumed = await contextEpochOwner.resolve({
      userId: 'user1',
      catId: 'codex',
      threadId: 'thread-oversized-epoch',
      disposition: {
        state: 'resumed',
        reason: 'resume_confirmed',
        evidenceRef: 'verify:native-cold-epoch',
        runtimeSessionId: 'native-cold-epoch',
      },
    });
    assert.equal(resumed.contextEpoch, 2);
    assert.equal(resumed.contextMode, 'hot');
  });

  it('oversized native replacement rolls back an unbound successor and stops before provider progress', async () => {
    const { SessionChainStore } = await import('../dist/domains/cats/services/stores/ports/SessionChainStore.js');
    const sessionChainStore = new SessionChainStore();
    const claimedRuntime = sessionChainStore.create({
      cliSessionId: 'native-cold-conflict',
      threadId: 'thread-other-owner',
      catId: 'codex',
      userId: 'user1',
    });
    const oldRecord = sessionChainStore.create({
      cliSessionId: 'native-oversized-conflict',
      threadId: 'thread-oversized-conflict',
      catId: 'codex',
      userId: 'user1',
    });
    let providerAdvanced = false;
    const sessionSealer = {
      requestSeal: async ({ sessionId, reason }) => {
        sessionChainStore.transitionToSealing(sessionId, reason);
        return { accepted: true, status: 'sealing', sessionId };
      },
      finalize: async ({ sessionId }) => {
        sessionChainStore.update(sessionId, { status: 'sealed', sealedAt: Date.now(), updatedAt: Date.now() });
        return { sealed: true, clean: true };
      },
      reconcileStuck: async () => 0,
      reconcileAllStuck: async () => 0,
    };
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke() {
        yield {
          type: 'session_init',
          catId: 'codex',
          sessionId: 'native-cold-conflict',
          sessionReplacement: {
            cause: 'native_resume_rejected',
            previousNativeThreadId: 'native-oversized-conflict',
            detectedAt: 1_787_642_000_003,
            rejection: 'max_payload_size_exceeded',
          },
          timestamp: Date.now(),
        };
        providerAdvanced = true;
        yield { type: 'done', catId: 'codex', timestamp: Date.now() };
      },
    };

    const messages = await collect(
      invokeSingleCat(
        { ...makeDeps(), sessionChainStore, sessionSealer },
        {
          catId: 'codex',
          service,
          prompt: 'continue',
          userId: 'user1',
          threadId: 'thread-oversized-conflict',
          isLastCat: true,
        },
      ),
    );

    assert.equal(providerAdvanced, false);
    assert.equal(sessionChainStore.get(oldRecord.id).status, 'sealed');
    assert.equal(sessionChainStore.get(claimedRuntime.id).status, 'active');
    assert.equal(sessionChainStore.getActive('codex', 'thread-oversized-conflict', 'user1'), null);
    const targetChain = sessionChainStore.getChain('codex', 'thread-oversized-conflict', 'user1');
    assert.deepEqual(
      targetChain.map(({ status }) => status),
      ['sealed', 'sealed'],
    );
    const lifecycle = messages
      .filter((message) => message.type === 'system_info')
      .map((message) => JSON.parse(message.content))
      .filter((payload) => payload.type === 'session_rollover_lifecycle');
    assert.equal(lifecycle.at(-1)?.status, 'failed');
    assert.equal(lifecycle.at(-1)?.failureStage, 'replacement_bind');
  });

  it('a stale concurrent oversized replacement cannot retire the already-committed successor', async () => {
    const { SessionChainStore } = await import('../dist/domains/cats/services/stores/ports/SessionChainStore.js');
    const sessionChainStore = new SessionChainStore();
    const oldRecord = sessionChainStore.create({
      cliSessionId: 'native-oversized-race',
      threadId: 'thread-oversized-race',
      catId: 'codex',
      userId: 'user1',
    });
    const sessionSealer = {
      requestSeal: async ({ sessionId, reason }) => {
        sessionChainStore.transitionToSealing(sessionId, reason);
        return { accepted: true, status: 'sealing', sessionId };
      },
      finalize: async ({ sessionId }) => {
        sessionChainStore.update(sessionId, { status: 'sealed', sealedAt: Date.now(), updatedAt: Date.now() });
        return { sealed: true, clean: true };
      },
      reconcileStuck: async () => 0,
      reconcileAllStuck: async () => 0,
    };
    const replacement = (sessionId, onAdvance = () => {}) => ({
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke() {
        yield {
          type: 'session_init',
          catId: 'codex',
          sessionId,
          sessionReplacement: {
            cause: 'native_resume_rejected',
            previousNativeThreadId: 'native-oversized-race',
            detectedAt: 1_787_642_000_004,
            rejection: 'max_payload_size_exceeded',
          },
          timestamp: Date.now(),
        };
        onAdvance();
        yield { type: 'done', catId: 'codex', timestamp: Date.now() };
      },
    });
    const params = {
      catId: 'codex',
      prompt: 'continue',
      userId: 'user1',
      threadId: 'thread-oversized-race',
      isLastCat: true,
    };

    await collect(
      invokeSingleCat(
        { ...makeDeps(), sessionChainStore, sessionSealer },
        { ...params, service: replacement('native-cold-winner') },
      ),
    );
    assert.equal(sessionChainStore.get(oldRecord.id).status, 'sealed');
    assert.equal(
      sessionChainStore.getActive('codex', 'thread-oversized-race', 'user1').cliSessionId,
      'native-cold-winner',
    );

    let staleProviderAdvanced = false;
    const staleMessages = await collect(
      invokeSingleCat(
        { ...makeDeps(), sessionChainStore, sessionSealer },
        {
          ...params,
          service: replacement('native-cold-stale-loser', () => {
            staleProviderAdvanced = true;
          }),
        },
      ),
    );

    assert.equal(staleProviderAdvanced, false);
    assert.equal(
      sessionChainStore.getActive('codex', 'thread-oversized-race', 'user1').cliSessionId,
      'native-cold-winner',
    );
    assert.equal(
      sessionChainStore
        .getChain('codex', 'thread-oversized-race', 'user1')
        .some(({ cliSessionId }) => cliSessionId === 'native-cold-stale-loser'),
      false,
    );
    const lifecycle = staleMessages
      .filter((message) => message.type === 'system_info')
      .map((message) => JSON.parse(message.content))
      .filter((payload) => payload.type === 'session_rollover_lifecycle');
    assert.equal(lifecycle.at(-1)?.status, 'failed');
    assert.equal(lifecycle.at(-1)?.failureStage, 'seal_request');
  });

  it('oversized native replacement fails closed across seal and successor creation failures', async () => {
    const { SessionChainStore } = await import('../dist/domains/cats/services/stores/ports/SessionChainStore.js');
    const cases = [
      { name: 'missing sealer', expectedStage: 'seal_request', buildSealer: () => undefined },
      {
        name: 'rejected seal request',
        expectedStage: 'seal_request',
        buildSealer: () => ({
          requestSeal: async ({ sessionId }) => ({ accepted: false, status: 'active', sessionId }),
          finalize: async () => ({ sealed: false, clean: false }),
          reconcileStuck: async () => 0,
          reconcileAllStuck: async () => 0,
        }),
      },
      {
        name: 'thrown seal request',
        expectedStage: 'seal_request',
        buildSealer: () => ({
          requestSeal: async () => {
            throw new Error('seal request unavailable');
          },
          finalize: async () => ({ sealed: false, clean: false }),
          reconcileStuck: async () => 0,
          reconcileAllStuck: async () => 0,
        }),
      },
      {
        name: 'thrown seal finalize',
        expectedStage: 'seal_finalize',
        buildSealer: (store) => ({
          requestSeal: async ({ sessionId, reason }) => {
            store.transitionToSealing(sessionId, reason);
            return { accepted: true, status: 'sealing', sessionId };
          },
          finalize: async () => {
            throw new Error('seal finalize unavailable');
          },
          reconcileStuck: async () => 0,
          reconcileAllStuck: async () => 0,
        }),
      },
      {
        name: 'successor creation failure',
        expectedStage: 'replacement_create',
        failCreate: true,
        buildSealer: (store) => ({
          requestSeal: async ({ sessionId, reason }) => {
            store.transitionToSealing(sessionId, reason);
            return { accepted: true, status: 'sealing', sessionId };
          },
          finalize: async ({ sessionId }) => {
            store.update(sessionId, { status: 'sealed', sealedAt: Date.now(), updatedAt: Date.now() });
            return { sealed: true, clean: true };
          },
          reconcileStuck: async () => 0,
          reconcileAllStuck: async () => 0,
        }),
      },
    ];

    for (const failureCase of cases) {
      const sessionChainStore = new SessionChainStore();
      const suffix = failureCase.name.replaceAll(' ', '-');
      sessionChainStore.create({
        cliSessionId: `native-oversized-${suffix}`,
        threadId: `thread-oversized-${suffix}`,
        catId: 'codex',
        userId: 'user1',
      });
      if (failureCase.failCreate) {
        sessionChainStore.create = () => {
          throw new Error('successor create unavailable');
        };
      }
      let providerAdvanced = false;
      const service = {
        l0CompilerFn: dummyL0CompilerFn,
        async *invoke() {
          yield {
            type: 'session_init',
            catId: 'codex',
            sessionId: `native-cold-${suffix}`,
            sessionReplacement: {
              cause: 'native_resume_rejected',
              previousNativeThreadId: `native-oversized-${suffix}`,
              detectedAt: 1_787_642_000_005,
              rejection: 'max_payload_size_exceeded',
            },
            timestamp: Date.now(),
          };
          providerAdvanced = true;
          yield { type: 'done', catId: 'codex', timestamp: Date.now() };
        },
      };
      const sessionSealer = failureCase.buildSealer(sessionChainStore);
      const deps = { ...makeDeps(), sessionChainStore, ...(sessionSealer ? { sessionSealer } : {}) };
      const messages = await collect(
        invokeSingleCat(deps, {
          catId: 'codex',
          service,
          prompt: 'continue',
          userId: 'user1',
          threadId: `thread-oversized-${suffix}`,
          isLastCat: true,
        }),
      );

      assert.equal(providerAdvanced, false, failureCase.name);
      assert.equal(
        sessionChainStore
          .getChain('codex', `thread-oversized-${suffix}`, 'user1')
          .some(({ cliSessionId }) => cliSessionId === `native-cold-${suffix}`),
        false,
        failureCase.name,
      );
      const lifecycle = messages
        .filter((message) => message.type === 'system_info')
        .map((message) => JSON.parse(message.content))
        .filter((payload) => payload.type === 'session_rollover_lifecycle');
      assert.equal(lifecycle.at(-1)?.status, 'failed', failureCase.name);
      assert.equal(lifecycle.at(-1)?.failureStage, failureCase.expectedStage, failureCase.name);
    }
  });

  it('F24: plain cli_session_replaced remains a mechanism and does not invent runtime recovery', async () => {
    const { SessionChainStore } = await import('../dist/domains/cats/services/stores/ports/SessionChainStore.js');
    const { buildCapsuleFromRouteState } = await import(
      '../dist/domains/cats/services/agents/invocation/CollaborationContinuityCapsule.js'
    );
    const sessionChainStore = new SessionChainStore();

    // Pre-create an active session with old cliSessionId
    sessionChainStore.create({
      cliSessionId: 'old-cli',
      threadId: 'thread-f24-update',
      catId: 'codex',
      userId: 'user1',
    });

    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke() {
        yield { type: 'session_init', catId: 'codex', sessionId: 'new-cli', timestamp: Date.now() };
        yield { type: 'done', catId: 'codex', timestamp: Date.now() };
      },
    };

    const deps = { ...makeDeps(), sessionChainStore };
    const msgs = await collect(
      invokeSingleCat(deps, {
        catId: 'codex',
        service,
        prompt: 'test',
        userId: 'user1',
        threadId: 'thread-f24-update',
        isLastCat: true,
        continuityCapsule: buildCapsuleFromRouteState({
          threadId: 'thread-f24-update',
          catId: 'codex',
          mode: 'independent',
          a2aEnabled: true,
        }),
      }),
    );

    const chain = sessionChainStore.getChain('codex', 'thread-f24-update');
    const sealed = chain.find((record) => record.status === 'sealed');
    const active = sessionChainStore.getActive('codex', 'thread-f24-update');
    assert.ok(active);
    assert.equal(active.cliSessionId, 'new-cli', 'should have updated cliSessionId');
    assert.equal(sealed.sealReason, 'cli_session_replaced');
    assert.equal(active.continuityCapsule.continuationReason, 'threshold_seal');
    assert.equal(
      msgs.some((message) => message.type === 'system_info' && /runtime_replacement/.test(message.content ?? '')),
      false,
    );
  });

  it('ACP session: ephemeralSession=true skips seal on sessionId change', async () => {
    const { SessionChainStore } = await import('../dist/domains/cats/services/stores/ports/SessionChainStore.js');
    const sessionChainStore = new SessionChainStore();
    const sealCalls = [];
    const sessionSealer = {
      requestSeal: async (args) => {
        sealCalls.push(args);
        return { accepted: true, status: 'sealing' };
      },
      finalize: async () => {},
      reconcileStuck: async () => 0,
      reconcileAllStuck: async () => 0,
    };

    // Pre-create active session (simulates first invocation)
    sessionChainStore.create({
      cliSessionId: 'acp-sess-1',
      threadId: 'thread-acp-seal',
      catId: 'gemini',
      userId: 'user1',
    });
    const originalId = sessionChainStore.getActive('gemini', 'thread-acp-seal').id;

    // Second invocation: ACP yields a DIFFERENT sessionId with ephemeralSession=true
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke() {
        yield {
          type: 'session_init',
          catId: 'gemini',
          sessionId: 'acp-sess-2',
          ephemeralSession: true,
          timestamp: Date.now(),
        };
        yield { type: 'text', catId: 'gemini', content: 'hello', timestamp: Date.now() };
        yield { type: 'done', catId: 'gemini', timestamp: Date.now() };
      },
    };

    const deps = { ...makeDeps(), sessionChainStore, sessionSealer };
    await collect(
      invokeSingleCat(deps, {
        catId: 'gemini',
        service,
        prompt: 'test',
        userId: 'user1',
        threadId: 'thread-acp-seal',
        isLastCat: true,
      }),
    );

    // Session should NOT be sealed — just cliSessionId updated
    assert.equal(sealCalls.length, 0, 'should not have called requestSeal');
    const active = sessionChainStore.getActive('gemini', 'thread-acp-seal');
    assert.ok(active, 'original session should still be active');
    assert.equal(active.id, originalId, 'should be the SAME session record (not a new one)');
    assert.equal(active.cliSessionId, 'acp-sess-2', 'cliSessionId should be updated to new ACP session');
  });

  it('F24: yields context_health system_info when done has usage with contextWindowSize', async () => {
    const { SessionChainStore } = await import('../dist/domains/cats/services/stores/ports/SessionChainStore.js');
    const sessionChainStore = new SessionChainStore();

    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke() {
        yield { type: 'session_init', catId: 'opus', sessionId: 'cli-health', timestamp: Date.now() };
        yield { type: 'text', catId: 'opus', content: 'answer', timestamp: Date.now() };
        yield {
          type: 'done',
          catId: 'opus',
          timestamp: Date.now(),
          metadata: {
            provider: 'anthropic',
            model: 'claude-opus-4-6',
            usage: {
              inputTokens: 50000,
              lastTurnInputTokens: 50000,
              outputTokens: 2000,
              contextWindowSize: 200000,
            },
          },
        };
      },
    };

    const deps = { ...makeDeps(), sessionChainStore };
    const msgs = await collect(
      invokeSingleCat(deps, {
        catId: 'opus',
        service,
        prompt: 'test',
        userId: 'user1',
        threadId: 'thread-f24-health',
        isLastCat: true,
      }),
    );

    const healthInfos = msgs.filter((m) => {
      if (m.type !== 'system_info') return false;
      try {
        const parsed = JSON.parse(m.content);
        return parsed.type === 'context_health';
      } catch {
        return false;
      }
    });

    assert.equal(healthInfos.length, 1, 'should yield exactly one context_health system_info');
    const payload = JSON.parse(healthInfos[0].content);
    assert.equal(payload.catId, 'opus');
    assert.equal(payload.health.usedTokens, 50000);
    assert.equal(payload.health.windowTokens, 200000);

    assert.ok(payload.health.fillRatio > 0 && payload.health.fillRatio <= 1);
  });

  it('clowder#915: agent_loop with metadata.usage triggers context_health (opencode mid-stream handoff path)', async () => {
    // GIVEN opencode emits step_finish (mid-stream LLM-call boundary) → transformer
    // returns AgentMessage of type=agent_loop carrying token usage. Before the
    // clowder#915 fix the F8/F24 usage+context_health block lived only inside the
    // `done` branch of processMessage, so agent_loop's early-return in the `else`
    // branch silently DROPPED metadata.usage → contextHealth never computed →
    // seal never requested → opencode session never sealed → CLI hung at its
    // context limit. This test pins the new behavior: agent_loop with usage MUST
    // route through the same F8/F24 path as done, while preserving F153 Phase I
    // telemetry-only semantics (agent_loop itself stays invisible to users).
    const { SessionChainStore } = await import('../dist/domains/cats/services/stores/ports/SessionChainStore.js');
    const sessionChainStore = new SessionChainStore();

    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke() {
        yield { type: 'session_init', catId: 'opus', sessionId: 'cli-915', timestamp: Date.now() };
        yield { type: 'text', catId: 'opus', content: 'mid-stream answer', timestamp: Date.now() };
        // step_finish event (per LLM call inside opencode agentic loop) carries
        // input/output/total tokens + cost. Transformer wraps it as agent_loop.
        // The shape mirrors what OpenCodeAgentService yields after the R1 P1
        // merge logic that puts service-level model/provider onto the metadata.
        yield {
          type: 'agent_loop',
          catId: 'opus',
          timestamp: Date.now(),
          metadata: {
            provider: 'opencode',
            model: 'claude-opus-4-6',
            usage: {
              inputTokens: 36928,
              lastTurnInputTokens: 36928,
              outputTokens: 9,
              totalTokens: 36937,
              contextWindowSize: 200000,
              costUsd: 0.036973,
            },
          },
        };
        yield { type: 'done', catId: 'opus', timestamp: Date.now() };
      },
    };

    const deps = { ...makeDeps(), sessionChainStore };
    const msgs = await collect(
      invokeSingleCat(deps, {
        catId: 'opus',
        service,
        prompt: 'test',
        userId: 'user1',
        threadId: 'thread-915-agent-loop',
        isLastCat: true,
      }),
    );

    // (1) context_health MUST be emitted (cloud P1 fix)
    const healthInfos = msgs.filter((m) => {
      if (m.type !== 'system_info') return false;
      try {
        return JSON.parse(m.content).type === 'context_health';
      } catch {
        return false;
      }
    });
    assert.equal(healthInfos.length, 1, 'agent_loop with usage MUST emit context_health (clowder#915)');
    const payload = JSON.parse(healthInfos[0].content);
    assert.equal(payload.catId, 'opus');
    assert.equal(payload.health.usedTokens, 36928, 'must use lastTurnInputTokens for per-call accuracy');
    assert.equal(payload.health.windowTokens, 200000);
    assert.equal(payload.health.usedFrom, 'last_turn');

    // (2) invocation_usage must also be emitted (F8/F230 — bubble footer fuel)
    const usageInfos = msgs.filter((m) => {
      if (m.type !== 'system_info') return false;
      try {
        return JSON.parse(m.content).type === 'invocation_usage';
      } catch {
        return false;
      }
    });
    assert.ok(usageInfos.length >= 1, 'agent_loop with usage MUST emit invocation_usage system_info');

    // (3) F153 Phase I telemetry-only semantics preserved: agent_loop must NOT
    //     appear in user-visible outputs (no bubble, no transcript write).
    const agentLoopVisible = msgs.filter((m) => m.type === 'agent_loop');
    assert.equal(agentLoopVisible.length, 0, 'agent_loop must stay telemetry-only — no user-visible output');
  });

  it('issue #1208: ACP usage evidence promotes the captured catalog binding without a window-size report', async () => {
    const { SessionChainStore } = await import('../dist/domains/cats/services/stores/ports/SessionChainStore.js');
    const sessionChainStore = new SessionChainStore();
    let usageObserved = false;
    const conditionalCapability = {
      provider: 'opencode',
      carrier: 'acp',
      reportsRuntimeWindow: false,
      authoritativeUsage: true,
      usageTelemetry: 'conditional',
      nativeWindowControl: true,
      nativeCompressionControl: false,
      observesCompression: false,
      reason: 'waiting for ACP usage_update',
    };
    const service = {
      contextCapability() {
        return usageObserved
          ? { ...conditionalCapability, usageTelemetry: 'available', reason: 'ACP usage_update observed' }
          : conditionalCapability;
      },
      async *invoke() {
        yield { type: 'session_init', catId: 'opus', sessionId: 'cli-acp-promote', timestamp: Date.now() };
        usageObserved = true;
        yield {
          type: 'agent_loop',
          catId: 'opus',
          timestamp: Date.now(),
          metadata: {
            provider: 'opencode',
            model: 'claude-opus-4-6',
            usage: {
              inputTokens: 900_000,
              lastTurnInputTokens: 900_000,
              outputTokens: 32,
              totalTokens: 900_032,
            },
          },
        };
        yield { type: 'done', catId: 'opus', timestamp: Date.now() };
      },
    };
    const capacitySnapshot = {
      capacity: {
        windowTokens: 1_000_000,
        inputCeilingTokens: 984_000,
        source: 'catalog',
        provenance: 'Model catalog (claude-opus-4-6) → 1,000,000 tokens',
        actionable: false,
      },
      capability: conditionalCapability,
      binding: {
        model: 'claude-opus-4-6',
        windowTokens: 1_000_000,
        source: 'service_spawn',
      },
      memberWindowTokens: null,
      model: 'claude-opus-4-6',
    };

    const messages = await collect(
      invokeSingleCat(
        { ...makeDeps(), sessionChainStore },
        {
          catId: 'opus',
          service,
          capacitySnapshot,
          prompt: 'test ACP telemetry promotion',
          userId: 'user-acp-promote',
          threadId: 'thread-acp-promote',
          isLastCat: true,
        },
      ),
    );

    const health = messages
      .filter((message) => message.type === 'system_info')
      .map((message) => {
        try {
          return JSON.parse(message.content);
        } catch {
          return null;
        }
      })
      .find((payload) => payload?.type === 'context_health');
    assert.ok(health, 'usage_update-derived evidence must still produce context health without a size field');

    assert.equal(health.health.windowTokens, 1_000_000);
    assert.equal(
      sessionChainStore.getActive('opus', 'thread-acp-promote')?.contextHealth?.source,
      'exact',
      'the promoted health must persist for the next invocation preflight',
    );
  });

  it('clowder#915 R4 cloud P1 #3: agent_loop above seal threshold DEFERS seal to done (transcript continuity)', async () => {
    // Cloud's failing scenario: an opencode tool loop with step_finish.reason='tool-calls'
    // crosses the seal threshold mid-stream. If we fire requestSeal inline, the active
    // session pointer is cleared immediately and the remaining text/tool events from
    // the SAME opencode invocation lose their transcript writes (getActive returns null).
    // The fix: capture seal intent at agent_loop time, execute at the `done` boundary.
    const { SessionChainStore } = await import('../dist/domains/cats/services/stores/ports/SessionChainStore.js');
    const sessionChainStore = new SessionChainStore();

    const sealCalls = [];
    let sealCalledAtIndex = -1; // tracks how many service yields had been observed when requestSeal fired
    let yieldsObserved = 0;

    const sessionSealer = {
      requestSeal: async (args) => {
        sealCalls.push(args);
        sealCalledAtIndex = yieldsObserved;
        return { accepted: true, status: 'sealing' };
      },
      finalize: async () => {},
      reconcileStuck: async () => 0,
      reconcileAllStuck: async () => 0,
    };

    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke() {
        yieldsObserved = 1;
        yield { type: 'session_init', catId: 'opus', sessionId: 'cli-915-defer', timestamp: Date.now() };
        yieldsObserved = 2;
        yield { type: 'text', catId: 'opus', content: 'thinking...', timestamp: Date.now() };
        yieldsObserved = 3;
        // step_finish at high fill (180k of 200k = 90% — well above 0.85 threshold)
        // would normally fire seal IMMEDIATELY in the inline path.
        yield {
          type: 'agent_loop',
          catId: 'opus',
          timestamp: Date.now(),
          metadata: {
            provider: 'opencode',
            model: 'claude-opus-4-6',
            usage: {
              inputTokens: 180_000,
              lastTurnInputTokens: 180_000,
              outputTokens: 50,
              totalTokens: 180_050,
              contextWindowSize: 200_000,
            },
          },
        };
        yieldsObserved = 4;
        // Post-seal-threshold tool/text events — these must NOT be sealed-while-emitting
        yield { type: 'text', catId: 'opus', content: 'still here (post-threshold)', timestamp: Date.now() };
        yieldsObserved = 5;
        yield {
          type: 'tool_use',
          catId: 'opus',
          toolName: 'bash',
          toolInput: { command: 'ls' },
          timestamp: Date.now(),
        };
        yieldsObserved = 6;
        yield { type: 'done', catId: 'opus', timestamp: Date.now() };
      },
    };

    const deps = { ...makeDeps(), sessionChainStore, sessionSealer };
    const msgs = await collect(
      invokeSingleCat(deps, {
        catId: 'opus',
        service,
        prompt: 'test',
        userId: 'user1',
        threadId: 'thread-915-defer-seal',
        isLastCat: true,
        rebuildPromptAfterSessionSeal: async () => 'rebuilt after threshold seal',
      }),
    );

    // (1) Exactly one seal request fired — no double-seal
    assert.equal(sealCalls.length, 1, 'must seal exactly once');

    // (2) The seal must have fired AT or AFTER the done event (index 6), not at
    //     agent_loop time (index 3). This is the heart of the defer fix.
    assert.ok(
      sealCalledAtIndex >= 6,
      `seal must be deferred to done — fired at yield index ${sealCalledAtIndex}, expected ≥ 6 (done boundary)`,
    );

    // (3) The session_seal_requested system_info MUST carry the deferred marker
    //     so observers can distinguish mid-stream-captured seals from synchronous
    //     done-time seals.
    const sealRequestedMsgs = msgs.filter((m) => {
      if (m.type !== 'system_info') return false;
      try {
        return JSON.parse(m.content).type === 'session_seal_requested';
      } catch {
        return false;
      }
    });
    assert.equal(sealRequestedMsgs.length, 1, 'one session_seal_requested message');
    const sealPayload = JSON.parse(sealRequestedMsgs[0].content);
    assert.equal(sealPayload.deferredFrom, 'mid_stream_agent_loop', 'must carry deferred-origin marker');
    assert.equal(sealPayload.healthSnapshot.usedTokens, 180_000, 'health snapshot from agent_loop moment');

    // (4) context_health system_info still emits at agent_loop time (observability
    //     not deferred — only the seal action is).
    const healthInfos = msgs.filter((m) => {
      if (m.type !== 'system_info') return false;
      try {
        return JSON.parse(m.content).type === 'context_health';
      } catch {
        return false;
      }
    });
    assert.equal(healthInfos.length, 1, 'context_health emits at mid-stream observation point');

    // (5) Post-threshold text/tool events are still in user-visible outputs
    //     (transcript continuity for the rest of the tool loop).
    const postThresholdText = msgs.filter(
      (m) => m.type === 'text' && typeof m.content === 'string' && m.content.includes('still here'),
    );
    assert.equal(postThresholdText.length, 1, 'post-threshold text must reach outputs (transcript continuity)');
  });

  it('clowder#915 R5 cloud P2 / issue #1208 P1: opencode known models use the catalog', async () => {
    // clowder-ai#1208 resolver: model catalog wins for known models even through
    // OpenCode. Users with a different supported window should set contextWindow
    // explicitly. Unknown models remain unresolved; there is no provider-wide default.
    const { SessionChainStore } = await import('../dist/domains/cats/services/stores/ports/SessionChainStore.js');
    const sessionChainStore = new SessionChainStore();

    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke() {
        yield { type: 'session_init', catId: 'opus', sessionId: 'cli-915-r5-known', timestamp: Date.now() };
        yield {
          type: 'agent_loop',
          catId: 'opus',
          timestamp: Date.now(),
          metadata: {
            provider: 'opencode',
            model: 'claude-opus-4-6', // KNOWN to direct-provider fallback table (1M)
            usage: {
              inputTokens: 90_000,
              lastTurnInputTokens: 90_000,
              outputTokens: 50,
              totalTokens: 90_050,
              // NO contextWindowSize from transformer — the member snapshot supplies the catalog value
            },
          },
        };
        yield { type: 'done', catId: 'opus', timestamp: Date.now() };
      },
    };

    const deps = { ...makeDeps(), sessionChainStore };
    const msgs = await collect(
      invokeSingleCat(deps, {
        catId: 'opus',
        service,
        prompt: 'test',
        userId: 'user1',
        threadId: 'thread-915-r5-known-model',
        isLastCat: true,
      }),
    );

    const healthInfos = msgs
      .filter((m) => m.type === 'system_info')
      .map((m) => {
        try {
          return JSON.parse(m.content);
        } catch {
          return null;
        }
      })
      .filter((p) => p && p.type === 'context_health');
    assert.equal(healthInfos.length, 1, 'must emit context_health');
    // Known model (opus) resolves via catalog to 1M, even through OpenCode.
    // Users whose OpenCode binding supports 128K should set contextWindow: 128000.
    assert.equal(
      healthInfos[0].health.windowTokens,
      1_000_000,
      'opencode with known model must use catalog value (1M for opus)',
    );
    // 90k of 1M = 0.09 fillRatio, well below seal threshold.
    assert.ok(healthInfos[0].health.fillRatio < 0.15, 'fillRatio must reflect 1M catalog window');
  });

  it('opencode GLM-5.2 resolves to 1M context window and does not false-seal at 140k', async () => {
    // Production regression: GLM-5.2 opencode invocations do not report
    // contextWindowSize. Without an explicit table entry, invoke-single-cat
    // used to inherit a fabricated 128k provider default and seal a healthy
    // 140k/1M turn as budget_exhausted.
    const { SessionChainStore } = await import('../dist/domains/cats/services/stores/ports/SessionChainStore.js');
    const sessionChainStore = new SessionChainStore();
    const sealCalls = [];
    const sessionSealer = {
      requestSeal: async (args) => {
        sealCalls.push(args);
        return { accepted: true, status: 'sealing' };
      },
      finalize: async () => {},
      reconcileStuck: async () => 0,
      reconcileAllStuck: async () => 0,
    };

    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke() {
        yield { type: 'session_init', catId: 'glm52', sessionId: 'cli-glm-52', timestamp: Date.now() };
        yield {
          type: 'agent_loop',
          catId: 'glm52',
          timestamp: Date.now(),
          metadata: {
            provider: 'opencode',
            model: 'zhipu/glm-5.2',
            usage: {
              inputTokens: 140_000,
              lastTurnInputTokens: 140_000,
              outputTokens: 128,
              totalTokens: 140_128,
              // NO contextWindowSize from opencode transformer.
            },
          },
        };
        yield { type: 'done', catId: 'glm52', timestamp: Date.now() };
      },
    };

    const deps = { ...makeDeps(), sessionChainStore, sessionSealer };
    const msgs = await collect(
      invokeSingleCat(deps, {
        catId: 'glm52',
        service,
        prompt: 'test',
        userId: 'user1',
        threadId: 'thread-glm-52-window',
        isLastCat: true,
      }),
    );

    const parsedSystemInfos = msgs
      .filter((m) => m.type === 'system_info')
      .map((m) => {
        try {
          return JSON.parse(m.content);
        } catch {
          return null;
        }
      })
      .filter(Boolean);
    const healthInfos = parsedSystemInfos.filter((p) => p.type === 'context_health');
    assert.equal(healthInfos.length, 1, 'GLM-5.2 opencode usage must emit context_health');
    assert.equal(healthInfos[0].health.windowTokens, 1_000_000, 'zhipu/glm-5.2 must resolve to 1M');
    assert.equal(healthInfos[0].health.usedTokens, 140_000);
    assert.ok(healthInfos[0].health.fillRatio < 0.2, '140k of 1M must stay far below seal threshold');
    assert.equal(
      parsedSystemInfos.filter((p) => p.type === 'session_seal_requested').length,
      0,
      'healthy 140k GLM-5.2 turn must not request budget_exhausted seal',
    );
    assert.equal(sealCalls.length, 0, 'sessionSealer must not be called for healthy GLM-5.2 context usage');
  });

  it('issue #1208: unresolved OpenCode binding does not invent a fallback window', async () => {
    // Unknown/Auto without a trusted discovery source must remain unresolved.
    // Lifecycle health must not silently substitute the retired 128K default.
    const { SessionChainStore } = await import('../dist/domains/cats/services/stores/ports/SessionChainStore.js');
    const sessionChainStore = new SessionChainStore();

    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke() {
        yield { type: 'session_init', catId: 'opus', sessionId: 'cli-915-r5-unknown', timestamp: Date.now() };
        yield {
          type: 'agent_loop',
          catId: 'opus',
          timestamp: Date.now(),
          metadata: {
            provider: 'opencode',
            model: 'glm-5.1', // UNKNOWN — golden-chinchilla model (not in table)
            usage: {
              inputTokens: 109_000,
              lastTurnInputTokens: 109_000,
              outputTokens: 50,
              totalTokens: 109_050,
            },
          },
        };
        yield { type: 'done', catId: 'opus', timestamp: Date.now() };
      },
    };

    const deps = { ...makeDeps(), sessionChainStore };
    const msgs = await collect(
      invokeSingleCat(deps, {
        catId: 'opus',
        service,
        prompt: 'test',
        userId: 'user1',
        threadId: 'thread-915-r5-unknown-model',
        isLastCat: true,
        capacitySnapshot: makeUnresolvedCapacitySnapshot('opus', 'opencode'),
      }),
    );

    const healthInfos = msgs
      .filter((m) => m.type === 'system_info')
      .map((m) => {
        try {
          return JSON.parse(m.content);
        } catch {
          return null;
        }
      })
      .filter((p) => p && p.type === 'context_health');
    assert.equal(healthInfos.length, 0, 'unresolved OpenCode binding must not emit fabricated context health');
  });

  it('clowder#915 R2 cloud P1 / issue #1208 P1: opencode provider-prefixed model resolves via catalog', async () => {
    // Production opencode invocation path: invoke-single-cat.ts:1459 sets
    // callbackEnv.CAT_CAFE_ANTHROPIC_MODEL_OVERRIDE to `safeProvider/safeModel`
    // form. OpenCodeAgentService.ts:139 then propagates that as effectiveModel.
    // clowder-ai#1208: model catalog wins for known models — even through OpenCode.
    // Users whose gateway supports 128K should set contextWindow explicitly.
    const { SessionChainStore } = await import('../dist/domains/cats/services/stores/ports/SessionChainStore.js');
    const sessionChainStore = new SessionChainStore();

    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke() {
        yield { type: 'session_init', catId: 'opus', sessionId: 'cli-915-prefixed', timestamp: Date.now() };
        yield { type: 'text', catId: 'opus', content: 'hi', timestamp: Date.now() };
        yield {
          type: 'agent_loop',
          catId: 'opus',
          timestamp: Date.now(),
          metadata: {
            provider: 'opencode',
            // The model carries a provider prefix — this is the production
            // account-routing path's normalized form (NOT a test artifact).
            model: 'anthropic/claude-opus-4-6',
            usage: {
              inputTokens: 36928,
              lastTurnInputTokens: 36928,
              outputTokens: 9,
              totalTokens: 36937,
              // NO contextWindowSize — the member snapshot supplies the catalog value
            },
          },
        };
        yield { type: 'done', catId: 'opus', timestamp: Date.now() };
      },
    };

    const deps = { ...makeDeps(), sessionChainStore };
    const msgs = await collect(
      invokeSingleCat(deps, {
        catId: 'opus',
        service,
        prompt: 'test',
        userId: 'user1',
        threadId: 'thread-915-prefixed',
        isLastCat: true,
      }),
    );

    const healthInfos = msgs.filter((m) => {
      if (m.type !== 'system_info') return false;
      try {
        return JSON.parse(m.content).type === 'context_health';
      } catch {
        return false;
      }
    });
    assert.equal(
      healthInfos.length,
      1,
      'prefixed-model agent_loop with usage MUST emit context_health (clowder#915 R2 P1)',
    );
    const payload = JSON.parse(healthInfos[0].content);
    assert.equal(
      payload.health.windowTokens,
      1_000_000,
      'opencode anthropic/claude-opus-4-6 resolves via catalog to 1M',
    );
    assert.equal(payload.health.usedTokens, 36928);
  });

  it('F24: uses fallback window size for models without contextWindowSize', async () => {
    const { SessionChainStore } = await import('../dist/domains/cats/services/stores/ports/SessionChainStore.js');
    const sessionChainStore = new SessionChainStore();

    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke() {
        yield { type: 'session_init', catId: 'opus', sessionId: 'cli-fallback', timestamp: Date.now() };
        yield {
          type: 'done',
          catId: 'opus',
          timestamp: Date.now(),
          metadata: {
            provider: 'anthropic',
            model: 'claude-opus-4-6',
            usage: {
              inputTokens: 100000,
              lastTurnInputTokens: 100000,
              outputTokens: 1000,
              // no contextWindowSize — should use fallback
            },
          },
        };
      },
    };

    const deps = { ...makeDeps(), sessionChainStore };
    const msgs = await collect(
      invokeSingleCat(deps, {
        catId: 'opus',
        service,
        prompt: 'test',
        userId: 'user1',
        threadId: 'thread-f24-fallback',
        isLastCat: true,
      }),
    );

    const healthInfos = msgs.filter((m) => {
      if (m.type !== 'system_info') return false;
      try {
        return JSON.parse(m.content).type === 'context_health';
      } catch {
        return false;
      }
    });

    assert.equal(healthInfos.length, 1, 'should yield context_health with fallback window');
    const payload = JSON.parse(healthInfos[0].content);
    assert.equal(payload.health.windowTokens, 1_000_000, 'should use fallback 1M for claude-opus-4-6');
  });

  it('F24: no context_health when model is unknown and no contextWindowSize', async () => {
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke() {
        yield {
          type: 'done',
          catId: 'opus',
          timestamp: Date.now(),
          metadata: {
            provider: 'unknown',
            model: 'totally-unknown-model',
            usage: {
              inputTokens: 5000,
              outputTokens: 500,
            },
          },
        };
      },
    };

    const { SessionChainStore } = await import('../dist/domains/cats/services/stores/ports/SessionChainStore.js');
    const deps = { ...makeDeps(), sessionChainStore: new SessionChainStore() };
    const msgs = await collect(
      invokeSingleCat(deps, {
        catId: 'opus',
        service,
        prompt: 'test',
        userId: 'user1',
        threadId: 'thread-f24-unknown',
        isLastCat: true,
      }),
    );

    const healthInfos = msgs.filter((m) => {
      if (m.type !== 'system_info') return false;
      try {
        return JSON.parse(m.content).type === 'context_health';
      } catch {
        return false;
      }
    });

    assert.equal(healthInfos.length, 0, 'should not yield context_health for unknown model without window');
  });

  it('F24: updates SessionRecord contextHealth on done', async () => {
    const { SessionChainStore } = await import('../dist/domains/cats/services/stores/ports/SessionChainStore.js');
    const { SessionCacheReadService } = await import(
      '../dist/domains/cats/services/session/cache/SessionCacheReadService.js'
    );
    const { config } = catRegistry.getOrThrow('opus');
    const sessionChainStore = new SessionChainStore();
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      freshnessCarrierCapability: () => ({
        provider: 'anthropic',
        carrier: 'claude_print_sdk',
        deliverySemantics: 'unsupported',
        activeInvocationGuidance: 'unsupported',
      }),
      async *invoke() {
        yield { type: 'session_init', catId: 'opus', sessionId: 'cli-update-health', timestamp: Date.now() };
        yield {
          type: 'done',
          catId: 'opus',
          timestamp: Date.now(),
          metadata: {
            provider: 'anthropic',
            model: 'claude-opus-4-6',
            usage: {
              inputTokens: 140000,
              lastTurnInputTokens: 140000,
              outputTokens: 3000,
              contextWindowSize: 200000,
              cacheReadTokens: 120000,
              cacheCreation1hTokens: 20000,
              numTurns: 1,
            },
          },
        };
      },
    };

    const deps = { ...makeDeps(), sessionChainStore };
    await collect(
      invokeSingleCat(deps, {
        catId: 'opus',
        service,
        prompt: 'test',
        userId: 'user1',
        threadId: 'thread-f24-persist',
        isLastCat: true,
      }),
    );

    const active = sessionChainStore.getActive('opus', 'thread-f24-persist');
    assert.ok(active, 'should still have active session');
    assert.ok(active.contextHealth, 'session record should have contextHealth');
    assert.equal(active.contextHealth.usedTokens, 140000);
    assert.equal(active.contextHealth.windowTokens, 200000);
    const cache = active.lastUsage.cacheObservation;
    assert.equal(cache.nativeSessionId, 'cli-update-health');
    assert.equal(cache.model, 'claude-opus-4-6');
    assert.equal(cache.contextTokens, 140000);
    assert.equal(cache.retentionMs, 3600000);
    assert.equal(cache.retentionSource, 'usage_ttl');
    assert.equal(cache.timeSource, 'invocation_start_lower_bound');
    assert.ok(cache.requestStartedAt <= cache.observedAt);
    assert.equal(
      cache.runtime,
      `${config.clientId}:${config.carrier}`,
      'real service and real catalog must use one runtime vocabulary',
    );
    const reader = new SessionCacheReadService(sessionChainStore, 100, () => config);
    const [view] = await reader.read({ ownerId: 'user1', threadId: 'thread-f24-persist', catIds: ['opus'] });
    assert.equal(view.warmth.status, 'warm', 'persisted provider observation must be usable by the real reader');
    // #1208 denominator fix: fillRatio = usedTokens / inputCeiling (not windowTokens)
    // inputCeiling = 200000 - 16000 (output reserve) = 184000
    // fillRatio = 140000 / 184000 ≈ 0.7609
    const expectedRatio = 140000 / (200000 - 16000);
    assert.ok(
      Math.abs(active.contextHealth.fillRatio - expectedRatio) < 0.001,
      `fillRatio should be ~${expectedRatio.toFixed(4)}, got ${active.contextHealth.fillRatio}`,
    );
  });

  it('F338: a failed provider turn cannot manufacture warmth from terminal usage', async () => {
    const { SessionChainStore } = await import('../dist/domains/cats/services/stores/ports/SessionChainStore.js');
    const sessionChainStore = new SessionChainStore();
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke() {
        yield { type: 'session_init', catId: 'opus', sessionId: 'cli-failed-cache', timestamp: Date.now() };
        yield { type: 'error', catId: 'opus', error: 'provider connection interrupted', timestamp: Date.now() };
        yield {
          type: 'done',
          catId: 'opus',
          timestamp: Date.now(),
          metadata: {
            provider: 'anthropic',
            model: 'claude-opus-4-6',
            usage: {
              inputTokens: 140000,
              lastTurnInputTokens: 140000,
              contextWindowSize: 200000,
              cacheCreation1hTokens: 140000,
              numTurns: 1,
            },
          },
        };
      },
    };
    await collect(
      invokeSingleCat(
        { ...makeDeps(), sessionChainStore },
        {
          catId: 'opus',
          service,
          prompt: 'test',
          userId: 'user1',
          threadId: 'thread-failed-cache',
          isLastCat: true,
        },
      ),
    );
    const active = sessionChainStore.getActive('opus', 'thread-failed-cache');
    assert.ok(active.lastUsage, 'ordinary usage accounting remains available');
    assert.equal(active.lastUsage.cacheObservation, undefined);
  });

  it('F24-fix: prefers lastTurnInputTokens over aggregated inputTokens for context health', async () => {
    const { SessionChainStore } = await import('../dist/domains/cats/services/stores/ports/SessionChainStore.js');
    const sessionChainStore = new SessionChainStore();

    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke() {
        yield { type: 'session_init', catId: 'opus', sessionId: 'cli-last-turn', timestamp: Date.now() };
        yield {
          type: 'done',
          catId: 'opus',
          timestamp: Date.now(),
          metadata: {
            provider: 'anthropic',
            model: 'claude-opus-4-6',
            usage: {
              inputTokens: 192000, // aggregated across 5 turns (WRONG for context health)
              lastTurnInputTokens: 44000, // last API call's actual input (CORRECT)
              outputTokens: 5000,
              contextWindowSize: 200000,
            },
          },
        };
      },
    };

    const deps = { ...makeDeps(), sessionChainStore };
    const msgs = await collect(
      invokeSingleCat(deps, {
        catId: 'opus',
        service,
        prompt: 'test',
        userId: 'user1',
        threadId: 'thread-f24-lastturn',
        isLastCat: true,
      }),
    );

    const healthInfos = msgs.filter((m) => {
      if (m.type !== 'system_info') return false;
      try {
        return JSON.parse(m.content).type === 'context_health';
      } catch {
        return false;
      }
    });

    assert.equal(healthInfos.length, 1);
    const payload = JSON.parse(healthInfos[0].content);
    // Should use lastTurnInputTokens (44000) not aggregated inputTokens (192000)
    assert.equal(
      payload.health.usedTokens,
      44000,
      'context health should use lastTurnInputTokens, not aggregated inputTokens',
    );
    assert.equal(payload.health.usedFrom, 'last_turn');
    assert.equal(payload.health.windowTokens, 200000);
    // #1208 denominator fix: fillRatio = lastTurnInputTokens / inputCeiling
    // inputCeiling = 200000 - 16000 (output reserve) = 184000
    // fillRatio = 44000 / 184000 ≈ 0.2391, not 192000/200000 = 0.96
    const expectedRatio = 44000 / (200000 - 16000);
    assert.ok(
      Math.abs(payload.health.fillRatio - expectedRatio) < 0.001,
      `fillRatio should be ~${expectedRatio.toFixed(4)} (24%), got ${payload.health.fillRatio}`,
    );
  });

  it('issue #1208: aggregate inputTokens alone is not context-health authority', async () => {
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke() {
        yield {
          type: 'done',
          catId: 'opus',
          timestamp: Date.now(),
          metadata: {
            provider: 'anthropic',
            model: 'claude-opus-4-6',
            usage: {
              inputTokens: 50000, // no lastTurnInputTokens
              outputTokens: 2000,
              contextWindowSize: 200000,
            },
          },
        };
      },
    };

    const deps = makeDeps();
    const msgs = await collect(
      invokeSingleCat(deps, {
        catId: 'opus',
        service,
        prompt: 'test',
        userId: 'user1',
        threadId: 'thread-f24-fallback',
        isLastCat: true,
      }),
    );

    const healthInfos = msgs.filter((m) => {
      if (m.type !== 'system_info') return false;
      try {
        return JSON.parse(m.content).type === 'context_health';
      } catch {
        return false;
      }
    });

    assert.equal(healthInfos.length, 0, 'aggregate inputTokens must not drive lifecycle context health');
  });

  it('issue #1208: totalTokens-only provider does not emit context health', async () => {
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke() {
        yield {
          type: 'done',
          catId: 'codex',
          timestamp: Date.now(),
          metadata: {
            provider: 'openai',
            model: 'gpt-5.3-codex',
            usage: {
              totalTokens: 4200,
              // Simulate a provider that only returns total_tokens
            },
          },
        };
      },
    };

    const deps = makeDeps();
    const msgs = await collect(
      invokeSingleCat(deps, {
        catId: 'codex',
        service,
        prompt: 'test',
        userId: 'user1',
        threadId: 'thread-f24-total-fallback',
        isLastCat: true,
      }),
    );

    const healthInfos = msgs.filter((m) => {
      if (m.type !== 'system_info') return false;
      try {
        return JSON.parse(m.content).type === 'context_health';
      } catch {
        return false;
      }
    });

    assert.equal(healthInfos.length, 0, 'aggregate totalTokens must not drive lifecycle context health');
  });

  it('issue #1208: exact window does not make aggregate totalTokens authoritative', async () => {
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke() {
        yield {
          type: 'done',
          catId: 'codex',
          timestamp: Date.now(),
          metadata: {
            provider: 'openai',
            model: 'gpt-5.3-codex',
            usage: {
              totalTokens: 3000,
              contextWindowSize: 1_000_000,
            },
          },
        };
      },
    };

    const deps = makeDeps();
    const msgs = await collect(
      invokeSingleCat(deps, {
        catId: 'codex',
        service,
        prompt: 'test',
        userId: 'user1',
        threadId: 'thread-f24-total-source',
        isLastCat: true,
      }),
    );

    const healthInfos = msgs.filter((m) => {
      if (m.type !== 'system_info') return false;
      try {
        return JSON.parse(m.content).type === 'context_health';
      } catch {
        return false;
      }
    });

    assert.equal(healthInfos.length, 0, 'a trustworthy denominator cannot repair a non-authoritative numerator');
  });

  it('resume failure classification: maps missing session / cli exit / auth / invalid thinking signature / unknown', async () => {
    const { classifyResumeFailure } = await import('../dist/domains/cats/services/agents/invocation/invoke-helpers.js');

    assert.equal(classifyResumeFailure('No conversation found with session ID: stale-123'), 'missing_session');
    assert.equal(
      classifyResumeFailure('no rollout found for session 019d3eca-9b77-7860-9e3f-1d4bb1815c5e'),
      'missing_session',
    );
    // End-to-end: formatted error from CodexAgentService with [missing_rollout] tag must classify as missing_session
    // This is the ACTUAL message invoke-single-cat receives after formatCliExitError propagates reasonCode
    const taggedMsg = 'Codex CLI: CLI 异常退出 (code: 1, signal: none) [missing_rollout]';
    assert.equal(classifyResumeFailure(taggedMsg), 'missing_session');
    // Priority: isMissingClaudeSessionError must win over isTransientCliExitCode1 for tagged messages
    const { isMissingClaudeSessionError, isTransientCliExitCode1 } = await import(
      '../dist/domains/cats/services/agents/invocation/invoke-helpers.js'
    );
    assert.equal(isMissingClaudeSessionError(taggedMsg), true, 'tagged message must be recognized as missing session');
    assert.equal(isTransientCliExitCode1(taggedMsg), true, 'tagged message also matches transient pattern');
    // In invoke-single-cat, isMissingClaudeSessionError is checked FIRST (line 1376) before
    // isTransientCliExitCode1 (line 1393), so missing_session takes priority → shouldRetryWithoutSession
    assert.equal(classifyResumeFailure('Gemini CLI: CLI 异常退出 (code: 1, signal: none)'), 'cli_exit');
    assert.equal(classifyResumeFailure('Gemini CLI: CLI 异常退出 (code: null, signal: SIGTERM)'), 'cli_exit');
    assert.equal(classifyResumeFailure('authentication failed: login required'), 'auth');
    assert.equal(
      classifyResumeFailure(
        'API Error: 400 {"type":"error","error":{"type":"invalid_request_error","message":"messages.1.content.0: Invalid `signature` in `thinking` block"}}',
      ),
      'invalid_thinking_signature',
    );
    // Kimi: generic -32603 must NOT be classified as missing_session (PR #1058 P1-3)
    assert.equal(classifyResumeFailure('prompt_failure: ACP error -32603: Internal error'), null);
    // Only -32603 with bootstrap CWD/FileNotFoundError evidence → missing_session
    assert.equal(
      classifyResumeFailure('ACP error -32603: Internal error: FileNotFoundError: [Errno 2] No such file or directory'),
      'missing_session',
    );
    assert.equal(classifyResumeFailure('ACP error -32603: os.getcwd() failed'), 'missing_session');
    assert.equal(classifyResumeFailure('session was interrupted'), 'missing_session');
    assert.equal(classifyResumeFailure('already interrupted'), 'missing_session');
    assert.equal(classifyResumeFailure('session-interrupted'), 'missing_session');
    assert.equal(classifyResumeFailure('session terminated'), 'missing_session');
    assert.equal(classifyResumeFailure('keyboard interrupt'), null);
    assert.equal(classifyResumeFailure('process was interrupted by user'), null);
    assert.equal(classifyResumeFailure('interrupted system call'), null);
    assert.equal(classifyResumeFailure('upstream timeout'), null);
  });

  it('isTransientCliExitCode1: context-overflow messages must NOT be treated as transient (bug: Codex duplicate user turn in rollout)', async () => {
    const { isTransientCliExitCode1 } = await import(
      '../dist/domains/cats/services/agents/invocation/invoke-helpers.js'
    );

    // Real shape emitted by CodexAgentService.withRecentDiagnostics when session is context-full
    const contextOverflowMsg =
      "Codex CLI: CLI 异常退出 (code: 1, signal: none)\n最近流错误:\n- Codex ran out of room in the model's context window. Start a new thread or clear earlier history before retrying.";
    assert.equal(
      isTransientCliExitCode1(contextOverflowMsg),
      false,
      'context-window overflow is not recoverable — retrying writes a duplicate user turn into the rollout',
    );

    // Variant without the Chinese prefix (defensive matching on keyword only)
    const altMsg = 'CLI 异常退出 (code: 1, signal: none)\ncontext window exceeded';
    assert.equal(isTransientCliExitCode1(altMsg), false, 'context window phrase also non-transient');

    // Regression guard: bare transient exit with no overflow marker still retries
    assert.equal(
      isTransientCliExitCode1('Codex CLI: CLI 异常退出 (code: 1, signal: none)'),
      true,
      'vanilla transient exit without overflow marker must still be retryable',
    );
  });

  it('isTransientCliExitCode1: argv/CLI-version incompatibility must NOT be retried (deterministic)', async () => {
    const { isTransientCliExitCode1 } = await import(
      '../dist/domains/cats/services/agents/invocation/invoke-helpers.js'
    );

    // Real shape after formatCliExitError appends the classified reasonCode.
    // Witnessed 76x in runtime logs 2026-08-06..08-10 (48x "unknown option
    // '--agent-file'" + 28x "Cannot combine --agent/--agent-file with
    // --session/--continue") — every one of them retried once for nothing,
    // which is where the user-visible "未识别的 CLI 错误 ×2" came from.
    const argvMsg = 'Kimi CLI: CLI 异常退出 (code: 1, signal: none) [incompatible_cli_arguments]';
    assert.equal(
      isTransientCliExitCode1(argvMsg),
      false,
      'a CLI that rejected our argv rejects the identical argv again — retrying only doubles the failure',
    );

    // Regression guard: vanilla transient exit still retries
    assert.equal(
      isTransientCliExitCode1('Kimi CLI: CLI 异常退出 (code: 1, signal: none)'),
      true,
      'untagged transient exit must stay retryable',
    );
  });

  it('session self-heal: retries once without --resume when Claude reports missing conversation', async () => {
    let invokeCount = 0;
    const sessionDeletes = [];
    const sessionStores = [];
    const optionsSeen = [];
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke(_prompt, options) {
        optionsSeen.push(options);
        invokeCount++;
        if (invokeCount === 1) {
          yield {
            type: 'error',
            catId: 'opus',
            error: 'No conversation found with session ID: bad-sess',
            timestamp: Date.now(),
          };
          yield { type: 'done', catId: 'opus', timestamp: Date.now() };
          return;
        }
        yield { type: 'session_init', catId: 'opus', sessionId: 'new-sess', timestamp: Date.now() };
        yield { type: 'text', catId: 'opus', content: 'recovered', timestamp: Date.now() };
        yield { type: 'done', catId: 'opus', timestamp: Date.now() };
      },
    };

    const deps = makeDeps();
    deps.sessionManager = {
      get: async () => 'bad-sess',
      store: async (_u, _c, _t, sid) => {
        sessionStores.push(sid);
      },
      delete: async (u, c, t) => {
        sessionDeletes.push(`${u}:${c}:${t}`);
      },
    };

    const msgs = await collect(
      invokeSingleCat(deps, {
        catId: 'opus',
        service,
        prompt: 'test',
        userId: 'user-retry',
        threadId: 'thread-retry',
        isLastCat: true,
      }),
    );

    assert.equal(invokeCount, 2, 'should re-invoke service once after stale session error');
    assert.equal(optionsSeen[0].sessionId, 'bad-sess', 'first attempt should include stored session');
    assert.equal(optionsSeen[1].sessionId, undefined, 'retry attempt should drop --resume session');
    assert.deepEqual(sessionDeletes, ['user-retry:opus:thread-retry'], 'should delete stale session before retry');
    assert.ok(
      msgs.some((m) => m.type === 'text' && m.content === 'recovered'),
      'should recover and stream retry result',
    );
    assert.ok(
      msgs.some((m) => m.type === 'session_init' && m.sessionId === 'new-sess'),
      'should accept new session',
    );
    assert.equal(
      msgs.some((m) => m.type === 'error' && String(m.error).includes('No conversation found')),
      false,
      'stale-session bootstrap error should be suppressed when retry succeeds',
    );
    assert.ok(sessionStores.includes('new-sess'), 'new session should be stored after recovery');
  });

  for (const failure of [undefined, 'create', 'record'])
    it(`F325 replaces a changed Native binding with durable request ownership (${failure ?? 'success'})`, async () => {
      const { SessionChainStore } = await import('../dist/domains/cats/services/stores/ports/SessionChainStore.js');
      const { SessionSealer } = await import('../dist/domains/cats/services/session/SessionSealer.js');
      const { TranscriptWriter } = await import('../dist/domains/cats/services/session/TranscriptWriter.js');
      const { MessageStore } = await import('../dist/domains/cats/services/stores/ports/MessageStore.js');
      const base = join(testGlobalConfigRoot, 'native-binding-change');
      await mkdir(join(base, 'workspace'), { recursive: true });
      const workspace = await realpath(join(base, 'workspace'));
      const dataDir = join(base, 'transcripts');
      const writer = new TranscriptWriter({ dataDir });
      const chain = new SessionChainStore();
      const old = await chain.create({ catId: 'gemini38', threadId: 'native-binding-change', userId: 'owner' });
      const priorBinding = {
        v: 1,
        carrier: 'agy_stream_json',
        model: 'gemini-3.8-flash-high',
        profileHome: join(base, 'profiles', 'gemini38'),
        workspaceRoot: workspace,
        l0Hash: '0'.repeat(64),
        permissionMode: 'request-review',
        agentName: 'prior-native-agent',
        cliSessionId: 'old-native-session',
      };
      await chain.update(old.id, { cliSessionId: 'old-native-session', nativeSessionBinding: priorBinding });
      const oldInfo = { sessionId: old.id, threadId: old.threadId, catId: old.catId, seq: old.seq };
      await writer.appendDurableEvent(
        oldInfo,
        { type: 'text', content: 'PRESERVED-THREAD-HISTORY' },
        'prior-invocation',
      );
      const oldDirectory = join(dataDir, 'threads', old.threadId, old.catId, 'sessions', old.id);
      const messageStore = new MessageStore();
      const input = await messageStore.append({
        userId: 'owner',
        threadId: old.threadId,
        from: { kind: 'user', userId: 'owner' },
        content: 'LATEST-MESSAGE-ONLY',
        mentions: ['gemini38'],
        timestamp: Date.now(),
      });
      const getOrCreateActive = chain.getOrCreateActive.bind(chain);
      chain.getOrCreateActive = (request) => {
        if (failure === 'create' && chain.get(old.id).status === 'sealed') {
          throw new Error('native_replacement_store_offline');
        }
        return getOrCreateActive(request);
      };
      const appendDurableEvent = writer.appendDurableEvent.bind(writer);
      writer.appendDurableEvent = async (session, event, invocationId) => {
        if (failure === 'record' && event.type === 'request_generation_assembled') {
          throw new Error('native_replacement_transcript_unavailable');
        }
        return appendDurableEvent(session, event, invocationId);
      };
      let sessionId = 'old-native-session';
      const calls = [];
      const launches = [];
      const writes = [];
      const service = {
        injectsL0Natively: () => true,
        l0CompilerFn: dummyL0CompilerFn,
        retryPolicy: { nativeResumeMismatchCode: 'AGY_NATIVE_RESUME_MISMATCH' },
        contextCapability: () => ({
          provider: 'google',
          carrier: 'agy_stream_json',
          reportsRuntimeWindow: false,
          authoritativeUsage: true,
          usageTelemetry: 'available',
          nativeWindowControl: false,
          nativeCompressionControl: true,
          observesCompression: true,
          reason: 'native identity recovery fixture',
        }),
        freshnessCarrierCapability: () => ({
          provider: 'google',
          carrier: 'agy_stream_json',
          deliverySemantics: 'unsupported',
          activeInvocationGuidance: 'unsupported',
        }),
        async *invokeWithContinuityPreflight(preflight, options) {
          calls.push({ sessionId: options.sessionId });
          if (options.sessionId) {
            yield {
              type: 'error',
              catId: old.catId,
              errorCode: 'AGY_NATIVE_RESUME_MISMATCH',
              error: 'Native identity changed',
              timestamp: Date.now(),
            };
            yield { type: 'done', catId: old.catId, errorCode: 'AGY_NATIVE_RESUME_MISMATCH', timestamp: Date.now() };
            return;
          }
          launches.push(options.hostSessionId);
          assert.equal(chain.get(old.id).status, 'sealed', 'history seals before the replacement provider starts');
          const runtimeSessionId = 'new-native-session';
          const { prompt } = await preflight.settle({ evidence: { kind: 'started', runtimeSessionId } });
          await options.beforeProviderLaunch({
            v: 1,
            message: { body: prompt },
            nativeInstructions: [{ body: 'CURRENT-NATIVE-L0', injectionDecision: 'native_agent_file_compiled' }],
            runtime: { provider: 'google', carrier: 'antigravity_cli', protocol: 'stream-json' },
            tools: { finalSurface: 'unknown' },
            providerNativeVisibility: 'unknown',
          });
          const active = chain.getActive(old.catId, old.threadId, 'owner');
          assert.ok(active.appliedPolicy?.revision, 'replacement policy exists before body submission');
          const persisted = readFileSync(
            join(dataDir, 'threads', old.threadId, old.catId, 'sessions', active.id, 'events.live.jsonl'),
            'utf8',
          )
            .trim()
            .split('\n')
            .map(JSON.parse);
          assert.equal(
            persisted.filter((entry) => entry.event.type === 'request_generation_assembled').length,
            1,
            'the replacement request is durable before its body is submitted',
          );
          writes.push(prompt);
          yield { type: 'session_init', catId: old.catId, sessionId: runtimeSessionId, timestamp: Date.now() };
          yield {
            type: 'text',
            catId: old.catId,
            content: 'Continued with preserved history.',
            timestamp: Date.now(),
          };
          yield { type: 'done', catId: old.catId, timestamp: Date.now() };
        },
      };
      const messages = await collect(
        invokeSingleCat(
          {
            ...makeDeps(),
            messageStore,
            transcriptWriter: writer,
            sessionChainStore: chain,
            sessionSealer: new SessionSealer(chain, writer),
            sessionManager: {
              get: async () => sessionId,
              delete: async () => {
                sessionId = undefined;
              },
              store: async (_u, _c, _t, id) => {
                sessionId = id;
              },
              resolveWorkingDirectory: () => workspace,
            },
            threadStore: {
              get: async () => ({ projectPath: workspace, createdBy: 'owner' }),
              updateParticipantActivity: async () => {},
            },
          },
          {
            catId: 'gemini38',
            service,
            prompt: input.content,
            promptMessageIds: [input.id],
            userId: 'owner',
            threadId: 'native-binding-change',
            isLastCat: true,
            rebuildPromptAfterSessionSeal: async () => {
              const history = (await readFile(join(oldDirectory, 'events.jsonl'), 'utf8'))
                .trim()
                .split('\n')
                .map(JSON.parse);
              return `${history[0].event.content}\n${(await messageStore.getById(input.id)).content}`;
            },
          },
        ),
      );
      assert.equal(
        calls[0]?.sessionId,
        'old-native-session',
        JSON.stringify(messages.filter((m) => m.type === 'error')),
      );
      assert.equal((await chain.get(old.id)).sealReason, 'native_binding_changed');
      assert.equal((await chain.get(old.id)).status, 'sealed');
      assert.equal((await chain.getChain(old.catId, old.threadId, 'owner')).length, failure === 'create' ? 1 : 2);
      assert.equal(
        (await chain.get(old.id)).cliSessionId,
        'old-native-session',
        'sealed native identity is not rebound',
      );
      assert.deepEqual((await chain.get(old.id)).nativeSessionBinding, priorBinding);
      assert.deepEqual(
        await messageStore.getById(input.id),
        input,
        'failure or success cannot consume the user message',
      );
      const archived = (await readFile(join(oldDirectory, 'events.jsonl'), 'utf8')).trim().split('\n').map(JSON.parse);
      assert.equal(archived[0].event.content, 'PRESERVED-THREAD-HISTORY');
      assert.equal(
        archived.some((entry) => entry.event.type === 'request_generation_assembled'),
        false,
      );
      if (failure) {
        assert.equal(writes.length, 0, 'failed replacement never submits the user body');
        assert.equal(launches.length, failure === 'create' ? 0 : 1);
        const expected =
          failure === 'create' ? 'native_replacement_store_offline' : 'native_replacement_transcript_unavailable';
        assert.ok(
          messages.some((m) => m.type === 'error' && m.error.includes(expected)),
          JSON.stringify(messages),
        );
        assert.equal(
          messages.some((m) => m.type === 'text'),
          false,
        );
        return;
      }
      assert.equal(messages.find((m) => m.type === 'error')?.error, undefined);
      assert.equal(calls.length, 2, JSON.stringify(messages.filter((m) => m.type === 'error')));
      assert.equal(calls[1].sessionId, undefined);
      assert.equal(launches.length, 1, 'mismatched resume is refused before spawn; only its replacement launches');
      assert.equal(writes.length, 1);
      assert.match(writes[0], /PRESERVED-THREAD-HISTORY/);
      assert.match(writes[0], /LATEST-MESSAGE-ONLY/);
      const notice = messages.find((m) => m.type === 'system_info' && m.content?.includes('native_binding_changed'));
      assert.equal(JSON.parse(notice.content).type, 'session_seal_requested');
      assert.equal(messages.filter((m) => m.type === 'error').length, 0);
      const active = await chain.getActive('gemini38', 'native-binding-change', 'owner');
      assert.notEqual(active.id, old.id);
      assert.equal(active.seq, old.seq + 1);
      assert.equal(active.cliSessionId, 'new-native-session');
      assert.ok(active.appliedPolicy?.revision, 'the replacement owns the invocation policy before recording');
      assert.equal(active.compressionCount, 0);
      const newInfo = { sessionId: active.id, threadId: active.threadId, catId: active.catId, seq: active.seq };
      const events = await writer.readActiveEvents(newInfo);
      const assembled = events.filter((entry) => entry.event.type === 'request_generation_assembled');
      assert.equal(assembled.length, 1);
      assert.equal(assembled[0].event.envelope.sessionId, active.id);
      assert.ok(
        assembled[0].event.envelope.channels.some((channel) =>
          channel.sourceRefs?.some((ref) => ref.ref.includes(input.id)),
        ),
      );
      assert.equal(
        messages.filter((m) => m.type === 'text' && m.content === 'Continued with preserved history.').length,
        1,
      );
      await writer.flush(newInfo);
    });

  it('F325 refuses Native replacement without history or after visible provider output', async () => {
    const { SessionChainStore } = await import('../dist/domains/cats/services/stores/ports/SessionChainStore.js');
    const { SessionSealer } = await import('../dist/domains/cats/services/session/SessionSealer.js');
    for (const partial of [false, true]) {
      const chain = new SessionChainStore();
      const old = await chain.create({ catId: 'gemini38', threadId: 'native-no-replay', userId: 'owner' });
      await chain.update(old.id, { cliSessionId: 'old-native-session' });
      let calls = 0;
      const service = {
        injectsL0Natively: () => true,
        l0CompilerFn: dummyL0CompilerFn,
        contextCapability: () => ({
          provider: 'google',
          carrier: 'agy_stream_json',
          reportsRuntimeWindow: false,
          authoritativeUsage: true,
          usageTelemetry: 'available',
          nativeWindowControl: false,
          nativeCompressionControl: true,
          observesCompression: true,
          reason: 'synthetic native continuity carrier',
        }),
        retryPolicy: { nativeResumeMismatchCode: 'AGY_NATIVE_RESUME_MISMATCH' },
        async *invokeWithContinuityPreflight(preflight) {
          calls++;
          if (partial) {
            await preflight.settle({
              evidence: {
                kind: 'resumed',
                requestedRuntimeSessionId: 'old-native-session',
                runtimeSessionId: 'old-native-session',
              },
            });
            yield { type: 'text', catId: 'gemini38', content: 'Already delivered.', timestamp: Date.now() };
          }
          yield {
            type: 'error',
            catId: 'gemini38',
            errorCode: 'AGY_NATIVE_RESUME_MISMATCH',
            error: 'Native L0 binding changed',
            timestamp: Date.now(),
          };
          yield { type: 'done', catId: 'gemini38', errorCode: 'AGY_NATIVE_RESUME_MISMATCH', timestamp: Date.now() };
        },
      };
      const deps = makeDeps();
      deps.sessionManager.get = async () => 'old-native-session';
      deps.sessionManager.resolveWorkingDirectory = () => process.cwd();
      const messages = await collect(
        invokeSingleCat(
          {
            ...deps,
            sessionChainStore: chain,
            sessionSealer: new SessionSealer(chain),
            threadStore: {
              get: async () => ({ projectPath: process.cwd(), createdBy: 'owner' }),
              updateParticipantActivity: async () => {},
            },
          },
          {
            catId: 'gemini38',
            service,
            prompt: 'Latest message',
            userId: 'owner',
            threadId: 'native-no-replay',
            isLastCat: true,
            ...(partial ? { rebuildPromptAfterSessionSeal: async () => 'Recovered history' } : {}),
          },
        ),
      );
      assert.equal(calls, 1);
      assert.equal((await chain.get(old.id)).status, 'active');
      assert.ok(messages.some((m) => m.type === 'error' && m.errorCode === 'AGY_NATIVE_RESUME_MISMATCH'));
    }
  });

  // #1186: Active-lease guard regression — proves invoke-single-cat.ts:3368-3369
  // calls .return() on the first service iterator (releasing the ACP lease) BEFORE
  // starting the second service.invoke() (which acquires a new lease).
  // Without this, constrained pools hit "Pool at capacity" on the retry.
  it('#1186: self-heal releases first lease before retry acquire (active-lease guard)', async () => {
    let invokeCount = 0;
    const timeline = [];
    let activeLease = false;

    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke(_prompt, _options) {
        invokeCount++;
        const label = invokeCount === 1 ? 'first' : 'second';

        // Simulate constrained pool: reject if a lease is already active
        if (activeLease) {
          throw new Error('Pool at capacity — all processes have active leases');
        }
        activeLease = true;
        timeline.push(`acquire:${label}`);

        try {
          if (label === 'first') {
            // First attempt: yield missing-session error + done
            yield {
              type: 'error',
              catId: 'opus',
              error: 'No conversation found with session ID: lease-sess',
              timestamp: Date.now(),
            };
            yield { type: 'done', catId: 'opus', timestamp: Date.now() };
            return;
          }
          // Second attempt: succeed
          yield { type: 'session_init', catId: 'opus', sessionId: 'fresh-sess', timestamp: Date.now() };
          yield { type: 'text', catId: 'opus', content: 'recovered', timestamp: Date.now() };
          yield { type: 'done', catId: 'opus', timestamp: Date.now() };
        } finally {
          // Release lease in finally — mirrors AcpAgentService.invoke() line 630
          activeLease = false;
          timeline.push(`release:${label}`);
        }
      },
    };

    const deps = makeDeps();
    deps.sessionManager = {
      get: async () => 'lease-sess',
      store: async () => {},
      delete: async () => {},
    };

    const msgs = await collect(
      invokeSingleCat(deps, {
        catId: 'opus',
        service,
        prompt: 'test',
        userId: 'user-lease',
        threadId: 'thread-lease',
        isLastCat: true,
      }),
    );

    // Self-heal should succeed
    assert.equal(invokeCount, 2, 'should invoke service twice (initial + retry)');
    assert.ok(
      msgs.some((m) => m.type === 'text' && m.content === 'recovered'),
      'retry should produce recovered content',
    );

    // Ordering: release:first MUST precede acquire:second
    // This protects invoke-single-cat.ts:3368-3369 (await serviceIter.return())
    const releaseFirstIdx = timeline.indexOf('release:first');
    const acquireSecondIdx = timeline.indexOf('acquire:second');
    assert.ok(releaseFirstIdx >= 0, 'first lease must be released');
    assert.ok(acquireSecondIdx >= 0, 'second lease must be acquired');
    assert.ok(
      releaseFirstIdx < acquireSecondIdx,
      `release:first (${releaseFirstIdx}) must precede acquire:second (${acquireSecondIdx}). Timeline: ${timeline.join(' → ')}`,
    );
  });

  it('F118 P2-fix: self-heal retry clears cliSessionId from baseOptions', async () => {
    const optionsSeen = [];
    let invokeCount = 0;
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke(_prompt, options) {
        optionsSeen.push({ ...options });
        invokeCount++;
        if (invokeCount === 1) {
          yield {
            type: 'error',
            catId: 'opus',
            error: 'No conversation found with session ID: stale-sess',
            timestamp: Date.now(),
          };
          yield { type: 'done', catId: 'opus', timestamp: Date.now() };
          return;
        }
        yield { type: 'text', catId: 'opus', content: 'ok', timestamp: Date.now() };
        yield { type: 'done', catId: 'opus', timestamp: Date.now() };
      },
    };

    const deps = makeDeps();
    deps.sessionManager = {
      get: async () => 'stale-sess',
      store: async () => {},
      delete: async () => {},
    };

    await collect(
      invokeSingleCat(deps, {
        catId: 'opus',
        service,
        prompt: 'test',
        userId: 'u1',
        threadId: 't-p2-fix',
        isLastCat: true,
      }),
    );

    assert.equal(invokeCount, 2);
    // First attempt should carry cliSessionId
    assert.equal(optionsSeen[0].cliSessionId, 'stale-sess', 'first attempt should have cliSessionId');
    // Retry after self-heal should NOT carry stale cliSessionId
    assert.equal(optionsSeen[1].cliSessionId, undefined, 'retry should clear cliSessionId');
  });

  it('clowder-ai#1038: opencode "Session not found" (in cliDiagnostics) self-heals to fresh session', async () => {
    // opencode's stale-session signal surfaces in metadata.cliDiagnostics.reasonCode, NOT in
    // msg.error (which is the generic exit-1 string with a [session_not_found] suffix). Without
    // the reasonCode route, isMissingClaudeSessionError(msg.error) misses it and the error would
    // fall into transient retry (Path B), re-running the same stale --session forever.
    let invokeCount = 0;
    const sessionDeletes = [];
    const optionsSeen = [];
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke(_prompt, options) {
        optionsSeen.push({ ...options });
        invokeCount++;
        if (invokeCount === 1) {
          yield {
            type: 'error',
            catId: 'opus',
            error: 'opencode CLI: CLI 异常退出 (code: 1, signal: none) [session_not_found]',
            metadata: {
              cliDiagnostics: {
                reasonCode: 'session_not_found',
                publicSummary: 'CLI session 找不到',
                publicHint: '已自动新建会话重试本轮',
                debugRef: { command: 'opencode', exitCode: 1, signal: null },
              },
            },
            timestamp: Date.now(),
          };
          yield { type: 'done', catId: 'opus', timestamp: Date.now() };
          return;
        }
        yield { type: 'session_init', catId: 'opus', sessionId: 'new-sess', timestamp: Date.now() };
        yield { type: 'text', catId: 'opus', content: 'recovered', timestamp: Date.now() };
        yield { type: 'done', catId: 'opus', timestamp: Date.now() };
      },
    };

    const deps = makeDeps();
    deps.sessionManager = {
      get: async () => 'stale-sess',
      store: async () => {},
      delete: async (u, c, t) => {
        sessionDeletes.push(`${u}:${c}:${t}`);
      },
    };

    const msgs = await collect(
      invokeSingleCat(deps, {
        catId: 'opus',
        service,
        prompt: 'test',
        userId: 'user-1038',
        threadId: 'thread-1038',
        isLastCat: true,
      }),
    );

    assert.equal(invokeCount, 2, 'should re-invoke once after stale-session diagnostic');
    assert.equal(optionsSeen[0].sessionId, 'stale-sess', 'first attempt should resume stale session');
    assert.equal(optionsSeen[1].sessionId, undefined, 'retry should drop --session (fresh)');
    assert.equal(optionsSeen[0].cliSessionId, 'stale-sess', 'first attempt carries cliSessionId');
    assert.equal(optionsSeen[1].cliSessionId, undefined, 'retry clears cliSessionId');
    assert.deepEqual(sessionDeletes, ['user-1038:opus:thread-1038'], 'should delete stale session before retry');
    assert.ok(
      msgs.some((m) => m.type === 'text' && m.content === 'recovered'),
      'should recover and stream retry result',
    );
    assert.equal(
      msgs.some((m) => m.type === 'error' && m.metadata?.cliDiagnostics?.reasonCode === 'session_not_found'),
      false,
      'stale-session error should be suppressed when retry succeeds',
    );
  });

  // F296 B4 (kimi review P2): the identity belongs to exactly ONE channel.
  // When a carrier has a target continuity handshake, the self-heal retry
  // rebuilds the prompt with injectSystemPrompt=true, so the identity is
  // already inside the bytes. Also putting it on the options channel makes the
  // provider prepend it a second time. This predates B4 (it already affected
  // codex/exec_json) but B4 widens the set of carriers that reach it.
  // Sol review #7: the P2-3 fix (preflight carriers must not eagerly rebuild a
  // generation on the retry paths) shipped without a regression test. Reverting
  // it would advance the epoch twice for one retry, leave an ownerless
  // reservation and double-count metrics — with nothing going red.
  // Sol review #5: with a preflight carrier the prompt message ids only exist
  // once `settle` has run, long after baseOptions was built — so the recovery
  // anchor used to be omitted entirely and app_server model-capacity recovery
  // could never resume the exact invocation.
  it('F296 #5: a preflight carrier still receives an exact recovery anchor', async () => {
    let anchorAtSettle;
    let anchorAtOutput;
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      contextCapability: () => ({
        provider: 'openai',
        carrier: 'app_server',
        reportsRuntimeWindow: false,
        authoritativeUsage: false,
        usageTelemetry: 'unavailable',
        nativeWindowControl: false,
        nativeCompressionControl: false,
        observesCompression: true,
        reason: 'test',
      }),
      async *invoke() {
        throw new Error('preflight carrier must not fall back to invoke()');
      },
      async *invokeWithContinuityPreflight(preflight, options) {
        anchorAtSettle = options?.recoveryAnchor;
        await preflight.settle({ evidence: { kind: 'started', runtimeSessionId: 'rt-1' } });
        // Read again after settle: this is when a capacity retry would look.
        anchorAtOutput = {
          threadId: options?.recoveryAnchor?.threadId,
          invocationId: options?.recoveryAnchor?.invocationId,
          promptMessageIds: [...(options?.recoveryAnchor?.promptMessageIds ?? [])],
        };
        yield { type: 'text', catId: 'opus', content: 'ok', timestamp: Date.now() };
        yield { type: 'done', catId: 'opus', timestamp: Date.now() };
      },
    };

    const deps = makeDeps();
    await collect(
      invokeSingleCat(deps, {
        catId: 'opus',
        service,
        prompt: 'test',
        userId: 'u1',
        threadId: 'thread-preflight-anchor',
        isLastCat: true,
        contextPromptFactory: async () => ({
          prompt: 'projected',
          promptMessageIds: ['msg-a', 'msg-b'],
        }),
      }),
    );

    assert.ok(anchorAtSettle, 'a preflight carrier must be given an anchor even before settle');
    assert.equal(anchorAtOutput.threadId, 'thread-preflight-anchor');
    assert.ok(anchorAtOutput.invocationId, 'the anchor carries the invocation id');
    assert.deepEqual(
      anchorAtOutput.promptMessageIds,
      ['msg-a', 'msg-b'],
      'and after settle it holds the ids of the generation that was actually built',
    );
  });

  it('F296 P2-3: a preflight retry builds exactly one generation, not two', async () => {
    let resolveCalls = 0;
    let factoryCalls = 0;
    let settleCalls = 0;
    const owner = new ContextEpochOwner(new InMemoryContextEpochStore());
    const countingOwner = {
      resolve: (input) => {
        resolveCalls += 1;
        return owner.resolve(input);
      },
      observeCompaction: (input) => owner.observeCompaction(input),
      confirmColdConsumed: (input) => owner.confirmColdConsumed(input),
    };

    let invokeCount = 0;
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      contextCapability: () => ({
        provider: 'openai',
        carrier: 'app_server',
        reportsRuntimeWindow: false,
        authoritativeUsage: false,
        usageTelemetry: 'unavailable',
        nativeWindowControl: false,
        nativeCompressionControl: false,
        observesCompression: true,
        reason: 'test',
      }),
      async *invoke() {
        throw new Error('preflight carrier must not fall back to invoke()');
      },
      async *invokeWithContinuityPreflight(preflight) {
        invokeCount += 1;
        settleCalls += 1;
        await preflight.settle({ evidence: { kind: 'started', runtimeSessionId: `rt-${invokeCount}` } });
        if (invokeCount === 1) {
          yield {
            type: 'error',
            catId: 'opus',
            error: 'No conversation found with session ID: stale-sess',
            timestamp: Date.now(),
          };
          yield { type: 'done', catId: 'opus', timestamp: Date.now() };
          return;
        }
        yield { type: 'text', catId: 'opus', content: 'recovered', timestamp: Date.now() };
        yield { type: 'done', catId: 'opus', timestamp: Date.now() };
      },
    };

    const deps = makeDeps();
    deps.contextEpochOwner = countingOwner;
    deps.sessionManager = { get: async () => 'stale-sess', store: async () => {}, delete: async () => {} };

    await collect(
      invokeSingleCat(deps, {
        catId: 'opus',
        service,
        prompt: 'test',
        userId: 'u1',
        threadId: 'thread-preflight-retry',
        isLastCat: true,
        contextPromptFactory: async () => {
          factoryCalls += 1;
          return { prompt: 'projected', promptMessageIds: [] };
        },
      }),
    );

    assert.equal(invokeCount, 2, 'the retry happened');
    assert.equal(settleCalls, 2, 'one settle per attempt');
    assert.equal(
      resolveCalls,
      settleCalls,
      `a preflight carrier must resolve the epoch exactly once per attempt — got ${resolveCalls} resolves ` +
        `for ${settleCalls} settles, so the retry path rebuilt a generation eagerly`,
    );
    assert.equal(
      factoryCalls,
      settleCalls,
      'and the context prompt factory must run exactly once per attempt for the same reason',
    );
  });

  it('F296 P2: self-heal retry does not double-inject identity when the prompt already carries it', async () => {
    const optionsSeen = [];
    const promptsSeen = [];
    let invokeCount = 0;
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      contextCapability: () => ({
        provider: 'openai',
        carrier: 'exec_json',
        reportsRuntimeWindow: true,
        authoritativeUsage: true,
        usageTelemetry: 'available',
        nativeWindowControl: true,
        nativeCompressionControl: true,
        observesCompression: true,
        reason: 'test',
      }),
      async *invoke(prompt, options) {
        optionsSeen.push({ ...options });
        promptsSeen.push(prompt);
        invokeCount++;
        if (invokeCount === 1) {
          yield {
            type: 'error',
            catId: 'opus',
            error: 'No conversation found with session ID: stale-sess',
            timestamp: Date.now(),
          };
          yield { type: 'done', catId: 'opus', timestamp: Date.now() };
          return;
        }
        yield { type: 'session_init', catId: 'opus', sessionId: 'fresh-sess', timestamp: Date.now() };
        yield { type: 'text', catId: 'opus', content: 'recovered', timestamp: Date.now() };
        yield { type: 'done', catId: 'opus', timestamp: Date.now() };
      },
    };

    const deps = makeDeps();
    deps.sessionManager = { get: async () => 'stale-sess', store: async () => {}, delete: async () => {} };

    await collect(
      invokeSingleCat(deps, {
        catId: 'opus',
        service,
        prompt: 'test',
        systemPrompt: 'IDENTITY-MARKER',
        userId: 'u1',
        threadId: 'thread-selfheal-no-double',
        isLastCat: true,
        contextPromptFactory: async () => ({ prompt: 'rebuilt prompt', promptMessageIds: [] }),
      }),
    );

    assert.equal(invokeCount, 2, 'should retry once');
    const retryPrompt = promptsSeen[1];
    const retryOptions = optionsSeen[1];
    const inPrompt = retryPrompt.includes('IDENTITY-MARKER');
    const inOptions = retryOptions.systemPrompt === 'IDENTITY-MARKER';
    assert.ok(inPrompt || inOptions, 'the identity must reach the retry through one channel');
    assert.ok(
      !(inPrompt && inOptions),
      'identity must not ride BOTH the prompt bytes and the options channel — the provider would prepend it twice',
    );
  });

  it('F-BLOAT cloud P1: self-heal retry re-injects systemPrompt when session drops', async () => {
    const optionsSeen = [];
    let invokeCount = 0;
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke(_prompt, options) {
        optionsSeen.push({ ...options });
        invokeCount++;
        if (invokeCount === 1) {
          yield {
            type: 'error',
            catId: 'opus',
            error: 'No conversation found with session ID: stale-sess',
            timestamp: Date.now(),
          };
          yield { type: 'done', catId: 'opus', timestamp: Date.now() };
          return;
        }
        yield { type: 'session_init', catId: 'opus', sessionId: 'fresh-sess', timestamp: Date.now() };
        yield { type: 'text', catId: 'opus', content: 'recovered', timestamp: Date.now() };
        yield { type: 'done', catId: 'opus', timestamp: Date.now() };
      },
    };

    const deps = makeDeps();
    deps.sessionManager = {
      get: async () => 'stale-sess',
      store: async () => {},
      delete: async () => {},
    };

    await collect(
      invokeSingleCat(deps, {
        catId: 'opus',
        service,
        prompt: 'test',
        systemPrompt: 'You are a helpful cat',
        userId: 'u1',
        threadId: 'thread-selfheal-prompt',
        isLastCat: true,
      }),
    );

    assert.equal(invokeCount, 2, 'should retry once');
    // First attempt: resume → systemPrompt skipped (canSkipOnResume + isResume)
    assert.equal(optionsSeen[0].sessionId, 'stale-sess', 'first attempt is resume');
    assert.equal(optionsSeen[0].systemPrompt, undefined, 'first attempt (resume) skips systemPrompt');
    // Second attempt: session dropped → fresh start → systemPrompt MUST be present
    assert.equal(optionsSeen[1].sessionId, undefined, 'retry drops session');
    assert.equal(
      optionsSeen[1].systemPrompt,
      'You are a helpful cat',
      'F-BLOAT cloud P1: self-heal retry must re-inject systemPrompt',
    );
  });

  it('self-heal fresh retry preserves continuity capsule when retry triggers threshold seal', async () => {
    const { buildCapsuleFromRouteState } = await import(
      '../dist/domains/cats/services/agents/invocation/CollaborationContinuityCapsule.js'
    );
    const activeRecord = {
      id: 'sess-retry-seal',
      cliSessionId: 'stale-sess',
      catId: 'codex',
      threadId: 'thread-retry-seal',
      userId: 'user-retry-seal',
      seq: 0,
      status: 'active',
      compressionCount: 0,
    };
    let invokeCount = 0;
    const sealRequests = [];
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke() {
        invokeCount++;
        if (invokeCount === 1) {
          yield {
            type: 'error',
            catId: 'codex',
            error: 'No conversation found with session ID: stale-sess',
            timestamp: Date.now(),
          };
          yield { type: 'done', catId: 'codex', timestamp: Date.now() };
          return;
        }
        yield {
          type: 'done',
          catId: 'codex',
          timestamp: Date.now(),
          metadata: {
            provider: 'openai',
            model: 'gpt-5.5',
            usage: {
              inputTokens: 90000,
              lastTurnInputTokens: 90000,
              outputTokens: 100,
              contextWindowSize: 100000,
            },
          },
        };
      },
    };

    const deps = {
      ...makeDeps(),
      sessionManager: {
        get: async () => 'stale-sess',
        store: async () => {},
        delete: async () => {},
        resolveWorkingDirectory: () => '/tmp/test',
      },
      sessionChainStore: {
        getChain: async () => [activeRecord],
        getActive: async () => activeRecord,
        create: async () => activeRecord,
        update: async () => activeRecord,
      },
      sessionSealer: {
        requestSeal: async (input) => {
          sealRequests.push(input);
          return { accepted: true, status: 'sealing' };
        },
        finalize: async () => {},
        reconcileStuck: async () => 0,
        reconcileAllStuck: async () => 0,
      },
    };

    const msgs = await collect(
      invokeSingleCat(deps, {
        catId: 'codex',
        service,
        prompt: 'test',
        userId: 'user-retry-seal',
        threadId: 'thread-retry-seal',
        isLastCat: true,
        rebuildPromptAfterSessionSeal: async () => 'rebuilt after retry seal',
        continuityCapsule: buildCapsuleFromRouteState({
          threadId: 'thread-retry-seal',
          catId: 'codex',
          mode: 'independent',
          a2aEnabled: true,
        }),
      }),
    );

    assert.equal(invokeCount, 2, 'should retry once after stale session error');
    assert.equal(sealRequests.length, 1, 'retry attempt should still be eligible to seal');
    const sealEvent = msgs.find((m) => {
      if (m.type !== 'system_info') return false;
      try {
        return JSON.parse(m.content).type === 'session_seal_requested';
      } catch {
        return false;
      }
    });
    assert.ok(sealEvent, 'retry seal should emit session_seal_requested');
    const sealPayload = JSON.parse(sealEvent.content);
    assert.equal(sealPayload.continuityCapsule.threadId, 'thread-retry-seal');
    assert.equal(sealPayload.continuityCapsule.catId, 'codex');
    assert.equal(sealPayload.continuityCapsule.continuationReason, 'threshold_seal');
    assert.equal(sealPayload.continuityCapsule.seal.sessionId, 'sess-retry-seal');

    assert.equal(sealPayload.continuityDiagnostics.boundary, 'threshold_seal');
    assert.equal(sealPayload.continuityDiagnostics.persistedVia, 'session_seal_requested');
  });

  it('session self-heal: does not retry on non-session errors', async () => {
    let invokeCount = 0;
    const sessionDeletes = [];
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke() {
        invokeCount++;
        yield { type: 'error', catId: 'opus', error: 'upstream timeout', timestamp: Date.now() };
        yield { type: 'done', catId: 'opus', timestamp: Date.now() };
      },
    };

    const deps = makeDeps();
    deps.sessionManager = {
      get: async () => 'sess-normal',
      store: async () => {},
      delete: async () => {
        sessionDeletes.push('deleted');
      },
    };

    const msgs = await collect(
      invokeSingleCat(deps, {
        catId: 'opus',
        service,
        prompt: 'test',
        userId: 'user-no-retry',
        threadId: 'thread-no-retry',
        isLastCat: true,
      }),
    );

    assert.equal(invokeCount, 1, 'non-session errors should not trigger retry');
    assert.equal(sessionDeletes.length, 0, 'non-session errors should not clear session');
    assert.ok(msgs.some((m) => m.type === 'error' && String(m.error).includes('upstream timeout')));
  });

  async function withSanitizedOpencodeConfig(run) {
    const { loadCatConfig, toAllCatConfigs } = await import('../dist/config/cat-config-loader.js');
    const registrySnapshot = catRegistry.getAllConfigs();
    const baselineConfigs = toAllCatConfigs(loadCatConfig(join(__dirname, '..', '..', '..', 'cat-template.json')));
    const baselineOpencodeConfig = baselineConfigs.opencode;
    assert.ok(baselineOpencodeConfig, 'opencode config should exist in baseline catalog');

    const { accountRef: _ignoredAccountRef, ...sanitizedOpencodeConfig } = baselineOpencodeConfig;
    sanitizedOpencodeConfig.defaultModel = 'anthropic/claude-opus-4-6';

    catRegistry.reset();
    for (const [id, config] of Object.entries(baselineConfigs)) {
      if (id === 'opencode') {
        catRegistry.register(id, sanitizedOpencodeConfig);
      } else {
        catRegistry.register(id, config);
      }
    }

    try {
      return await run();
    } finally {
      catRegistry.reset();
      for (const [id, config] of Object.entries(registrySnapshot)) {
        catRegistry.register(id, config);
      }
    }
  }

  it('opencode self-heal: retries once without --resume when resumed session hits prompt token limit', async () => {
    await withSanitizedOpencodeConfig(async () => {
      let invokeCount = 0;
      const sessionDeletes = [];
      const optionsSeen = [];
      const service = {
        async *invoke(_prompt, options) {
          optionsSeen.push(options);
          invokeCount++;
          if (invokeCount === 1) {
            yield {
              type: 'error',
              catId: 'opencode',
              error: 'prompt token count of 128625 exceeds the limit of 128000',
              timestamp: Date.now(),
            };
            yield { type: 'done', catId: 'opencode', timestamp: Date.now() };
            return;
          }
          yield { type: 'session_init', catId: 'opencode', sessionId: 'fresh-opencode-sess', timestamp: Date.now() };
          yield { type: 'text', catId: 'opencode', content: 'recovered', timestamp: Date.now() };
          yield { type: 'done', catId: 'opencode', timestamp: Date.now() };
        },
      };

      const deps = makeDeps();
      deps.sessionManager = {
        get: async () => 'poisoned-opencode-sess',
        store: async () => {},
        delete: async (u, c, t) => {
          sessionDeletes.push(`${u}:${c}:${t}`);
        },
      };

      const msgs = await collect(
        invokeSingleCat(deps, {
          catId: 'opencode',
          service,
          prompt: 'test',
          userId: 'user-opencode-retry',
          threadId: 'thread-opencode-retry',
          isLastCat: true,
        }),
      );

      assert.equal(invokeCount, 2, 'should re-invoke service once after poisoned opencode session error');
      assert.equal(optionsSeen[0].sessionId, 'poisoned-opencode-sess', 'first attempt should include stored session');
      assert.equal(optionsSeen[1].sessionId, undefined, 'retry attempt should drop --resume session');
      assert.deepEqual(
        sessionDeletes,
        ['user-opencode-retry:opencode:thread-opencode-retry'],
        'should delete poisoned session before retry',
      );
      assert.ok(
        msgs.some((m) => m.type === 'text' && m.content === 'recovered'),
        'should recover and stream retry result',
      );
      assert.equal(
        msgs.some((m) => m.type === 'error' && String(m.error).includes('prompt token count')),
        false,
        'poisoned-session overflow error should be suppressed when retry succeeds',
      );
    });
  });

  it('opencode self-heal: does not retry prompt limit after content already streamed', async () => {
    await withSanitizedOpencodeConfig(async () => {
      let invokeCount = 0;
      const sessionDeletes = [];
      const service = {
        async *invoke() {
          invokeCount++;
          yield { type: 'text', catId: 'opencode', content: 'partial-output', timestamp: Date.now() };
          yield {
            type: 'error',
            catId: 'opencode',
            error: 'prompt token count of 128625 exceeds the limit of 128000',
            timestamp: Date.now(),
          };
          yield { type: 'done', catId: 'opencode', timestamp: Date.now() };
        },
      };

      const deps = makeDeps();
      deps.sessionManager = {
        get: async () => 'poisoned-opencode-sess',
        store: async () => {},
        delete: async (u, c, t) => {
          sessionDeletes.push(`${u}:${c}:${t}`);
        },
      };

      const msgs = await collect(
        invokeSingleCat(deps, {
          catId: 'opencode',
          service,
          prompt: 'test',
          userId: 'user-opencode-no-retry-after-output',
          threadId: 'thread-opencode-no-retry-after-output',
          isLastCat: true,
        }),
      );

      assert.equal(invokeCount, 1, 'must not retry after partial output to avoid duplicate side effects');
      assert.deepEqual(sessionDeletes, [], 'must not delete session when prompt-limit happens after content output');
      assert.ok(
        msgs.some((m) => m.type === 'text' && m.content === 'partial-output'),
        'already-streamed content should be preserved',
      );
      assert.ok(
        msgs.some((m) => m.type === 'error' && String(m.error).includes('prompt token count')),
        'prompt-limit error should surface when retry is unsafe',
      );
    });
  });

  it('opencode self-heal: flushes prompt limit error when invoke ends without done', async () => {
    await withSanitizedOpencodeConfig(async () => {
      let invokeCount = 0;
      const sessionDeletes = [];
      const service = {
        async *invoke() {
          invokeCount++;
          yield {
            type: 'error',
            catId: 'opencode',
            error: 'prompt token count of 128625 exceeds the limit of 128000',
            timestamp: Date.now(),
          };
        },
      };

      const deps = makeDeps();
      deps.sessionManager = {
        get: async () => 'poisoned-opencode-sess',
        store: async () => {},
        delete: async (u, c, t) => {
          sessionDeletes.push(`${u}:${c}:${t}`);
        },
      };

      const msgs = await collect(
        invokeSingleCat(deps, {
          catId: 'opencode',
          service,
          prompt: 'test',
          userId: 'user-opencode-no-done',
          threadId: 'thread-opencode-no-done',
          isLastCat: true,
        }),
      );

      assert.equal(invokeCount, 1, 'should not retry when the prompt-limit path never reaches done');
      assert.deepEqual(sessionDeletes, [], 'must not delete session when retry precondition was never met');
      assert.ok(
        msgs.some((m) => m.type === 'error' && String(m.error).includes('prompt token count')),
        'prompt-limit error must be surfaced instead of being swallowed',
      );
    });
  });

  it('AGY official ACP does not replay an uncertain upstream failure even before text arrives', async () => {
    let invokeCount = 0;
    const deps = makeDeps();
    const workspace = await mkdtemp(join(tmpdir(), 'agy-acp-no-replay-'));
    deps.threadStore = { get: async () => ({ projectPath: workspace }) };
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      freshnessCarrierCapability: () => ({
        provider: 'google',
        carrier: 'agy_acp',
        deliverySemantics: 'unsupported',
        activeInvocationGuidance: 'unsupported',
      }),
      async *invoke() {
        invokeCount++;
        yield { type: 'error', catId: 'opus', error: 'Premature close', timestamp: Date.now() };
        yield { type: 'done', catId: 'opus', timestamp: Date.now() };
      },
    };
    try {
      const messages = await collect(
        invokeSingleCat(deps, {
          catId: 'opus',
          service,
          prompt: 'test',
          userId: 'owner-acp',
          threadId: 'thread-acp',
          isLastCat: true,
        }),
      );
      assert.equal(invokeCount, 1);
      assert.equal(
        messages.some((message) => message.type === 'error' && message.error === 'Premature close'),
        true,
      );
    } finally {
      await rm(workspace, { recursive: true, force: true });
    }
  });

  it('transient CLI self-heal: retries once when Claude exits code 1 before any stream output', async () => {
    let invokeCount = 0;
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke() {
        invokeCount++;
        if (invokeCount === 1) {
          yield {
            type: 'error',
            catId: 'opus',
            error: 'Claude CLI: CLI 异常退出 (code: 1, signal: none)',
            timestamp: Date.now(),
          };
          yield { type: 'done', catId: 'opus', timestamp: Date.now() };
          return;
        }
        yield { type: 'text', catId: 'opus', content: 'retry-ok', timestamp: Date.now() };
        yield { type: 'done', catId: 'opus', timestamp: Date.now() };
      },
    };

    const msgs = await collect(
      invokeSingleCat(makeDeps(), {
        catId: 'opus',
        service,
        prompt: 'test',
        userId: 'user-transient-retry',
        threadId: 'thread-transient-retry',
        isLastCat: true,
      }),
    );

    assert.equal(invokeCount, 2, 'should retry once for transient code:1 exit');
    assert.ok(
      msgs.some((m) => m.type === 'text' && m.content === 'retry-ok'),
      'retry result should be streamed',
    );
    assert.equal(
      msgs.some((m) => m.type === 'error' && String(m.error).includes('CLI 异常退出')),
      false,
      'first-attempt transient CLI error should be suppressed when retry succeeds',
    );
  });

  it('transient CLI self-heal: does not retry when stream already produced text', async () => {
    let invokeCount = 0;
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke() {
        invokeCount++;
        yield { type: 'text', catId: 'opus', content: 'partial-output', timestamp: Date.now() };
        yield {
          type: 'error',
          catId: 'opus',
          error: 'Claude CLI: CLI 异常退出 (code: 1, signal: none)',
          timestamp: Date.now(),
        };
        yield { type: 'done', catId: 'opus', timestamp: Date.now() };
      },
    };

    const msgs = await collect(
      invokeSingleCat(makeDeps(), {
        catId: 'opus',
        service,
        prompt: 'test',
        userId: 'user-no-transient-retry',
        threadId: 'thread-no-transient-retry',
        isLastCat: true,
      }),
    );

    assert.equal(invokeCount, 1, 'must not retry after partial output to avoid duplication');
    assert.ok(
      msgs.some((m) => m.type === 'error' && String(m.error).includes('CLI 异常退出')),
      'error should be preserved when partial output already streamed',
    );
  });

  it('transient CLI self-heal: does NOT retry when Codex error carries context-window overflow (prevents duplicate user turn)', async () => {
    let invokeCount = 0;
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke() {
        invokeCount++;
        yield {
          type: 'error',
          catId: 'codex',
          error:
            "Codex CLI: CLI 异常退出 (code: 1, signal: none)\n最近流错误:\n- Codex ran out of room in the model's context window. Start a new thread or clear earlier history before retrying.",
          timestamp: Date.now(),
        };
        yield { type: 'done', catId: 'codex', timestamp: Date.now() };
      },
    };

    const msgs = await collect(
      invokeSingleCat(makeDeps(), {
        catId: 'codex',
        service,
        prompt: 'test',
        userId: 'user-codex-overflow',
        threadId: 'thread-codex-overflow',
        isLastCat: true,
      }),
    );

    assert.equal(
      invokeCount,
      1,
      'context-window overflow must NOT trigger retry — retry would duplicate the user turn in Codex rollout JSONL',
    );
    assert.ok(
      msgs.some((m) => m.type === 'error' && String(m.error).includes('ran out of room')),
      'context-overflow error must be surfaced to the user, not silently suppressed',
    );
  });

  it('resume failure stats: emits missing_session count after gemini self-heal success', async () => {
    let invokeCount = 0;
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke(_prompt, _options) {
        invokeCount++;
        if (invokeCount === 1) {
          yield {
            type: 'error',
            catId: 'gemini',
            error: 'No conversation found with session ID: missing-1',
            timestamp: Date.now(),
          };
          yield { type: 'done', catId: 'gemini', timestamp: Date.now() };
          return;
        }
        yield { type: 'text', catId: 'gemini', content: 'retry-ok', timestamp: Date.now() };
        yield { type: 'done', catId: 'gemini', timestamp: Date.now() };
      },
    };

    const deps = makeDeps();
    deps.sessionManager = {
      get: async () => 'missing-1',
      store: async () => {},
      delete: async () => {},
    };

    const msgs = await collect(
      invokeSingleCat(deps, {
        catId: 'gemini',
        service,
        prompt: 'test',
        userId: 'user-gemini-missing',
        threadId: 'thread-gemini-missing',
        isLastCat: true,
      }),
    );

    const statsMsg = msgs.find((m) => m.type === 'system_info' && m.content?.includes('"resume_failure_stats"'));
    assert.ok(statsMsg, 'should emit resume_failure_stats system_info');
    const payload = JSON.parse(statsMsg.content);
    assert.equal(payload.counts.missing_session, 1);
    assert.equal(payload.counts.cli_exit ?? 0, 0);
    assert.equal(payload.counts.auth ?? 0, 0);
  });

  it('resume failure stats: emits auth count and does not retry', async () => {
    let invokeCount = 0;
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke() {
        invokeCount++;
        yield {
          type: 'error',
          catId: 'gemini',
          error: 'authentication failed: please login',
          timestamp: Date.now(),
        };
        yield { type: 'done', catId: 'gemini', timestamp: Date.now() };
      },
    };

    const deps = makeDeps();
    deps.sessionManager = {
      get: async () => 'sess-auth',
      store: async () => {},
      delete: async () => {},
    };

    const msgs = await collect(
      invokeSingleCat(deps, {
        catId: 'gemini',
        service,
        prompt: 'test',
        userId: 'user-gemini-auth',
        threadId: 'thread-gemini-auth',
        isLastCat: true,
      }),
    );

    assert.equal(invokeCount, 1, 'auth failure should not trigger retry');
    const statsMsg = msgs.find((m) => m.type === 'system_info' && m.content?.includes('"resume_failure_stats"'));
    assert.ok(statsMsg, 'should emit resume_failure_stats system_info');
    const payload = JSON.parse(statsMsg.content);
    assert.equal(payload.counts.auth, 1);
  });

  it('resume failure stats: emits cli_exit count for transient resume bootstrap exit', async () => {
    let invokeCount = 0;
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke() {
        invokeCount++;
        if (invokeCount === 1) {
          yield {
            type: 'error',
            catId: 'gemini',
            error: 'Gemini CLI: CLI 异常退出 (code: 1, signal: none)',
            timestamp: Date.now(),
          };
          yield { type: 'done', catId: 'gemini', timestamp: Date.now() };
          return;
        }
        yield { type: 'text', catId: 'gemini', content: 'retry-ok', timestamp: Date.now() };
        yield { type: 'done', catId: 'gemini', timestamp: Date.now() };
      },
    };

    const deps = makeDeps();
    deps.sessionManager = {
      get: async () => 'sess-cli-exit',
      store: async () => {},
      delete: async () => {},
    };

    const msgs = await collect(
      invokeSingleCat(deps, {
        catId: 'gemini',
        service,
        prompt: 'test',
        userId: 'user-gemini-cli-exit',
        threadId: 'thread-gemini-cli-exit',
        isLastCat: true,
      }),
    );

    assert.equal(invokeCount, 2, 'transient cli exit should retry once');
    const statsMsg = msgs.find((m) => m.type === 'system_info' && m.content?.includes('"resume_failure_stats"'));
    assert.ok(statsMsg, 'should emit resume_failure_stats system_info');
    const payload = JSON.parse(statsMsg.content);
    assert.equal(payload.counts.cli_exit, 1);
  });

  it('retries gemini invoke on transient resume bootstrap exit', async () => {
    let invokeCount = 0;
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke() {
        invokeCount++;
        if (invokeCount === 1) {
          yield {
            type: 'error',
            catId: 'gemini',
            error: 'Gemini CLI: CLI 异常退出 (code: 1, signal: none)',
            timestamp: Date.now(),
          };
          yield { type: 'done', catId: 'gemini', timestamp: Date.now() };
          return;
        }
        yield { type: 'text', catId: 'gemini', content: 'retry-ok', timestamp: Date.now() };
        yield { type: 'done', catId: 'gemini', timestamp: Date.now() };
      },
    };

    const deps = makeDeps();
    deps.sessionManager = {
      get: async () => 'sess-cli-exit-log',
      store: async () => {},
      delete: async () => {},
    };

    const results = await collect(
      invokeSingleCat(deps, {
        catId: 'gemini',
        service,
        prompt: 'test',
        userId: 'user-gemini-cli-exit-log',
        threadId: 'thread-gemini-cli-exit-log',
        isLastCat: true,
      }),
    );

    assert.equal(invokeCount, 2, 'should retry invoke after transient CLI exit');
    assert.ok(
      results.some((m) => m.type === 'text' && m.content === 'retry-ok'),
      'retry should yield successful text output',
    );
  });

  it('R7 P1: seal clears sessionManager BEFORE finalize completes (no race window)', async () => {
    const { SessionChainStore } = await import('../dist/domains/cats/services/stores/ports/SessionChainStore.js');
    const { SessionSealer } = await import('../dist/domains/cats/services/session/SessionSealer.js');
    const sessionChainStore = new SessionChainStore();
    sessionChainStore.create({
      cliSessionId: 'old-sess',
      catId: 'opus',
      threadId: 'thread-seal-race',
      userId: 'user-seal',
    });
    // Create a sealer whose finalize is slow (simulates async flush)
    let finalizeResolved = false;
    const realSealer = new SessionSealer(sessionChainStore);
    const sealer = {
      async requestSeal(opts) {
        return realSealer.requestSeal(opts);
      },
      async finalize(opts) {
        // Delay finalize to simulate transcript flush
        await new Promise((r) => setTimeout(r, 200));
        finalizeResolved = true;
        return realSealer.finalize(opts);
      },
      reconcileStuck: async () => 0,
      reconcileAllStuck: async () => 0,
    };

    // Track delete timing relative to finalize
    const timeline = [];
    const sessionDeletes = [];
    const deps = {
      ...makeDeps(),
      sessionChainStore,
      sessionSealer: sealer,
      sessionManager: {
        get: async () => 'old-sess',
        store: async () => {},
        delete: async (u, c, t) => {
          timeline.push({ event: 'delete', finalizeResolved });
          sessionDeletes.push(`${u}:${c}:${t}`);
        },
      },
    };

    // Service that triggers seal: 91% fill → opus threshold (90%)
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke() {
        yield { type: 'session_init', catId: 'opus', sessionId: 'old-sess', timestamp: Date.now() };
        yield { type: 'text', catId: 'opus', content: 'answer', timestamp: Date.now() };
        yield {
          type: 'done',
          catId: 'opus',
          timestamp: Date.now(),
          metadata: {
            provider: 'anthropic',
            model: 'claude-opus-4-6',
            usage: {
              inputTokens: 182000,
              lastTurnInputTokens: 182000,
              outputTokens: 2000,
              contextWindowSize: 200000,
            },
          },
        };
      },
    };

    await collect(
      invokeSingleCat(deps, {
        catId: 'opus',
        service,
        prompt: 'test',
        userId: 'user-seal',
        threadId: 'thread-seal-race',
        isLastCat: true,
        rebuildPromptAfterSessionSeal: async () => 'rebuilt after threshold seal',
      }),
    );

    // sessionManager.delete should have been called BEFORE finalize completed
    assert.ok(sessionDeletes.length > 0, 'sessionManager.delete must be called on seal');
    assert.deepEqual(sessionDeletes, ['user-seal:opus:thread-seal-race']);
    assert.equal(timeline[0].event, 'delete');
    assert.equal(
      timeline[0].finalizeResolved,
      false,
      'sessionManager.delete must execute BEFORE finalize resolves (no race window)',
    );
  });

  it('R7 P1: next invocation after seal gets no sessionId (clean start)', async () => {
    const { SessionChainStore } = await import('../dist/domains/cats/services/stores/ports/SessionChainStore.js');
    const { SessionSealer } = await import('../dist/domains/cats/services/session/SessionSealer.js');
    const sessionChainStore = new SessionChainStore();
    sessionChainStore.create({ cliSessionId: 'old-sess', catId: 'opus', threadId: 'thread-seal-clean', userId: 'u1' });
    const sealer = new SessionSealer(sessionChainStore);

    // After delete, sessionManager.get returns undefined
    let stored = 'old-sess';
    const optionsSeen = [];
    let invokeCount = 0;
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke(_prompt, options) {
        optionsSeen.push({ ...options });
        invokeCount++;
        yield {
          type: 'session_init',
          catId: 'opus',
          sessionId: invokeCount === 1 ? 'old-sess' : 'new-sess',
          timestamp: Date.now(),
        };
        yield { type: 'text', catId: 'opus', content: `answer-${invokeCount}`, timestamp: Date.now() };
        yield {
          type: 'done',
          catId: 'opus',
          timestamp: Date.now(),
          metadata: {
            provider: 'anthropic',
            model: 'claude-opus-4-6',
            usage: {
              inputTokens: invokeCount === 1 ? 182000 : 5000,
              lastTurnInputTokens: invokeCount === 1 ? 182000 : 5000,
              outputTokens: 1000,
              contextWindowSize: 200000,
            },
          },
        };
      },
    };

    const deps = {
      ...makeDeps(),
      sessionChainStore,
      sessionSealer: sealer,
      sessionManager: {
        get: async () => stored,
        store: async (_u, _c, _t, sid) => {
          stored = sid;
        },
        delete: async () => {
          stored = undefined;
        },
      },
    };

    // First invocation — triggers seal at 91%
    await collect(
      invokeSingleCat(deps, {
        catId: 'opus',
        service,
        prompt: 'test',
        userId: 'u1',
        threadId: 'thread-seal-clean',
        isLastCat: true,
        rebuildPromptAfterSessionSeal: async () => 'rebuilt after threshold seal',
      }),
    );

    // Small delay to let async delete settle
    await new Promise((r) => setTimeout(r, 50));

    // Second invocation — should NOT have sessionId (old one was deleted)
    await collect(
      invokeSingleCat(deps, {
        catId: 'opus',
        service,
        prompt: 'test2',
        userId: 'u1',
        threadId: 'thread-seal-clean',
        isLastCat: true,
        rebuildPromptAfterSessionSeal: async () => 'rebuilt after threshold seal',
      }),
    );

    assert.equal(invokeCount, 2);
    assert.equal(optionsSeen[0].sessionId, 'old-sess', 'first call should use persisted session');
    assert.equal(
      optionsSeen[1].sessionId,
      undefined,
      'second call after seal must NOT resume old session (R7 P1 race fix)',
    );
  });

  it('R8 P1: slow sessionManager.delete cannot cause --resume race (read-side short-circuit)', async () => {
    // Scenario: seal triggers delete, but delete is slow (200ms).
    // Second invocation arrives BEFORE delete completes.
    // sessionManager.get() still returns old sessionId.
    // BUT: sessionChainStore.getActive() returns null (session is sealing/sealed)
    // → read-side short-circuit discards sessionId → no --resume.
    const { SessionChainStore } = await import('../dist/domains/cats/services/stores/ports/SessionChainStore.js');
    const { SessionSealer } = await import('../dist/domains/cats/services/session/SessionSealer.js');
    const sessionChainStore = new SessionChainStore();
    sessionChainStore.create({ cliSessionId: 'old-sess', catId: 'opus', threadId: 'thread-slow-delete', userId: 'u1' });
    const sealer = new SessionSealer(sessionChainStore);

    // sessionManager.delete is intentionally slow — simulates Redis latency
    let stored = 'old-sess';
    let deleteStarted = false;
    const optionsSeen = [];
    let invokeCount = 0;
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke(_prompt, options) {
        optionsSeen.push({ ...options });
        invokeCount++;
        yield {
          type: 'session_init',
          catId: 'opus',
          sessionId: invokeCount === 1 ? 'old-sess' : 'new-sess',
          timestamp: Date.now(),
        };
        yield { type: 'text', catId: 'opus', content: `answer-${invokeCount}`, timestamp: Date.now() };
        yield {
          type: 'done',
          catId: 'opus',
          timestamp: Date.now(),
          metadata: {
            provider: 'anthropic',
            model: 'claude-opus-4-6',
            usage: {
              inputTokens: invokeCount === 1 ? 182000 : 5000,
              lastTurnInputTokens: invokeCount === 1 ? 182000 : 5000,
              outputTokens: 1000,
              contextWindowSize: 200000,
            },
          },
        };
      },
    };

    const deps = {
      ...makeDeps(),
      sessionChainStore,
      sessionSealer: sealer,
      sessionManager: {
        get: async () => stored, // ALWAYS returns old value (delete is slow)
        store: async (_u, _c, _t, sid) => {
          stored = sid;
        },
        delete: async () => {
          deleteStarted = true;
          // Simulate very slow Redis delete — 500ms
          await new Promise((r) => setTimeout(r, 500));
          stored = undefined;
        },
      },
    };

    // First invocation — triggers seal at 91%
    await collect(
      invokeSingleCat(deps, {
        catId: 'opus',
        service,
        prompt: 'test',
        userId: 'u1',
        threadId: 'thread-slow-delete',
        isLastCat: true,
        rebuildPromptAfterSessionSeal: async () => 'rebuilt after threshold seal',
      }),
    );

    // Delete has STARTED but NOT completed (it takes 500ms)
    assert.ok(deleteStarted, 'delete should have been initiated');
    // sessionManager.get() would still return 'old-sess' here

    // Second invocation — arrives while delete is still pending
    // Without read-side short-circuit, this would --resume into sealed session
    await collect(
      invokeSingleCat(deps, {
        catId: 'opus',
        service,
        prompt: 'test2',
        userId: 'u1',
        threadId: 'thread-slow-delete',
        isLastCat: true,
        rebuildPromptAfterSessionSeal: async () => 'rebuilt after threshold seal',
      }),
    );

    assert.equal(invokeCount, 2);
    assert.equal(optionsSeen[0].sessionId, 'old-sess', 'first call uses persisted session');
    assert.equal(
      optionsSeen[1].sessionId,
      undefined,
      'second call must NOT resume despite slow delete — read-side short-circuit (R8 P1)',
    );
  });

  it('R9 P1: getChain() failure triggers fail-closed — no resume (not fail-open)', async () => {
    // Scenario: sessionManager.get() returns old sessionId, but
    // sessionChainStore.getChain() throws (Redis blip). The read-side
    // guard must be fail-closed: discard sessionId rather than risk
    // --resume into a sealed session.
    const optionsSeen = [];
    let invokeCount = 0;
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke(_prompt, options) {
        optionsSeen.push({ ...options });
        invokeCount++;
        yield { type: 'text', catId: 'opus', content: `answer-${invokeCount}`, timestamp: Date.now() };
        yield { type: 'done', catId: 'opus', timestamp: Date.now() };
      },
    };

    // The chain read fails, but creating the mandatory replacement logical
    // node remains available after the stale resume identity is discarded.
    let active;
    const failingChainStore = {
      getChain() {
        throw new Error('Redis connection lost');
      },
      getActive() {
        return active ?? null;
      },
      get() {
        return null;
      },
      create() {
        active = { id: 'x', seq: 0, status: 'active' };
        return active;
      },
      update() {
        return {};
      },
    };

    const deps = {
      ...makeDeps(),
      sessionChainStore: failingChainStore,
      sessionManager: {
        get: async () => 'old-sess', // stale key still present
        store: async () => {},
        delete: async () => {},
      },
    };

    await collect(
      invokeSingleCat(deps, {
        catId: 'opus',
        service,
        prompt: 'test',
        userId: 'u1',
        threadId: 'thread-chain-fail',
        isLastCat: true,
        capacitySnapshot: makeUnresolvedCapacitySnapshot('opus', 'anthropic'),
      }),
    );

    assert.equal(invokeCount, 1);
    assert.equal(optionsSeen[0].sessionId, undefined, 'getChain() failure must discard sessionId (fail-closed, R9 P1)');
  });

  it('R11 P1-1: uses active record cliSessionId when it differs from sessionManager (RED)', async () => {
    // Scenario: sessionManager.get() returns 'cli-old' but the active SessionRecord
    // has cliSessionId='cli-new' (CLI restarted and session_init updated the record).
    // The invocation must use 'cli-new' for --resume, not 'cli-old'.
    const optionsSeen = [];
    let invokeCount = 0;
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke(_prompt, options) {
        optionsSeen.push({ ...options });
        invokeCount++;
        yield { type: 'text', catId: 'opus', content: `answer-${invokeCount}`, timestamp: Date.now() };
        yield { type: 'done', catId: 'opus', timestamp: Date.now() };
      },
    };

    const activeRecord = {
      id: 'rec-1',
      seq: 0,
      status: 'active',
      cliSessionId: 'cli-new',
      catId: 'opus',
      threadId: 'thread-align',
      userId: 'u1',
    };

    const chainStore = {
      getChain: async () => [activeRecord],
      getActive: async () => activeRecord,
      get: async () => activeRecord,
      create: async () => activeRecord,
      update: async () => activeRecord,
    };

    const deps = {
      ...makeDeps(),
      sessionChainStore: chainStore,
      sessionManager: {
        get: async () => 'cli-old', // stale value — doesn't match active record
        store: async () => {},
        delete: async () => {},
      },
    };

    await collect(
      invokeSingleCat(deps, {
        catId: 'opus',
        service,
        prompt: 'test',
        userId: 'u1',
        threadId: 'thread-align',
        isLastCat: true,
      }),
    );

    assert.equal(invokeCount, 1);
    assert.equal(
      optionsSeen[0].sessionId,
      'cli-new',
      'must use active record cliSessionId (authoritative), not stale sessionManager value',
    );
  });

  it('F33-fix: uses chain-bound cliSessionId even when sessionManager returns undefined', async () => {
    // Scenario: Frontend PATCH bind writes cliSessionId to SessionChainStore,
    // but sessionManager has no entry (bind doesn't write sessionManager).
    // invoke-single-cat must still read the chain and resume with bound ID.
    const optionsSeen = [];
    let invokeCount = 0;
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke(_prompt, options) {
        optionsSeen.push({ ...options });
        invokeCount++;
        yield { type: 'session_init', catId: 'opus', sessionId: 'bound-cli-session', timestamp: Date.now() };
        yield { type: 'text', catId: 'opus', content: 'resumed ok', timestamp: Date.now() };
        yield { type: 'done', catId: 'opus', timestamp: Date.now() };
      },
    };

    const boundRecord = {
      id: 'rec-bind',
      seq: 0,
      status: 'active',
      cliSessionId: 'bound-cli-session',
      catId: 'opus',
      threadId: 'thread-f33-bind',
      userId: 'u1',
    };

    const chainStore = {
      getChain: async () => [boundRecord],
      getActive: async () => boundRecord,
      get: async () => boundRecord,
      create: async () => boundRecord,
      update: async () => boundRecord,
    };

    const deps = {
      ...makeDeps(),
      sessionChainStore: chainStore,
      sessionManager: {
        get: async () => undefined, // bind does NOT write sessionManager
        store: async () => {},
        delete: async () => {},
      },
    };

    await collect(
      invokeSingleCat(deps, {
        catId: 'opus',
        service,
        prompt: 'test',
        userId: 'u1',
        threadId: 'thread-f33-bind',
        isLastCat: true,
      }),
    );

    assert.equal(invokeCount, 1);
    assert.equal(
      optionsSeen[0].sessionId,
      'bound-cli-session',
      'must use chain-bound cliSessionId even when sessionManager returns undefined',
    );
  });

  it('F053: gemini (sessionChain=true after parity fix) creates SessionRecord and participates in chain', async () => {
    let sessionRecordCreated = false;
    let transcriptWritten = false;

    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke() {
        yield { type: 'session_init', catId: 'gemini', sessionId: 'gem-sess-1', timestamp: Date.now() };
        yield { type: 'text', catId: 'gemini', content: 'hello', timestamp: Date.now() };
        yield {
          type: 'done',
          catId: 'gemini',
          timestamp: Date.now(),
          metadata: {
            usage: {
              contextUsedTokens: 500000,
              lastTurnInputTokens: 500000,
              totalTokens: 500000,
              contextWindowSize: 1000000,
            },
            model: 'gemini-3-pro',
          },
        };
      },
    };

    const activeRecord = { id: 'sr1', seq: 0, status: 'active', catId: 'gemini' };
    const chainStore = {
      getChain: async () => [],
      getActive: async () => (sessionRecordCreated ? activeRecord : null),
      create: async () => {
        sessionRecordCreated = true;
        return activeRecord;
      },
      update: async (_id, patch) => Object.assign(activeRecord, patch),
    };
    const sealer = {
      requestSeal: async () => ({ accepted: false }),
      finalize: async () => {},
      reconcileStuck: async () => 0,
      reconcileAllStuck: async () => 0,
    };
    const writer = {
      appendEvent: () => {
        transcriptWritten = true;
      },
    };

    const deps = {
      ...makeDeps(),
      sessionChainStore: chainStore,
      sessionSealer: sealer,
      transcriptWriter: writer,
    };

    const msgs = await collect(
      invokeSingleCat(deps, {
        catId: 'gemini',
        service,
        prompt: 'test',
        userId: 'u1',
        threadId: 'thread-toggle',
        isLastCat: true,
      }),
    );

    // F053: Gemini now has sessionChain=true, so it participates fully
    assert.equal(sessionRecordCreated, true, 'F053: Gemini SHOULD create SessionRecord now');
    assert.equal(transcriptWritten, true, 'F053: Gemini SHOULD write transcript now');

    // context_health system_info SHOULD be emitted now
    const contextHealthMsgs = msgs.filter(
      (m) => m.type === 'system_info' && m.content && m.content.includes('context_health'),
    );
    assert.ok(contextHealthMsgs.length > 0, 'F053: Gemini SHOULD emit context_health system_info now');
  });

  it('F24 toggle: opus (sessionChain=true by default) DOES create SessionRecord', async () => {
    let sessionRecordCreated = false;

    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke() {
        yield { type: 'session_init', catId: 'opus', sessionId: 'opus-sess-1', timestamp: Date.now() };
        yield { type: 'done', catId: 'opus', timestamp: Date.now() };
      },
    };

    const chainStore = {
      getChain: async () => [],
      getActive: async () => null,
      create: async (input) => {
        sessionRecordCreated = true;
        return { id: 'sr2', seq: 0, status: 'active', catId: input.catId, cliSessionId: input.cliSessionId };
      },
      update: async () => null,
    };

    const deps = {
      ...makeDeps(),
      sessionChainStore: chainStore,
    };

    await collect(
      invokeSingleCat(deps, {
        catId: 'opus',
        service,
        prompt: 'test',
        userId: 'u1',
        threadId: 'thread-toggle-on',
        isLastCat: true,
      }),
    );

    assert.equal(sessionRecordCreated, true, 'should create SessionRecord when sessionChain enabled');
  });

  function lifecycleDeliveryFixture(threadId, validate = () => true) {
    const registry = new LifecycleHookRegistry();
    const ending = Promise.withResolvers();
    const validations = [];
    const text = '[admitted fixture]knowledge source[/admitted fixture]';
    const source = {
      id: 'source',
      threadId,
      userId: 'u1',
      from: { kind: 'user', userId: 'u1' },
      content: 'User source',
      timestamp: 1,
      mentions: [],
    };
    const content = {
      fragments: [{ id: 'fragment', tier: 'hint', text, presentationKey: 'source-revision' }],
      receipts: [{ hookId: 'fragment', opaqueRef: 'receipt' }],
    };
    const controller = new AbortController();
    registry.register(
      { pluginId: 'dev.fixture.lifecycle-delivery', pluginInstanceId: 'fixture-instance' },
      [
        { type: 'lifecycle-hook', id: 'init', hook: 'turn.init', method: 'fixture.init' },
        { type: 'lifecycle-hook', id: 'ended', hook: 'turn.ended', method: 'fixture.ended' },
      ],
      async (_instanceId, method, input) => {
        if (method === 'fixture.ended') {
          ending.resolve(input.deliveredReceipts);
          return;
        }
        const validation = input.turnSignals?.lifecycleValidation;
        if (!validation) return content;
        validations.push(validation.fragments);
        return validate() ? content : { fragments: [] };
      },
      controller.signal,
    );
    const active = { id: 'sr-lifecycle-delivery', seq: 0, status: 'active', catId: 'opus', threadId, userId: 'u1' };
    return {
      deps: {
        ...makeDeps(),
        turnLifecycleHooks: new HostTurnLifecycleHooks(registry, () => true),
        messageStore: { getById: async (id) => (id === source.id ? source : null) },
        sessionChainStore: {
          getChain: async () => [active],
          getActive: async () => active,
          get: async () => active,
          create: async () => active,
          update: async () => active,
        },
      },
      params: {
        catId: 'opus',
        prompt: 'test',
        userId: 'u1',
        threadId,
        isLastCat: true,
        ownerAuthProvenance: 'strict',
        executionCausal: { triggerMessageId: source.id },
      },
      durable: [],
      text,
      validations,
      validateRef: [{ id: 'fragment', presentationKey: 'source-revision', opaqueRefs: ['receipt'] }],
      receipts: content.receipts,
      ending,
    };
  }

  const lifecycleRequest = (body, boundaryReason) => ({
    v: 1,
    ...(boundaryReason ? { boundaryReason } : {}),
    message: { body },
    nativeInstructions: [],
    runtime: { provider: 'openai', carrier: 'app_server' },
    tools: { finalSurface: 'unknown' },
    providerNativeVisibility: 'unknown',
  });

  function captureLifecycleGenerations(fixture) {
    return {
      appendEvent() {},
      appendDurableEvent: async (_session, event) => {
        fixture.durable.push(event);
      },
      keyedContentDigest: async () => `hmac-sha256:${'a'.repeat(64)}`,
    };
  }

  it('F317 Live follow-ups retain the accepted output fence and exact rejected receipts without repeating bootstrap contributions', async () => {
    const fixture = lifecycleDeliveryFixture('thread-live-input');
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke(prompt, options) {
        assert.ok(prompt.includes(fixture.text));
        await options.beforeProviderLaunch(lifecycleRequest(prompt));
        yield { type: 'text', catId: 'opus', content: 'bootstrap accepted', timestamp: Date.now() };
        for (const outcome of ['rejected', 'accepted', 'cancelled', 'accepted']) {
          const prepared = lifecycleRequest('follow-up without bootstrap contribution');
          prepared.message.injectionDecision = 'app_server_live_typed_input';
          const request = await options.beforeProviderLaunch(prepared);
          await options.onLiveInputOutcome({
            request,
            outcome,
            ...(outcome === 'accepted' ? { nativeTurnId: 'native-real' } : {}),
          });
          yield { type: 'text', catId: 'opus', content: `ongoing output after ${outcome}`, timestamp: Date.now() };
        }
        yield { type: 'done', catId: 'opus', timestamp: Date.now() };
      },
    };
    const messages = await collect(
      invokeSingleCat(
        { ...fixture.deps, transcriptWriter: captureLifecycleGenerations(fixture) },
        { ...fixture.params, service, liveCompanion: {} },
      ),
    );
    assert.equal(
      messages.filter((message) => message.type === 'text').length,
      5,
      JSON.stringify(messages.filter((message) => message.type === 'error')),
    );
    assert.deepEqual(fixture.validations, [fixture.validateRef]);
    assert.deepEqual(await fixture.ending.promise, fixture.receipts);
    assert.deepEqual(
      fixture.durable
        .filter((event) => event.type === 'request_generation_terminal')
        .map((event) => [event.generationOrdinal, event.outcome]),
      [
        [1, 'accepted'],
        [2, 'rejected'],
        [3, 'accepted'],
        [4, 'cancelled'],
        [5, 'accepted'],
      ],
    );
  });

  for (const contextOnly of ['capacity recovery', 'native compaction']) {
    it(`${contextOnly} skips already-delivered contributions and records the exact continuation`, async () => {
      const fixture = lifecycleDeliveryFixture('thread-capacity-recovery-nudge');
      const reason = contextOnly === 'capacity recovery' ? 'provider_capacity_recovery' : 'provider_continuation';
      const service = {
        l0CompilerFn: dummyL0CompilerFn,
        async *invoke(prompt, options) {
          assert.ok(prompt.includes(fixture.text));
          await options.beforeProviderLaunch(lifecycleRequest(prompt));
          yield { type: 'text', catId: 'opus', content: 'bootstrap accepted', timestamp: Date.now() };
          const continuation =
            reason === 'provider_capacity_recovery'
              ? lifecycleRequest('', reason)
              : {
                  ...lifecycleRequest(CODEX_COMPACTION_CONTINUATION_TRIGGER, reason),
                  message: {
                    body: CODEX_COMPACTION_CONTINUATION_TRIGGER,
                    injectionDecision: CODEX_ACTIVE_WORK_CONTEXT_DECISION,
                  },
                  nativeInstructions: [
                    codexActiveWorkContext({
                      threadId: fixture.params.threadId,
                      invocationId: 'active-invocation',
                      promptMessageIds: ['source'],
                    }),
                  ],
                };
          await options.beforeProviderLaunch(continuation);
          yield { type: 'text', catId: 'opus', content: 'recovered', timestamp: Date.now() };
          yield { type: 'done', catId: 'opus', timestamp: Date.now() };
        },
      };
      const messages = await collect(
        invokeSingleCat(
          { ...fixture.deps, transcriptWriter: captureLifecycleGenerations(fixture) },
          { ...fixture.params, service },
        ),
      );
      assert.equal(
        messages.some((message) => message.type === 'error'),
        false,
      );
      assert.deepEqual(fixture.validations, [fixture.validateRef]);
      assert.deepEqual(await fixture.ending.promise, fixture.receipts);
      const terminal = fixture.durable.find((event) => event.type === 'request_generation_terminal');
      assert.equal(terminal?.reason, reason);
    });
  }

  for (const [title, reason] of [
    ['non-recovery prepared requests that drop a contribution stay fail-closed', 'provider_fallback'],
    [
      'a capacity-recovery label on a non-empty body that drops a contribution stays fail-closed',
      'provider_capacity_recovery',
    ],
  ]) {
    it(title, async () => {
      const fixture = lifecycleDeliveryFixture('thread-fallback-nudge-strict');
      const service = {
        l0CompilerFn: dummyL0CompilerFn,
        async *invoke(prompt, options) {
          await options.beforeProviderLaunch(lifecycleRequest(prompt));
          await options.beforeProviderLaunch(lifecycleRequest('ordinary body without the contribution', reason));
          yield { type: 'text', catId: 'opus', content: 'must not escape', timestamp: Date.now() };
          yield { type: 'done', catId: 'opus', timestamp: Date.now() };
        },
      };
      const messages = await collect(invokeSingleCat(fixture.deps, { ...fixture.params, service }));
      assert.match(
        messages.find((message) => message.type === 'error')?.error ?? '',
        /lifecycle_contribution_prepared_prompt_not_exact/,
      );
      assert.equal(
        messages.some((message) => message.type === 'text'),
        false,
      );
      assert.deepEqual(fixture.validations, [fixture.validateRef]);
      assert.deepEqual(await fixture.ending.promise, []);
    });
  }

  it('rebuilds the primary request after its contributed source is withdrawn before delivery', async () => {
    const fixture = lifecycleDeliveryFixture('thread-withdrawn-lifecycle', () => false);
    const preparedPrompts = [];
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke(prompt, options) {
        preparedPrompts.push(prompt);
        await options.beforeProviderLaunch(lifecycleRequest(prompt));
        yield { type: 'text', catId: 'opus', content: 'recovered without the withdrawn source', timestamp: Date.now() };
        yield { type: 'done', catId: 'opus', timestamp: Date.now() };
      },
    };
    const messages = await collect(invokeSingleCat(fixture.deps, { ...fixture.params, service }));
    assert.equal(
      messages.some((message) => message.type === 'error'),
      false,
    );
    assert.equal(messages.filter((message) => message.type === 'text').length, 1);
    assert.equal(preparedPrompts.length, 2);
    assert.ok(preparedPrompts[0].includes(fixture.text));
    assert.ok(!preparedPrompts[1].includes(fixture.text));
    assert.deepEqual(fixture.validations, [fixture.validateRef]);
    assert.deepEqual(await fixture.ending.promise, []);
  });

  it('withdraws L0 before a cold provider handoff and preserves a provider-accepted opening', async () => {
    for (const afterAcceptance of [false, true]) {
      const registry = new LifecycleHookRegistry();
      const pluginId = 'dev.fixture.native-opening';
      const fragmentText = 'REVOCABLE_NATIVE_OPENING_FIXTURE';
      const canonicalText = 'CANONICAL_NATIVE_OPENING_FIXTURE';
      const active = new AbortController();
      registry.register(
        { pluginId, pluginInstanceId: 'fixture:opening' },
        [{ type: 'lifecycle-hook', id: 'opening', hook: 'session.init', method: 'fixture.opening' }],
        async () => ({
          fragments: [{ id: 'fixture', section: 'identity_context', text: fragmentText, fingerprint: 'fixture' }],
        }),
        active.signal,
        { catalogVerified: true, sessionIdentityWrite: true },
      );

      const attempted = [];
      const delivered = [];
      const remembered = [];
      const deps = makeDeps();
      const turnLifecycleHooks = new HostTurnLifecycleHooks(
        registry,
        () => true,
        undefined,
        async () => [canonicalText],
      );
      const messages = await collect(
        invokeSingleCat(
          {
            ...deps,
            sessionManager: { ...deps.sessionManager, store: async (_user, _cat, _thread, id) => remembered.push(id) },
            turnLifecycleHooks,
          },
          {
            catId: 'opus',
            prompt: 'test',
            userId: 'u1',
            threadId: 'thread-native-opening-' + String(afterAcceptance),
            ownerAuthProvenance: 'strict',
            isLastCat: true,
            service: {
              injectsL0Natively: () => true,
              async *invoke(prompt, options) {
                const body = renderFrozenL0Input(options.frozenL0Input);
                attempted.push(body);
                if (afterAcceptance) {
                  yield { type: 'session_init', catId: 'opus', sessionId: 'accepted-native', timestamp: Date.now() };
                  assert.deepEqual(remembered, []);
                }
                if (!afterAcceptance && attempted.length === 1) {
                  assert.equal(registry.setPromptContributionEnabled(pluginId, 'opening', false), true);
                  assert.equal(options.signal.aborted, true);
                }
                const request = await options.beforeProviderLaunch({
                  ...lifecycleRequest(prompt),
                  nativeInstructions: [{ body }],
                });
                delivered.push(body);
                if (afterAcceptance) {
                  await options.onProviderInputDelivered({ request, body: prompt, deliveryId: 'fixture-accepted' });
                  assert.equal(registry.setPromptContributionEnabled(pluginId, 'opening', false), true);
                  assert.equal(options.signal.aborted, false);
                }
                yield { type: 'text', catId: 'opus', content: 'accepted', timestamp: Date.now() };
                yield { type: 'done', catId: 'opus', timestamp: Date.now() };
              },
            },
          },
        ),
      );
      assert.equal(
        messages.some((message) => message.type === 'error'),
        false,
      );
      assert.equal(attempted.length, afterAcceptance ? 1 : 2);
      assert.equal(delivered.length, 1);
      assert.ok(attempted[0].includes(fragmentText));
      assert.ok(delivered[0].includes(canonicalText));
      assert.equal(delivered[0].includes(fragmentText), afterAcceptance);
      assert.deepEqual(remembered, afterAcceptance ? ['accepted-native'] : []);
    }
  });

  it('does not remember an unaccepted cold native session when the fresh retry fails', async () => {
    const { SessionChainStore } = await import('../dist/domains/cats/services/stores/ports/SessionChainStore.js');
    const sessionChainStore = new SessionChainStore();
    const registry = new LifecycleHookRegistry();
    const pluginId = 'dev.fixture.native-opening';
    const threadId = 'thread-withdrawn-native-opening';
    const active = new AbortController();
    registry.register(
      { pluginId, pluginInstanceId: 'fixture:opening' },
      [{ type: 'lifecycle-hook', id: 'opening', hook: 'session.init', method: 'fixture.opening' }],
      async () => ({
        fragments: [{ id: 'fixture', section: 'identity_context', text: 'REVOCABLE_OPENING', fingerprint: 'fixture' }],
      }),
      active.signal,
      { catalogVerified: true, sessionIdentityWrite: true },
    );

    const remembered = [];
    let attempts = 0;
    const deps = makeDeps();
    const messages = await collect(
      invokeSingleCat(
        {
          ...deps,
          sessionChainStore,
          sessionManager: { ...deps.sessionManager, store: async (_user, _cat, _thread, id) => remembered.push(id) },
          turnLifecycleHooks: new HostTurnLifecycleHooks(registry, () => true),
        },
        {
          catId: 'opus',
          prompt: 'test',
          userId: 'u1',
          threadId,
          ownerAuthProvenance: 'strict',
          isLastCat: true,
          service: {
            injectsL0Natively: () => true,
            async *invoke(prompt, options) {
              attempts += 1;
              if (attempts > 1) throw new Error('fresh retry could not start');
              yield { type: 'session_init', catId: 'opus', sessionId: 'withdrawn-native', timestamp: Date.now() };
              assert.equal(registry.setPromptContributionEnabled(pluginId, 'opening', false), true);
              assert.equal(options.signal.aborted, true);
              await options.beforeProviderLaunch(lifecycleRequest(prompt));
            },
          },
        },
      ),
    );
    assert.equal(attempts, 2);
    assert.equal(
      messages.some((message) => message.type === 'error'),
      true,
    );
    assert.equal(sessionChainStore.getActive('opus', threadId, 'u1')?.cliSessionId, undefined);
    assert.deepEqual(remembered, []);
  });

  it('F299 rejects substantive output when a provider bypasses the durable request-generation fence', async () => {
    const activeRecord = {
      id: 'sr-f299-bypass',
      seq: 0,
      status: 'active',
      catId: 'opus',
      threadId: 'thread-f299-bypass',
      userId: 'u1',
    };
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke() {
        yield { type: 'text', catId: 'opus', content: 'must not escape', timestamp: Date.now() };
        yield { type: 'done', catId: 'opus', timestamp: Date.now() };
      },
    };
    const deps = {
      ...makeDeps(),
      sessionChainStore: {
        getChain: async () => [activeRecord],
        getActive: async () => activeRecord,
        get: async () => activeRecord,
        create: async () => activeRecord,
        update: async () => activeRecord,
      },
      transcriptWriter: {
        appendEvent: () => {},
        appendDurableEvent: async () => {},
        keyedContentDigest: async () => `hmac-sha256:${'a'.repeat(64)}`,
      },
    };

    const messages = await collect(
      invokeSingleCat(deps, {
        catId: 'opus',
        service,
        prompt: 'test',
        userId: 'u1',
        threadId: 'thread-f299-bypass',
        isLastCat: true,
      }),
    );

    assert.equal(
      messages.some((message) => message.type === 'text'),
      false,
    );
    const error = messages.find((message) => message.type === 'error');
    assert.match(error?.error ?? '', /request_generation_commit_unavailable/);
  });

  // --- F-BLOAT: Resume skips systemPrompt injection ---

  it('F-BLOAT: skips systemPrompt on resume (sessionId present)', async () => {
    const promptsSeen = [];
    const optionsSeen = [];
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke(prompt, options) {
        promptsSeen.push(prompt);
        optionsSeen.push({ ...options });
        yield { type: 'text', catId: 'opus', content: 'hi', timestamp: Date.now() };
        yield { type: 'done', catId: 'opus', timestamp: Date.now() };
      },
    };

    const deps = makeDeps();
    deps.sessionManager = {
      get: async () => 'existing-sess',
      store: async () => {},
      delete: async () => {},
    };

    await seedStaticIdentity(invokeSingleCat, deps, {
      catId: 'opus',
      userId: 'u1',
      threadId: 'thread-bloat-resume',
      systemPrompt: 'You are a cat',
    });

    await collect(
      invokeSingleCat(deps, {
        catId: 'opus',
        service,
        prompt: 'test',
        systemPrompt: 'You are a cat',
        userId: 'u1',
        threadId: 'thread-bloat-resume',
        isLastCat: true,
      }),
    );

    assert.equal(optionsSeen[0].sessionId, 'existing-sess', 'should resume');
    assert.ok(!promptsSeen[0].includes('You are a cat'), 'F-BLOAT: systemPrompt should NOT be prepended on resume');
  });

  it('F-BLOAT: injects systemPrompt on new session (no sessionId)', async () => {
    const promptsSeen = [];
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke(prompt, _options) {
        promptsSeen.push(prompt);
        yield { type: 'text', catId: 'opus', content: 'hi', timestamp: Date.now() };
        yield { type: 'done', catId: 'opus', timestamp: Date.now() };
      },
    };

    const deps = makeDeps();
    deps.sessionManager = {
      get: async () => undefined,
      store: async () => {},
      delete: async () => {},
    };

    await collect(
      invokeSingleCat(deps, {
        catId: 'opus',
        service,
        prompt: 'test',
        systemPrompt: 'You are a cat',
        userId: 'u1',
        threadId: 'thread-bloat-new',
        isLastCat: true,
      }),
    );

    assert.ok(
      promptsSeen[0].includes('You are a cat'),
      'F-BLOAT: systemPrompt should be prepended to prompt on new session',
    );
    assert.ok(promptsSeen[0].includes('test'), 'F-BLOAT: original prompt should still be present');
  });

  it('passes adapter session instructions separately from the user prompt', async () => {
    const calls = [];
    const service = {
      usesSessionInstructions: true,
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke(prompt, options) {
        calls.push({ prompt, instructions: options.systemPrompt });
        yield { type: 'text', catId: 'opus', content: 'hi', timestamp: Date.now() };
        yield { type: 'done', catId: 'opus', timestamp: Date.now() };
      },
    };
    await collect(
      invokeSingleCat(makeDeps(), {
        catId: 'opus',
        service,
        prompt: 'adapter user input',
        systemPrompt: 'ADAPTER_ROLE_MARKER',
        userId: 'u1',
        threadId: 'thread-adapter-role',
        isLastCat: true,
      }),
    );
    assert.equal(calls.length, 1);
    assert.equal(calls[0].instructions, 'ADAPTER_ROLE_MARKER');
    assert.ok(calls[0].prompt.includes('adapter user input'));
    assert.ok(!calls[0].prompt.includes('ADAPTER_ROLE_MARKER'));
  });

  // L0-budget-defense PR-B-impl (ADR-038 件套 ④, Cloud R2 P1 + 砚砚 R4 P1 #2237):
  // staging must reach service.invoke prompt on EVERY turn including resumes
  // where systemPrompt is skipped. This regression directly tests the
  // architectural contract: 折叠 staging into staticIdentity → resume drops it.
  // 修法 = wire staging in invoke-single-cat at the same level as F225
  // contextHintPrefix, independent of injectSystemPrompt.
  it('PR-B-impl ADR-038: staging reaches service.invoke prompt on RESUME (systemPrompt skipped, staging still delivered)', async () => {
    const promptsSeen = [];
    const optionsSeen = [];
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke(prompt, options) {
        promptsSeen.push(prompt);
        optionsSeen.push({ ...options });
        yield { type: 'text', catId: 'opus', content: 'hi', timestamp: Date.now() };
        yield { type: 'done', catId: 'opus', timestamp: Date.now() };
      },
    };
    const deps = makeDeps();
    deps.sessionManager = {
      get: async () => 'existing-sess',
      store: async () => {},
      delete: async () => {},
    };
    await seedStaticIdentity(invokeSingleCat, deps, {
      catId: 'opus',
      userId: 'u1',
      threadId: 'thread-staging-resume',
      systemPrompt: 'static identity here',
    });

    await collect(
      invokeSingleCat(deps, {
        catId: 'opus',
        service,
        prompt: 'user message',
        systemPrompt: 'static identity here',
        userId: 'u1',
        threadId: 'thread-staging-resume',
        isLastCat: true,
      }),
    );
    assert.equal(optionsSeen[0].sessionId, 'existing-sess', 'should resume existing session');
    assert.ok(
      !promptsSeen[0].includes('static identity here'),
      'systemPrompt is skipped on resume (baseline, mirrors F-BLOAT)',
    );
    assertStagingPromptContract(promptsSeen[0], 'resume');
    assert.ok(promptsSeen[0].includes('user message'), 'original user prompt still present');
  });

  it('PR-B-impl ADR-038: staging reaches service.invoke prompt on NEW SESSION (systemPrompt injected, staging also delivered)', async () => {
    const promptsSeen = [];
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke(prompt, _options) {
        promptsSeen.push(prompt);
        yield { type: 'text', catId: 'opus', content: 'hi', timestamp: Date.now() };
        yield { type: 'done', catId: 'opus', timestamp: Date.now() };
      },
    };
    const deps = makeDeps();
    deps.sessionManager = {
      get: async () => undefined,
      store: async () => {},
      delete: async () => {},
    };
    await collect(
      invokeSingleCat(deps, {
        catId: 'opus',
        service,
        prompt: 'user message',
        systemPrompt: 'static identity here',
        userId: 'u1',
        threadId: 'thread-staging-new',
        isLastCat: true,
      }),
    );
    assert.ok(promptsSeen[0].includes('static identity here'), 'systemPrompt prepended on new session');
    assertStagingPromptContract(promptsSeen[0], 'new-session');
    assert.ok(promptsSeen[0].includes('user message'), 'original user prompt still present');
  });

  it('F293: fresh sparse routing context reaches a resumed provider session with deterministic intent', async () => {
    const promptsSeen = [];
    const resolutions = [];
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke(prompt) {
        promptsSeen.push(prompt);
        yield { type: 'done', catId: 'opus', timestamp: Date.now() };
      },
    };
    const deps = makeDeps();
    deps.sessionManager = {
      get: async () => 'existing-routing-session',
      store: async () => {},
      delete: async () => {},
    };
    await seedStaticIdentity(invokeSingleCat, deps, {
      catId: 'opus',
      userId: 'owner-f293',
      threadId: 'thread-routing-context-resume',
      systemPrompt: 'static identity here',
    });

    deps.routingContextPromptProjection = {
      async resolve(input) {
        resolutions.push(input);
        return '<runtime-routing-context>F293-SPARSE</runtime-routing-context>';
      },
    };

    await collect(
      invokeSingleCat(deps, {
        catId: 'opus',
        service,
        prompt: 'review this change',
        systemPrompt: 'static identity here',
        routingContextIntent: 'review',
        userId: 'owner-f293',
        threadId: 'thread-routing-context-resume',
        isLastCat: true,
      }),
    );

    assert.deepEqual(resolutions, [{ ownerId: 'owner-f293', intent: 'review' }]);
    assert.ok(promptsSeen[0].includes('F293-SPARSE'));
    assert.ok(!promptsSeen[0].includes('static identity here'), 'dynamic projection is independent of static identity');
  });

  it('F293: projection failure omits dynamic bytes, preserves invocation, and writes a bounded audit event', async () => {
    const promptsSeen = [];
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke(prompt) {
        promptsSeen.push(prompt);
        yield { type: 'done', catId: 'opus', timestamp: Date.now() };
      },
    };
    const deps = makeDeps();
    deps.routingContextPromptProjection = {
      async resolve() {
        throw new RangeError('sensitive routing ledger detail must not enter audit');
      },
    };

    const messages = await collect(
      invokeSingleCat(deps, {
        catId: 'opus',
        service,
        prompt: 'ordinary prompt',
        userId: 'owner-f293',
        threadId: 'thread-routing-context-projection-failure',
        isLastCat: true,
      }),
    );

    assert.ok(messages.some((message) => message.type === 'done'));
    assert.ok(promptsSeen[0].includes('ordinary prompt'));
    assert.ok(!promptsSeen[0].includes('sensitive routing ledger detail'));
    const { getEventAuditLog } = await import('../dist/domains/cats/services/orchestration/EventAuditLog.js');
    const events = await getEventAuditLog().readByThread('thread-routing-context-projection-failure');
    const failure = events.find((event) => event.type === 'routing_context_projection_failed');
    assert.ok(failure, 'projection failure must be auditable');
    assert.deepEqual(failure.data, {
      catId: 'opus',
      invocationId: 'inv-1',
      errorName: 'RangeError',
    });
  });

  it('F053: Gemini (sessionChain=true) skips systemPrompt on resume like other cats', async () => {
    const promptsSeen = [];
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke(prompt, _options) {
        promptsSeen.push(prompt);
        yield { type: 'text', catId: 'gemini', content: 'hi', timestamp: Date.now() };
        yield { type: 'done', catId: 'gemini', timestamp: Date.now() };
      },
    };

    const deps = makeDeps();
    deps.sessionManager = {
      get: async () => 'gemini-sess-123',
      store: async () => {},
      delete: async () => {},
    };

    await seedStaticIdentity(invokeSingleCat, deps, {
      catId: 'gemini',
      userId: 'u1',
      threadId: 'thread-bloat-gemini',
      systemPrompt: 'You are a Siamese cat',
    });

    await collect(
      invokeSingleCat(deps, {
        catId: 'gemini',
        service,
        prompt: 'test',
        systemPrompt: 'You are a Siamese cat',
        userId: 'u1',
        threadId: 'thread-bloat-gemini',
        isLastCat: true,
      }),
    );

    // F053: Gemini now has sessionChain=true, so on resume it SKIPS
    // systemPrompt injection (same as Claude/Codex)
    assert.ok(
      !promptsSeen[0].includes('You are a Siamese cat'),
      'F053: Gemini should skip systemPrompt on resume (sessionChain=true)',
    );
  });

  it('F127 V-1: invokes a runtime-created cat in a new session with the refreshed roster', async () => {
    const originalConfigs = catRegistry.getAllConfigs();
    const promptsSeen = [];
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke(prompt) {
        promptsSeen.push(prompt);
        yield { type: 'text', catId: 'runtime-spark', content: 'runtime ok', timestamp: Date.now() };
        yield { type: 'done', catId: 'runtime-spark', timestamp: Date.now() };
      },
    };

    try {
      catRegistry.register('runtime-spark', {
        ...originalConfigs.codex,
        id: 'runtime-spark',
        displayName: '火花猫',
        nickname: '小火花',
        mentionPatterns: ['@runtime-spark'],
        defaultModel: 'gpt-5.4-mini',
        roleDescription: '快速执行',
      });

      const msgs = await collect(
        invokeSingleCat(makeDeps(), {
          catId: 'runtime-spark',
          service,
          prompt: 'ping',
          systemPrompt: 'Roster includes @runtime-spark',
          userId: 'u1',
          threadId: 'thread-f127-runtime-new-session',
          isLastCat: true,
        }),
      );

      assert.match(promptsSeen[0], /Roster includes @runtime-spark/, 'new dynamic cat sessions must receive roster');
      assert.ok(
        msgs.some(
          (message) => message.type === 'text' && message.catId === 'runtime-spark' && message.content === 'runtime ok',
        ),
        'runtime-created cat should invoke and stream a normal response',
      );
    } finally {
      catRegistry.reset();
      for (const [id, config] of Object.entries(originalConfigs)) {
        catRegistry.register(id, config);
      }
    }
  });

  it('F127 V-2: re-injects systemPrompt on resume when runtime cat registry changes', async () => {
    const mod = await import('../dist/domains/cats/services/agents/invocation/invoke-single-cat.js');
    mod._resetCompressionDetection();
    mod._resetStaticIdentityRegistryRevisionForTests?.();

    const originalConfigs = catRegistry.getAllConfigs();
    const promptsSeen = [];
    const optionsSeen = [];
    let storedSession;
    let callCount = 0;
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke(prompt, options) {
        promptsSeen.push(prompt);
        optionsSeen.push({ ...options });
        callCount += 1;
        if (callCount === 1) {
          yield { type: 'session_init', catId: 'opus', sessionId: 'sess-f127-roster', timestamp: Date.now() };
        }
        yield { type: 'text', catId: 'opus', content: 'ok', timestamp: Date.now() };
        yield { type: 'done', catId: 'opus', timestamp: Date.now() };
      },
    };

    const deps = makeDeps();
    deps.sessionManager = {
      get: async () => storedSession,
      store: async (_userId, _catId, _threadId, sessionId) => {
        storedSession = sessionId;
      },
      delete: async () => {
        storedSession = undefined;
      },
    };

    try {
      await collect(
        invokeSingleCat(deps, {
          catId: 'opus',
          service,
          prompt: 'turn 1',
          systemPrompt: 'Roster v1',
          userId: 'u1',
          threadId: 'thread-f127-roster',
          isLastCat: true,
        }),
      );

      catRegistry.register('runtime-spark', {
        ...originalConfigs.codex,
        displayName: '火花猫',
        nickname: '小火花',
        mentionPatterns: ['@runtime-spark'],
        defaultModel: 'gpt-5.4-mini',
        roleDescription: '快速执行',
      });

      await collect(
        invokeSingleCat(deps, {
          catId: 'opus',
          service,
          prompt: 'turn 2',
          systemPrompt: 'Roster v2 includes @runtime-spark',
          userId: 'u1',
          threadId: 'thread-f127-roster',
          isLastCat: true,
        }),
      );

      assert.equal(optionsSeen[1].sessionId, 'sess-f127-roster', 'second turn must still resume existing CLI session');
      assert.match(
        promptsSeen[1],
        /Roster v2 includes @runtime-spark/,
        'runtime registry change must refresh roster even on resume',
      );
    } finally {
      catRegistry.reset();
      for (const [id, config] of Object.entries(originalConfigs)) {
        catRegistry.register(id, config);
      }
      mod._resetCompressionDetection();
      mod._resetStaticIdentityRegistryRevisionForTests?.();
    }
  });

  it('F-BLOAT: compression detection flags re-injection when tokens drop >60%', async () => {
    // Reset compression detection state
    const mod = await import('../dist/domains/cats/services/agents/invocation/invoke-single-cat.js');
    mod._resetCompressionDetection();

    const promptsSeen = [];
    let callNum = 0;
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke(prompt, _options) {
        promptsSeen.push(prompt);
        callNum++;
        yield { type: 'session_init', catId: 'codex', sessionId: 'sess-compress', timestamp: Date.now() };
        yield { type: 'text', catId: 'codex', content: `answer-${callNum}`, timestamp: Date.now() };
        yield {
          type: 'done',
          catId: 'codex',
          timestamp: Date.now(),
          metadata: {
            provider: 'openai',
            model: 'gpt-5.3-codex',
            usage: {
              inputTokens: callNum === 1 ? 60000 : 15000,
              lastTurnInputTokens: callNum === 1 ? 60000 : 15000,
              outputTokens: 1000,
              contextWindowSize: 128000,
            },
          },
        };
      },
    };

    let stored = 'sess-compress';
    const deps = {
      ...makeDeps(),
      sessionManager: {
        get: async () => stored,
        store: async (_u, _c, _t, sid) => {
          stored = sid;
        },
        delete: async () => {
          stored = undefined;
        },
      },
    };

    // Turn 1: 60k tokens — establishes baseline
    await seedStaticIdentity(invokeSingleCat, deps, {
      catId: 'codex',
      userId: 'u1',
      threadId: 'thread-compress',
      systemPrompt: 'Identity prompt',
    });

    await collect(
      invokeSingleCat(deps, {
        catId: 'codex',
        service,
        prompt: 'test1',
        systemPrompt: 'Identity prompt',
        userId: 'u1',
        threadId: 'thread-compress',
        isLastCat: true,
      }),
    );

    // Turn 2: 15k tokens (75% drop) — should flag re-injection for NEXT turn
    await collect(
      invokeSingleCat(deps, {
        catId: 'codex',
        service,
        prompt: 'test2',
        systemPrompt: 'Identity prompt',
        userId: 'u1',
        threadId: 'thread-compress',
        isLastCat: true,
      }),
    );

    // Turn 3: should have forceReinjection=true → systemPrompt injected despite resume
    await collect(
      invokeSingleCat(deps, {
        catId: 'codex',
        service,
        prompt: 'test3',
        systemPrompt: 'Identity prompt',
        userId: 'u1',
        threadId: 'thread-compress',
        isLastCat: true,
      }),
    );

    // Turn 1: resume (sessionId='sess-compress') → systemPrompt skipped
    // Turn 2: resume → systemPrompt skipped (compression detected AFTER this turn)
    // Turn 3: resume + forceReinjection → systemPrompt re-prepended
    assert.ok(!promptsSeen[0].includes('Identity prompt'), 'Turn 1 (resume): systemPrompt should NOT be prepended');
    assert.ok(!promptsSeen[1].includes('Identity prompt'), 'Turn 2 (resume): systemPrompt should NOT be prepended');
    assert.ok(
      promptsSeen[2].includes('Identity prompt'),
      'F-BLOAT: systemPrompt should be re-injected after compression detection',
    );

    mod._resetCompressionDetection();
  });

  it('session self-heal: retries at most once and surfaces error when retry still fails', async () => {
    let invokeCount = 0;
    const sessionDeletes = [];
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke() {
        invokeCount++;
        yield {
          type: 'error',
          catId: 'opus',
          error: 'No conversation found with session ID: still-bad',
          timestamp: Date.now(),
        };
        yield { type: 'done', catId: 'opus', timestamp: Date.now() };
      },
    };

    const deps = makeDeps();
    deps.sessionManager = {
      get: async () => 'stale-sess',
      store: async () => {},
      delete: async () => {
        sessionDeletes.push('deleted');
      },
    };

    const msgs = await collect(
      invokeSingleCat(deps, {
        catId: 'opus',
        service,
        prompt: 'test',
        userId: 'user-still-failing',
        threadId: 'thread-still-failing',
        isLastCat: true,
      }),
    );

    assert.equal(invokeCount, 2, 'should never retry more than once');
    assert.equal(sessionDeletes.length, 1, 'stale session should be cleared once before retry');
    assert.ok(
      msgs.some((m) => m.type === 'error' && String(m.error).includes('No conversation found')),
      'should surface session error if retry still fails',
    );
    assert.ok(
      msgs.some((m) => m.type === 'done'),
      'should still emit done',
    );
  });

  it('F127 P1: falls back to CAT_TEMPLATE_PATH project when thread projectPath is absent', async () => {
    const { createProviderProfile } = await import('./helpers/create-test-account.js');
    const templateRoot = await mkdtemp(join(tmpdir(), 'f127-active-template-'));
    process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = templateRoot;
    await writeFile(join(templateRoot, 'cat-template.json'), '{}', 'utf-8');
    setGlobalRoot(templateRoot);
    const boundProfile = await createProviderProfile(templateRoot, {
      provider: 'openai',
      name: 'template-bound-openai',
      mode: 'api_key',
      authType: 'api_key',
      protocol: 'openai',
      baseUrl: 'https://api.template.example',
      apiKey: 'sk-template-openai',
      setActive: false,
    });

    const registrySnapshot = catRegistry.getAllConfigs();
    const originalConfig = catRegistry.tryGet('codex')?.config;
    assert.ok(originalConfig, 'codex config should exist in registry');
    const boundCatId = 'codex-template-root-bound-profile';
    catRegistry.register(boundCatId, {
      ...originalConfig,
      id: boundCatId,
      mentionPatterns: [`@${boundCatId}`],
      clientId: 'openai',
      accountRef: boundProfile.id,
      defaultModel: 'gpt-5.4',
    });

    const optionsSeen = [];
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke(_prompt, options) {
        optionsSeen.push(options ?? {});
        yield { type: 'done', catId: 'codex', timestamp: Date.now() };
      },
    };

    const deps = makeDeps();
    const previousTemplatePath = process.env.CAT_TEMPLATE_PATH;
    try {
      process.env.CAT_TEMPLATE_PATH = join(templateRoot, 'cat-template.json');
      await collect(
        invokeSingleCat(deps, {
          catId: boundCatId,
          service,
          prompt: 'test',
          userId: 'user-f127-active-template-fallback',
          threadId: 'thread-f127-active-template-fallback',
          isLastCat: true,
        }),
      );
    } finally {
      if (previousTemplatePath === undefined) delete process.env.CAT_TEMPLATE_PATH;
      else process.env.CAT_TEMPLATE_PATH = previousTemplatePath;
      restoreGlobalRoot();
      catRegistry.reset();
      for (const [id, config] of Object.entries(registrySnapshot)) {
        catRegistry.register(id, config);
      }
      await rmWithRetry(templateRoot);
    }

    const callbackEnv = optionsSeen[0]?.callbackEnv ?? {};
    assert.equal(callbackEnv.OPENAI_BASE_URL, 'https://api.template.example');
    assert.equal(callbackEnv.OPENAI_API_BASE, 'https://api.template.example');
    assert.equal(callbackEnv.OPENAI_API_KEY, 'sk-template-openai');
  });

  it('F161: resolves Anthropic account env templates before filtering accountEnv pass-through', async () => {
    const { createProviderProfile } = await import('./helpers/create-test-account.js');
    const root = await mkdtemp(join(tmpdir(), 'f161-anthropic-env-template-'));
    process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = root;
    process.env.HOME = root;
    const apiDir = join(root, 'packages', 'api');
    await mkdir(apiDir, { recursive: true });
    await writeFile(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - "packages/*"\n', 'utf-8');

    const boundProfile = await createProviderProfile(root, {
      provider: 'anthropic',
      name: 'anthropic-env-template',
      mode: 'api_key',
      authType: 'api_key',
      protocol: 'anthropic',
      apiKey: 'sk-custom-ant',
      setActive: false,
    });
    const accountsPath = join(root, '.cat-cafe', 'accounts.json');
    const accounts = JSON.parse(await readFile(accountsPath, 'utf-8'));
    accounts[boundProfile.id].envVars = {
      CUSTOM_TOKEN: '${api_key}',
      CUSTOM_BASE: '${base_url}',
      CUSTOM_BASE_MODEL: '${base_model}',
      CUSTOM_MODEL: '${model}',
    };
    accounts[boundProfile.id].baseUrl = 'https://anthropic-proxy.example/v1';
    await writeFile(accountsPath, `${JSON.stringify(accounts, null, 2)}\n`, 'utf-8');

    const registrySnapshot = catRegistry.getAllConfigs();
    const originalConfig = catRegistry.tryGet('opus')?.config;
    assert.ok(originalConfig, 'opus config should exist in registry');
    const boundCatId = 'opus-anthropic-env-template';
    catRegistry.register(boundCatId, {
      ...originalConfig,
      id: boundCatId,
      mentionPatterns: [`@${boundCatId}`],
      clientId: 'anthropic',
      accountRef: boundProfile.id,
      defaultModel: 'claude-opus-4-6',
    });

    const optionsSeen = [];
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke(_prompt, options) {
        optionsSeen.push(options ?? {});
        yield { type: 'done', catId: 'opus', timestamp: Date.now() };
      },
    };

    const deps = makeDeps();
    const previousCwd = process.cwd();
    const previousProxyEnabled = process.env.ANTHROPIC_PROXY_ENABLED;
    try {
      process.env.ANTHROPIC_PROXY_ENABLED = '0';
      process.chdir(apiDir);
      await collect(
        invokeSingleCat(deps, {
          catId: boundCatId,
          service,
          prompt: 'test anthropic template env',
          userId: 'user-f161-anthropic-env-template',
          threadId: 'thread-f161-anthropic-env-template',
          isLastCat: true,
        }),
      );
    } finally {
      process.chdir(previousCwd);
      if (previousProxyEnabled === undefined) delete process.env.ANTHROPIC_PROXY_ENABLED;
      else process.env.ANTHROPIC_PROXY_ENABLED = previousProxyEnabled;
      catRegistry.reset();
      for (const [id, config] of Object.entries(registrySnapshot)) {
        catRegistry.register(id, config);
      }
      await rmWithRetry(root);
    }

    const callbackEnv = optionsSeen[0]?.callbackEnv ?? {};
    assert.equal(callbackEnv.CAT_CAFE_ANTHROPIC_PROFILE_MODE, 'api_key');
    assert.equal(callbackEnv.CUSTOM_TOKEN, 'sk-custom-ant');
    assert.equal(callbackEnv.CUSTOM_BASE, 'https://anthropic-proxy.example/v1');
    assert.equal(callbackEnv.CUSTOM_BASE_MODEL, 'claude-opus-4-6');
    assert.equal(callbackEnv.CUSTOM_MODEL, 'claude-opus-4-6');
  });

  it('F127 P2: ignores unreadable CAT_TEMPLATE_PATH before switching account roots', async () => {
    const { createProviderProfile } = await import('./helpers/create-test-account.js');
    const staleTemplateRoot = await mkdtemp(join(tmpdir(), 'f127-stale-template-'));
    const isolatedRepoRoot = await mkdtemp(join(tmpdir(), 'f127-isolated-repo-'));
    const isolatedApiDir = join(isolatedRepoRoot, 'packages', 'api');
    await mkdir(isolatedApiDir, { recursive: true });
    await writeFile(join(isolatedRepoRoot, 'pnpm-workspace.yaml'), 'packages:\n  - "packages/*"\n', 'utf-8');

    const prevGlobalRoot = process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT;
    process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = staleTemplateRoot;
    await createProviderProfile(staleTemplateRoot, {
      provider: 'openai',
      name: 'stale-openai',
      mode: 'api_key',
      authType: 'api_key',
      protocol: 'openai',
      apiKey: 'sk-stale-openai',
      setActive: true,
    });
    // Switch global root to the isolated repo so the stale profile is invisible
    process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = isolatedRepoRoot;

    const optionsSeen = [];
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke(_prompt, options) {
        optionsSeen.push(options ?? {});
        yield { type: 'done', catId: 'codex', timestamp: Date.now() };
      },
    };

    const deps = makeDeps();
    const previousTemplatePath = process.env.CAT_TEMPLATE_PATH;
    const previousCwd = process.cwd();
    try {
      process.chdir(isolatedApiDir);
      process.env.CAT_TEMPLATE_PATH = join(staleTemplateRoot, 'missing-template.json');
      await collect(
        invokeSingleCat(deps, {
          catId: 'codex',
          service,
          prompt: 'test',
          userId: 'user-f127-unreadable-template',
          threadId: 'thread-f127-unreadable-template',
          isLastCat: true,
        }),
      );
    } finally {
      process.chdir(previousCwd);
      if (previousTemplatePath === undefined) delete process.env.CAT_TEMPLATE_PATH;
      else process.env.CAT_TEMPLATE_PATH = previousTemplatePath;
      if (prevGlobalRoot === undefined) delete process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT;
      else process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = prevGlobalRoot;
      await rmWithRetry(staleTemplateRoot);
      await rmWithRetry(isolatedRepoRoot);
    }

    const callbackEnv = optionsSeen[0]?.callbackEnv ?? {};
    assert.equal(callbackEnv.OPENAI_API_KEY, undefined);
    assert.equal(callbackEnv.OPENAI_BASE_URL, undefined);
    assert.equal(callbackEnv.OPENAI_API_BASE, undefined);
  });

  it('F127 P2: bootstrapped seed cats follow the current bootstrap binding after activation', async () => {
    const { bootstrapCatCatalog, resolveCatCatalogPath } = await import('../dist/config/cat-catalog-store.js');
    const { loadCatConfig, toAllCatConfigs } = await import('../dist/config/cat-config-loader.js');
    const { activateProviderProfile, createProviderProfile } = await import('./helpers/create-test-account.js');
    const root = await mkdtemp(join(tmpdir(), 'f127-seed-bootstrap-binding-'));
    const apiDir = join(root, 'packages', 'api');
    await mkdir(apiDir, { recursive: true });
    await writeFile(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - "packages/*"\n', 'utf-8');
    const templateRaw = await readFile(join(__dirname, '..', '..', '..', 'cat-template.json'), 'utf-8');
    await writeFile(join(root, 'cat-template.json'), templateRaw, 'utf-8');
    const prevGlobalRoot = process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT;
    process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = root;

    const activatedProfile = await createProviderProfile(root, {
      provider: 'openai',
      name: 'activated-openai',
      mode: 'api_key',
      authType: 'api_key',
      protocol: 'openai',
      baseUrl: 'https://api.activated.example',
      apiKey: 'sk-activated-openai',
      setActive: false,
    });

    bootstrapCatCatalog(root, join(root, 'cat-template.json'));
    // F171: bootstrapCatCatalog now creates empty catalogs; seed breeds from template.
    await seedCatalogBreeds(root);
    const catalogPath = resolveCatCatalogPath(root);
    const runtimeCatalog = JSON.parse(await readFile(catalogPath, 'utf-8'));
    const codexBreed = runtimeCatalog.breeds.find((breed) => breed.catId === 'codex');
    assert.equal(codexBreed?.variants[0]?.accountRef, 'codex');

    // clowder-ai#340: "activation" = updating the catalog variant's accountRef binding.
    // The old activate API was a no-op; explicitly bind the variant instead.
    const codexVariant = codexBreed?.variants[0];
    if (codexVariant) codexVariant.accountRef = activatedProfile.id;
    await writeFile(catalogPath, JSON.stringify(runtimeCatalog, null, 2), 'utf-8');

    const registrySnapshot = catRegistry.getAllConfigs();
    catRegistry.reset();
    for (const [id, config] of Object.entries(toAllCatConfigs(loadCatConfig(catalogPath)))) {
      catRegistry.register(id, config);
    }

    const optionsSeen = [];
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke(_prompt, options) {
        optionsSeen.push(options ?? {});
        yield { type: 'done', catId: 'codex', timestamp: Date.now() };
      },
    };

    const deps = makeDeps();
    const previousCwd = process.cwd();
    try {
      process.chdir(apiDir);
      await collect(
        invokeSingleCat(deps, {
          catId: 'codex',
          service,
          prompt: 'test',
          userId: 'user-f127-seed-bootstrap-binding',
          threadId: 'thread-f127-seed-bootstrap-binding',
          isLastCat: true,
        }),
      );
    } finally {
      process.chdir(previousCwd);
      catRegistry.reset();
      for (const [id, config] of Object.entries(registrySnapshot)) {
        catRegistry.register(id, config);
      }
      if (prevGlobalRoot === undefined) delete process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT;
      else process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = prevGlobalRoot;
      await rmWithRetry(root);
    }

    const callbackEnv = optionsSeen[0]?.callbackEnv ?? {};
    assert.equal(callbackEnv.CODEX_AUTH_MODE, 'api_key');
    assert.equal(callbackEnv.OPENAI_API_KEY, 'sk-activated-openai');
    assert.equal(callbackEnv.OPENAI_BASE_URL, 'https://api.activated.example');
    assert.equal(callbackEnv.OPENAI_API_BASE, 'https://api.activated.example');
  });

  it('keeps default Anthropic seed cats on builtin claude subscription when installer account coexists', async () => {
    const { bootstrapCatCatalog, resolveCatCatalogPath } = await import('../dist/config/cat-catalog-store.js');
    const { loadCatConfig, toAllCatConfigs } = await import('../dist/config/cat-config-loader.js');
    const root = await mkdtemp(join(tmpdir(), 'anthropic-seed-binding-'));
    const apiDir = join(root, 'packages', 'api');
    await mkdir(apiDir, { recursive: true });
    await mkdir(join(root, '.cat-cafe'), { recursive: true });
    await writeFile(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - "packages/*"\n', 'utf-8');
    const templateRaw = await readFile(join(__dirname, '..', '..', '..', 'cat-template.json'), 'utf-8');
    await writeFile(join(root, 'cat-template.json'), templateRaw, 'utf-8');
    await writeFile(
      join(root, '.cat-cafe', 'accounts.json'),
      JSON.stringify(
        {
          claude: { authType: 'oauth', models: ['claude-opus-4-6'] },
          'installer-anthropic': {
            authType: 'api_key',
            displayName: 'Installer Anthropic',
            baseUrl: 'https://proxy.example.dev',
          },
        },
        null,
        2,
      ),
      'utf-8',
    );
    await writeFile(
      join(root, '.cat-cafe', 'credentials.json'),
      JSON.stringify(
        {
          'installer-anthropic': { apiKey: 'sk-installer-anthropic' },
        },
        null,
        2,
      ),
      'utf-8',
    );

    const prevGlobalRoot = process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT;
    const prevHome = process.env.HOME;
    process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = root;
    process.env.HOME = root;
    bootstrapCatCatalog(root, join(root, 'cat-template.json'));
    // F171: bootstrapCatCatalog now creates empty catalogs; seed breeds from template.
    await seedCatalogBreeds(root);

    const registrySnapshot = catRegistry.getAllConfigs();
    catRegistry.reset();
    for (const [id, config] of Object.entries(toAllCatConfigs(loadCatConfig(resolveCatCatalogPath(root))))) {
      catRegistry.register(id, config);
    }

    const optionsSeen = [];
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke(_prompt, options) {
        optionsSeen.push(options ?? {});
        yield { type: 'done', catId: 'opus', timestamp: Date.now() };
      },
    };

    const deps = makeDeps();
    const previousCwd = process.cwd();
    const previousProxyEnabled = process.env.ANTHROPIC_PROXY_ENABLED;
    try {
      process.env.ANTHROPIC_PROXY_ENABLED = '0';
      process.chdir(apiDir);
      await collect(
        invokeSingleCat(deps, {
          catId: 'opus',
          service,
          prompt: 'test anthropic seed binding',
          userId: 'user-anthropic-seed-binding',
          threadId: 'thread-anthropic-seed-binding',
          isLastCat: true,
        }),
      );
    } finally {
      process.chdir(previousCwd);
      if (previousProxyEnabled === undefined) delete process.env.ANTHROPIC_PROXY_ENABLED;
      else process.env.ANTHROPIC_PROXY_ENABLED = previousProxyEnabled;
      if (prevGlobalRoot === undefined) delete process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT;
      else process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = prevGlobalRoot;
      if (prevHome === undefined) delete process.env.HOME;
      else process.env.HOME = prevHome;
      catRegistry.reset();
      for (const [id, config] of Object.entries(registrySnapshot)) {
        catRegistry.register(id, config);
      }
      await rmWithRetry(root);
    }

    const callbackEnv = optionsSeen[0]?.callbackEnv ?? {};
    assert.equal(callbackEnv.CAT_CAFE_ANTHROPIC_PROFILE_MODE, 'subscription');
    assert.equal(callbackEnv.CAT_CAFE_ANTHROPIC_API_KEY, undefined);
    assert.equal(callbackEnv.CAT_CAFE_ANTHROPIC_BASE_URL, undefined);
  });

  it('F127 P1: prefers member-bound openai profile over protocol active profile', async () => {
    const { createProviderProfile } = await import('./helpers/create-test-account.js');
    const root = await mkdtemp(join(tmpdir(), 'f127-openai-profile-'));
    process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = root;
    const apiDir = join(root, 'packages', 'api');
    await mkdir(apiDir, { recursive: true });
    await writeFile(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - "packages/*"\n', 'utf-8');
    setGlobalRoot(root);

    await createProviderProfile(root, {
      provider: 'openai',
      name: 'global-openai',
      mode: 'api_key',
      authType: 'api_key',
      protocol: 'openai',
      baseUrl: 'https://api.global.example',
      apiKey: 'sk-global-openai',
      setActive: true,
    });
    const boundProfile = await createProviderProfile(root, {
      provider: 'openai',
      name: 'bound-openai',
      mode: 'api_key',
      authType: 'api_key',
      protocol: 'openai',
      baseUrl: 'https://api.bound.example',
      apiKey: 'sk-bound-openai',
      models: ['gpt-5.4', 'claude-sonnet-4-6'],
      setActive: false,
    });

    const registrySnapshot = catRegistry.getAllConfigs();
    const originalConfig = catRegistry.tryGet('codex')?.config;
    assert.ok(originalConfig, 'codex config should exist in registry');
    const boundCatId = 'codex-bound-profile-test';
    catRegistry.register(boundCatId, {
      ...originalConfig,
      id: boundCatId,
      mentionPatterns: [`@${boundCatId}`],
      clientId: 'openai',
      accountRef: boundProfile.id,
      defaultModel: 'gpt-5.4',
    });

    const optionsSeen = [];
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke(_prompt, options) {
        optionsSeen.push(options ?? {});
        yield { type: 'done', catId: 'codex', timestamp: Date.now() };
      },
    };

    const deps = makeDeps();
    const previousCwd = process.cwd();
    const _previousEnvMcpPath = process.env.CAT_CAFE_MCP_SERVER_PATH;
    try {
      process.chdir(apiDir);
      delete process.env.CAT_CAFE_MCP_SERVER_PATH;
      await collect(
        invokeSingleCat(deps, {
          catId: boundCatId,
          service,
          prompt: 'test',
          userId: 'user-f127-openai-bound',
          threadId: 'thread-f127-openai-bound',
          isLastCat: true,
        }),
      );
    } finally {
      process.chdir(previousCwd);
      restoreGlobalRoot();
      catRegistry.reset();
      for (const [id, config] of Object.entries(registrySnapshot)) {
        catRegistry.register(id, config);
      }
      await rmWithRetry(root);
    }

    const callbackEnv = optionsSeen[0]?.callbackEnv ?? {};
    assert.equal(callbackEnv.CODEX_AUTH_MODE, 'api_key');
    assert.equal(callbackEnv.OPENAI_API_KEY, 'sk-bound-openai');
    assert.equal(callbackEnv.OPENAI_BASE_URL, 'https://api.bound.example');
    assert.equal(callbackEnv.OPENAI_API_BASE, 'https://api.bound.example');
  });

  it('F127 P1: explicit builtin codex bindings force oauth callback env', async () => {
    const root = await mkdtemp(join(tmpdir(), 'f127-openai-builtin-oauth-'));
    const apiDir = join(root, 'packages', 'api');
    await mkdir(apiDir, { recursive: true });
    await writeFile(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - "packages/*"\n', 'utf-8');

    // clowder-ai#340: Seed builtin codex account in global accounts store
    const globalCatCafe = join(testGlobalConfigRoot, '.cat-cafe');
    await mkdir(globalCatCafe, { recursive: true });
    await writeFile(
      join(globalCatCafe, 'accounts.json'),
      JSON.stringify({ codex: { authType: 'oauth', protocol: 'openai' } }, null, 2),
      'utf-8',
    );

    const originalCodexAuthMode = process.env.CODEX_AUTH_MODE;
    const originalOpenAIApiKey = process.env.OPENAI_API_KEY;
    const originalOpenAIBaseUrl = process.env.OPENAI_BASE_URL;
    const originalOpenAIApiBase = process.env.OPENAI_API_BASE;
    process.env.CODEX_AUTH_MODE = 'api_key';
    process.env.OPENAI_API_KEY = 'sk-global-openai';
    process.env.OPENAI_BASE_URL = 'https://api.global.example';
    process.env.OPENAI_API_BASE = 'https://api.global.example';

    const registrySnapshot = catRegistry.getAllConfigs();
    const originalConfig = catRegistry.tryGet('codex')?.config;
    assert.ok(originalConfig, 'codex config should exist in registry');
    const boundCatId = 'codex-builtin-oauth-test';
    catRegistry.register(boundCatId, {
      ...originalConfig,
      id: boundCatId,
      mentionPatterns: [`@${boundCatId}`],
      clientId: 'openai',
      accountRef: 'codex',
      defaultModel: 'gpt-5.4',
    });

    const optionsSeen = [];
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke(_prompt, options) {
        optionsSeen.push(options ?? {});
        yield { type: 'done', catId: 'codex', timestamp: Date.now() };
      },
    };

    const deps = makeDeps();
    const previousCwd = process.cwd();
    try {
      process.chdir(apiDir);
      await collect(
        invokeSingleCat(deps, {
          catId: boundCatId,
          service,
          prompt: 'test',
          userId: 'user-f127-openai-builtin-oauth',
          threadId: 'thread-f127-openai-builtin-oauth',
          isLastCat: true,
        }),
      );
    } finally {
      process.chdir(previousCwd);
      catRegistry.reset();
      for (const [id, config] of Object.entries(registrySnapshot)) {
        catRegistry.register(id, config);
      }
      if (originalCodexAuthMode === undefined) delete process.env.CODEX_AUTH_MODE;
      else process.env.CODEX_AUTH_MODE = originalCodexAuthMode;
      if (originalOpenAIApiKey === undefined) delete process.env.OPENAI_API_KEY;
      else process.env.OPENAI_API_KEY = originalOpenAIApiKey;
      if (originalOpenAIBaseUrl === undefined) delete process.env.OPENAI_BASE_URL;
      else process.env.OPENAI_BASE_URL = originalOpenAIBaseUrl;
      if (originalOpenAIApiBase === undefined) delete process.env.OPENAI_API_BASE;
      else process.env.OPENAI_API_BASE = originalOpenAIApiBase;
      await rmWithRetry(root);
    }

    const callbackEnv = optionsSeen[0]?.callbackEnv ?? {};
    assert.equal(callbackEnv.CODEX_AUTH_MODE, 'oauth');
    assert.equal(callbackEnv.OPENAI_API_KEY, undefined);
    assert.equal(callbackEnv.OPENAI_BASE_URL, undefined);
    assert.equal(callbackEnv.OPENAI_API_BASE, undefined);
  });

  for (const configurationSource of [undefined, 'native_tool']) {
    it(`first-run synthetic Codex binding inherits CLI provider config (${configurationSource ?? 'legacy'})`, async () => {
      const root = await mkdtemp(join(tmpdir(), 'first-run-codex-native-'));
      const apiDir = join(root, 'packages', 'api');
      await mkdir(apiDir, { recursive: true });
      await writeFile(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - "packages/*"\n', 'utf-8');
      const prevGlobalRoot = process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT;
      process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = root;
      const registrySnapshot = catRegistry.getAllConfigs();
      const originalConfig = catRegistry.tryGet('codex')?.config;
      assert.ok(originalConfig);
      const catId = 'first-run-native-codex';
      catRegistry.register(catId, {
        ...originalConfig,
        id: catId,
        mentionPatterns: [`@${catId}`],
        clientId: 'openai',
        accountRef: 'codex',
        defaultModel: 'gpt-5.4',
        ...(configurationSource ? { configurationSource } : {}),
      });
      const optionsSeen = [];
      const service = {
        l0CompilerFn: dummyL0CompilerFn,
        async *invoke(_prompt, options) {
          optionsSeen.push(options ?? {});
          yield { type: 'done', catId, timestamp: Date.now() };
        },
      };
      const previousCwd = process.cwd();
      try {
        process.chdir(apiDir);
        await collect(
          invokeSingleCat(makeDeps(), {
            catId,
            service,
            prompt: 'test',
            userId: 'first-run-native-user',
            threadId: 'first-run-native-thread',
            isLastCat: true,
          }),
        );
      } finally {
        process.chdir(previousCwd);
        catRegistry.reset();
        for (const [id, config] of Object.entries(registrySnapshot)) catRegistry.register(id, config);
        if (prevGlobalRoot === undefined) delete process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT;
        else process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = prevGlobalRoot;
        await rmWithRetry(root);
      }
      assert.equal(optionsSeen[0]?.callbackEnv?.CODEX_AUTH_MODE, configurationSource ? undefined : 'auto');
    });
  }

  it('F127 P1: keeps env-based codex auth untouched when no openai profile is explicitly configured', async () => {
    const root = await mkdtemp(join(tmpdir(), 'f127-openai-env-auth-'));
    const apiDir = join(root, 'packages', 'api');
    await mkdir(apiDir, { recursive: true });
    await writeFile(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - "packages/*"\n', 'utf-8');
    const prevGlobalRoot = process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT;
    process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = root;
    const registrySnapshot = catRegistry.getAllConfigs();
    const originalConfig = catRegistry.tryGet('codex')?.config;
    assert.ok(originalConfig, 'codex config should exist in registry');
    const { accountRef: _accountRef, ...unboundConfig } = originalConfig;
    const unboundCatId = 'codex-env-auth-test';
    catRegistry.register(unboundCatId, {
      ...unboundConfig,
      id: unboundCatId,
      mentionPatterns: [`@${unboundCatId}`],
      clientId: 'openai',
      defaultModel: 'gpt-5.4',
    });

    const optionsSeen = [];
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke(_prompt, options) {
        optionsSeen.push(options ?? {});
        yield { type: 'done', catId: 'codex', timestamp: Date.now() };
      },
    };

    const deps = makeDeps();
    const previousCwd = process.cwd();
    try {
      process.chdir(apiDir);
      await collect(
        invokeSingleCat(deps, {
          catId: unboundCatId,
          service,
          prompt: 'test',
          userId: 'user-f127-openai-env-auth',
          threadId: 'thread-f127-openai-env-auth',
          isLastCat: true,
        }),
      );
    } finally {
      process.chdir(previousCwd);
      catRegistry.reset();
      for (const [id, config] of Object.entries(registrySnapshot)) {
        catRegistry.register(id, config);
      }
      if (prevGlobalRoot === undefined) delete process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT;
      else process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = prevGlobalRoot;
      await rmWithRetry(root);
    }

    const callbackEnv = optionsSeen[0]?.callbackEnv ?? {};
    assert.equal(Object.hasOwn(callbackEnv, 'CODEX_AUTH_MODE'), false);
    assert.equal(callbackEnv.OPENAI_API_KEY, undefined);
    assert.equal(callbackEnv.OPENAI_BASE_URL, undefined);
    assert.equal(callbackEnv.OPENAI_API_BASE, undefined);
  });

  for (const bound of [false, true]) {
    it(`account store verdict blocks invocation without hiding its diagnostic (bound=${bound})`, async () => {
      const root = await mkdtemp(join(tmpdir(), 'invoke-malformed-account-'));
      const savedRoot = process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT;
      const registrySnapshot = catRegistry.getAllConfigs();
      const { accountRef: _ref, ...config } = catRegistry.tryGet('codex').config;
      const catId = 'account-verdict-fixture';
      catRegistry.register(catId, {
        ...config,
        id: catId,
        mentionPatterns: [`@${catId}`],
        ...(bound ? { accountRef: 'fixture' } : {}),
      });
      let invoked = 0;
      try {
        process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = root;
        await mkdir(join(root, '.cat-cafe'));
        await writeFile(join(root, '.cat-cafe/accounts.json'), '{');
        const messages = await collect(
          invokeSingleCat(makeDeps(), {
            catId,
            prompt: 'fixture',
            userId: 'fixture-owner',
            threadId: 'fixture-thread',
            isLastCat: true,
            service: {
              l0CompilerFn: dummyL0CompilerFn,
              async *invoke() {
                invoked++;
                yield { type: 'done', catId, timestamp: Date.now() };
              },
            },
          }),
        );
        assert.equal(invoked, 0, 'invalid store must never fall back to ambient CLI credentials');
        assert.ok(
          messages.some((message) => message.type === 'error' && /malformed account store/.test(message.error)),
          JSON.stringify(messages.filter((message) => message.type === 'error')),
        );
      } finally {
        if (savedRoot === undefined) delete process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT;
        else process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = savedRoot;
        catRegistry.reset();
        for (const [id, previous] of Object.entries(registrySnapshot)) catRegistry.register(id, previous);
        await rmWithRetry(root);
      }
    });
  }

  for (const authType of ['oauth', 'subscription', 'api_key']) {
    it(`credential family guard blocks ${authType} before service invocation`, async () => {
      const root = await mkdtemp(join(tmpdir(), 'invoke-foreign-account-'));
      const savedRoot = process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT;
      const registrySnapshot = catRegistry.getAllConfigs();
      const catId = 'foreign-account-fixture';
      catRegistry.register(catId, {
        ...catRegistry.tryGet('opus').config,
        id: catId,
        mentionPatterns: [`@${catId}`],
        clientId: 'anthropic',
        accountRef: 'claude',
      });
      let invoked = 0;
      try {
        process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = root;
        await mkdir(join(root, '.cat-cafe'));
        await writeFile(
          join(root, '.cat-cafe/accounts.json'),
          JSON.stringify({ claude: { authType, clientId: 'openai' } }),
        );
        await writeFile(
          join(root, '.cat-cafe/credentials.json'),
          JSON.stringify({ claude: { apiKey: 'FAKE_FOREIGN_KEY' } }),
        );
        const messages = await collect(
          invokeSingleCat(makeDeps(), {
            catId,
            prompt: 'fixture',
            userId: 'fixture-owner',
            threadId: 'fixture-thread',
            isLastCat: true,
            service: {
              l0CompilerFn: dummyL0CompilerFn,
              async *invoke() {
                invoked++;
                yield { type: 'done', catId, timestamp: Date.now() };
              },
            },
          }),
        );
        assert.equal(invoked, 0);
        assert.ok(messages.some((message) => message.type === 'error' && /identity.*incompatible/.test(message.error)));
      } finally {
        if (savedRoot === undefined) delete process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT;
        else process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = savedRoot;
        catRegistry.reset();
        for (const [id, config] of Object.entries(registrySnapshot)) catRegistry.register(id, config);
        await rmWithRetry(root);
      }
    });
  }

  it('F127 P1: preserves explicit bound-account failures instead of masking them as generic resolution errors', async () => {
    const root = await mkdtemp(join(tmpdir(), 'f127-bound-account-missing-'));
    const apiDir = join(root, 'packages', 'api');
    await mkdir(apiDir, { recursive: true });
    await writeFile(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - "packages/*"\n', 'utf-8');

    const registrySnapshot = catRegistry.getAllConfigs();
    const originalConfig = catRegistry.tryGet('codex')?.config;
    assert.ok(originalConfig, 'codex config should exist in registry');
    const boundCatId = 'codex-missing-bound-account-test';
    catRegistry.register(boundCatId, {
      ...originalConfig,
      id: boundCatId,
      mentionPatterns: [`@${boundCatId}`],
      clientId: 'openai',
      accountRef: 'missing-openai-account',
      defaultModel: 'gpt-5.4',
    });

    let invokeCount = 0;
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke() {
        invokeCount++;
        yield { type: 'done', catId: 'codex', timestamp: Date.now() };
      },
    };

    const deps = makeDeps();
    const previousCwd = process.cwd();
    try {
      process.chdir(apiDir);
      const messages = await collect(
        invokeSingleCat(deps, {
          catId: boundCatId,
          service,
          prompt: 'test missing bound account',
          userId: 'user-f127-bound-account-missing',
          threadId: 'thread-f127-bound-account-missing',
          isLastCat: true,
        }),
      );

      assert.equal(invokeCount, 0, 'service.invoke should not run when the explicitly bound account is missing');
      assert.ok(messages.some((m) => m.type === 'done'));
      assert.ok(
        messages.some((m) => m.type === 'error' && m.error === 'bound account "missing-openai-account" not found'),
        'should preserve the specific bound-account failure',
      );
      assert.equal(
        messages.some((m) => m.type === 'error' && /failed to resolve bound account/i.test(String(m.error))),
        false,
      );
    } finally {
      process.chdir(previousCwd);
      catRegistry.reset();
      for (const [id, config] of Object.entries(registrySnapshot)) {
        catRegistry.register(id, config);
      }
      await rmWithRetry(root);
    }
  });

  it('F127: ignores legacy api_key protocol metadata when the member explicitly selected the client', async () => {
    const { createProviderProfile } = await import('./helpers/create-test-account.js');
    const root = await mkdtemp(join(tmpdir(), 'f127-bound-mismatch-'));
    process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = root;
    const apiDir = join(root, 'packages', 'api');
    await mkdir(apiDir, { recursive: true });
    await writeFile(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - "packages/*"\n', 'utf-8');
    setGlobalRoot(root);

    const boundProfile = await createProviderProfile(root, {
      provider: 'openai',
      name: 'bound-openai',
      mode: 'api_key',
      authType: 'api_key',
      protocol: 'openai',
      baseUrl: 'https://api.bound.example',
      apiKey: 'sk-bound-openai',
      setActive: false,
    });

    const registrySnapshot = catRegistry.getAllConfigs();
    const originalConfig = catRegistry.tryGet('opencode')?.config;
    assert.ok(originalConfig, 'opencode config should exist in registry');
    const boundCatId = 'opencode-bound-mismatch-test';
    catRegistry.register(boundCatId, {
      ...originalConfig,
      id: boundCatId,
      mentionPatterns: [`@${boundCatId}`],
      clientId: 'opencode',
      accountRef: boundProfile.id,
      defaultModel: 'claude-sonnet-4-6',
    });

    let invokeCount = 0;
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke() {
        invokeCount++;
        yield { type: 'done', catId: 'opencode', timestamp: Date.now() };
      },
    };

    const deps = makeDeps();
    const previousCwd = process.cwd();
    try {
      process.chdir(apiDir);
      const messages = await collect(
        invokeSingleCat(deps, {
          catId: boundCatId,
          service,
          prompt: 'test',
          userId: 'user-f127-bound-mismatch',
          threadId: 'thread-f127-bound-mismatch',
          isLastCat: true,
        }),
      );
      assert.equal(invokeCount, 1, 'service.invoke should run when api_key profile is member-bound');
      assert.ok(messages.some((m) => m.type === 'done'));
      assert.equal(
        messages.some((m) => m.type === 'error' && /bound provider profile/i.test(String(m.error))),
        false,
      );
    } finally {
      process.chdir(previousCwd);
      restoreGlobalRoot();
      catRegistry.reset();
      for (const [id, config] of Object.entries(registrySnapshot)) {
        catRegistry.register(id, config);
      }
      await rmWithRetry(root);
    }
  });

  it('clowder-ai#329: rejects api_key account with no API key before spawning child process', async () => {
    const { createProviderProfile } = await import('./helpers/create-test-account.js');
    const root = await mkdtemp(join(tmpdir(), 'f329-missing-apikey-'));
    const apiDir = join(root, 'packages', 'api');
    await mkdir(apiDir, { recursive: true });
    await writeFile(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - "packages/*"\n', 'utf-8');

    // Create an api_key account WITHOUT providing an actual API key
    // (env fallback retired in #329 — no isolation needed)
    const noKeyProfile = await createProviderProfile(root, {
      provider: 'openai',
      name: 'no-key-account',
      mode: 'api_key',
      authType: 'api_key',
      protocol: 'openai',
      baseUrl: 'https://api.example.com',
      models: ['gpt-4o'],
    });

    const registrySnapshot = catRegistry.getAllConfigs();
    const originalConfig = catRegistry.tryGet('opencode')?.config;
    assert.ok(originalConfig, 'opencode config should exist in registry');
    const boundCatId = 'opencode-no-key-test';
    catRegistry.register(boundCatId, {
      ...originalConfig,
      id: boundCatId,
      mentionPatterns: [`@${boundCatId}`],
      clientId: 'opencode',
      accountRef: noKeyProfile.id,
      defaultModel: 'gpt-4o',
    });

    let invokeCount = 0;
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke() {
        invokeCount++;
        yield { type: 'done', catId: boundCatId, timestamp: Date.now() };
      },
    };

    const deps = makeDeps();
    const previousCwd = process.cwd();
    try {
      process.chdir(apiDir);
      const messages = await collect(
        invokeSingleCat(deps, {
          catId: boundCatId,
          service,
          prompt: 'test',
          userId: 'user-f329-no-key',
          threadId: 'thread-f329-no-key',
          isLastCat: true,
        }),
      );
      assert.equal(invokeCount, 0, 'service.invoke must NOT be called when API key is missing');
      const errorMsg = messages.find((m) => m.type === 'error');
      assert.ok(errorMsg, 'must emit an error message');
      assert.match(String(errorMsg.error), /no API key set/i, 'error must mention missing API key');
    } finally {
      process.chdir(previousCwd);
      catRegistry.reset();
      for (const [id, config] of Object.entries(registrySnapshot)) {
        catRegistry.register(id, config);
      }
      await rmWithRetry(root);
    }
  });

  it('F127: injects OPENROUTER_API_KEY for opencode members bound to openai api_key profiles', async () => {
    const { createProviderProfile } = await import('./helpers/create-test-account.js');
    const root = await mkdtemp(join(tmpdir(), 'f127-openrouter-key-injection-'));
    process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = root;
    const apiDir = join(root, 'packages', 'api');
    await mkdir(apiDir, { recursive: true });
    await writeFile(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - "packages/*"\n', 'utf-8');
    setGlobalRoot(root);

    const openrouterProfile = await createProviderProfile(root, {
      provider: 'openai',
      name: 'openrouter-openai',
      mode: 'api_key',
      authType: 'api_key',
      protocol: 'openai',
      baseUrl: 'https://openrouter.ai/api/v1',
      apiKey: 'sk-openrouter-key',
      setActive: false,
    });

    const registrySnapshot = catRegistry.getAllConfigs();
    const originalConfig = catRegistry.tryGet('opencode')?.config;
    assert.ok(originalConfig, 'opencode config should exist in registry');
    const boundCatId = 'opencode-openrouter-bound-test';
    catRegistry.register(boundCatId, {
      ...originalConfig,
      id: boundCatId,
      mentionPatterns: [`@${boundCatId}`],
      clientId: 'opencode',
      accountRef: openrouterProfile.id,
      defaultModel: 'openrouter/google/gemini-3-flash-preview',
    });

    const optionsSeen = [];
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke(_prompt, options) {
        optionsSeen.push(options ?? {});
        yield { type: 'done', catId: 'opencode', timestamp: Date.now() };
      },
    };

    const deps = makeDeps();
    const previousCwd = process.cwd();
    try {
      process.chdir(apiDir);
      const messages = await collect(
        invokeSingleCat(deps, {
          catId: boundCatId,
          service,
          prompt: 'test',
          userId: 'user-f127-openrouter-key-injection',
          threadId: 'thread-f127-openrouter-key-injection',
          isLastCat: true,
        }),
      );
      assert.ok(messages.some((m) => m.type === 'done'));
    } finally {
      process.chdir(previousCwd);
      restoreGlobalRoot();
      catRegistry.reset();
      for (const [id, config] of Object.entries(registrySnapshot)) {
        catRegistry.register(id, config);
      }
      await rmWithRetry(root);
    }

    const callbackEnv = optionsSeen[0]?.callbackEnv ?? {};
    assert.equal(callbackEnv.CAT_CAFE_EFFECTIVE_PROTOCOL, undefined);
    assert.equal(callbackEnv.OPENAI_BASE_URL, 'https://openrouter.ai/api/v1');
    assert.equal(callbackEnv.OPENAI_API_KEY, 'sk-openrouter-key');
    assert.equal(callbackEnv.OPENROUTER_API_KEY, 'sk-openrouter-key');
  });

  it('clowder-ai#223: unknown canonical provider/model without ocProviderName writes invocation-scoped OPENCODE_CONFIG and cleans it up', async () => {
    const mod = await import('../dist/domains/cats/services/agents/invocation/invoke-single-cat.js');
    mod._resetOpenCodeKnownModels(new Set(['anthropic/claude-opus-4-6']));
    const { createProviderProfile } = await import('./helpers/create-test-account.js');
    const root = await mkdtemp(join(tmpdir(), 'f189-opencode-custom-provider-'));
    process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = root;
    const apiDir = join(root, 'packages', 'api');
    await mkdir(apiDir, { recursive: true });
    await writeFile(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - "packages/*"\n', 'utf-8');

    const customProfile = await createProviderProfile(root, {
      provider: 'openai',
      name: 'maas-openai',
      mode: 'api_key',
      authType: 'api_key',
      protocol: 'openai',
      baseUrl: 'https://maas.example/v1',
      apiKey: 'sk-maas-key',
      models: ['maas/glm-5'],
      setActive: false,
    });
    const accountsPath = join(root, '.cat-cafe', 'accounts.json');
    const accounts = JSON.parse(await readFile(accountsPath, 'utf-8'));
    accounts[customProfile.id].modelAliases = { 'glm-5': 'upstream-glm-5' };
    await writeFile(accountsPath, `${JSON.stringify(accounts, null, 2)}\n`, 'utf-8');

    const registrySnapshot = catRegistry.getAllConfigs();
    const originalConfig = catRegistry.tryGet('opencode')?.config;
    assert.ok(originalConfig, 'opencode config should exist in registry');
    const boundCatId = 'opencode-maas-bound-test';
    catRegistry.register(boundCatId, {
      ...originalConfig,
      id: boundCatId,
      mentionPatterns: [`@${boundCatId}`],
      clientId: 'opencode',
      accountRef: customProfile.id,
      defaultModel: 'maas/glm-5',
    });

    const optionsSeen = [];
    let seenConfigPath;
    let seenRuntimeConfig;
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke(_prompt, options) {
        optionsSeen.push(options ?? {});
        seenConfigPath = options?.callbackEnv?.OPENCODE_CONFIG;
        assert.ok(seenConfigPath, 'custom provider should receive OPENCODE_CONFIG');
        seenRuntimeConfig = JSON.parse(await readFile(seenConfigPath, 'utf-8'));
        yield { type: 'done', catId: 'opencode', timestamp: Date.now() };
      },
    };

    const deps = makeDeps();
    const previousCwd = process.cwd();
    try {
      process.chdir(apiDir);
      const messages = await collect(
        invokeSingleCat(deps, {
          catId: boundCatId,
          service,
          prompt: 'test',
          userId: 'user-f189-opencode-custom-provider',
          threadId: 'thread-f189-opencode-custom-provider',
          isLastCat: true,
        }),
      );
      assert.ok(messages.some((m) => m.type === 'done'));
    } finally {
      process.chdir(previousCwd);
      mod._resetOpenCodeKnownModels(null);
      catRegistry.reset();
      for (const [id, config] of Object.entries(registrySnapshot)) {
        catRegistry.register(id, config);
      }
      await rmWithRetry(root);
    }

    const callbackEnv = optionsSeen[0]?.callbackEnv ?? {};
    assert.equal(callbackEnv.CAT_CAFE_EFFECTIVE_PROTOCOL, undefined);
    assert.equal(callbackEnv.CAT_CAFE_OC_API_KEY, 'sk-maas-key');
    assert.equal(callbackEnv.CAT_CAFE_OC_BASE_URL, 'https://maas.example/v1');
    assert.equal(seenRuntimeConfig?.model, 'maas/glm-5');
    assert.equal(seenRuntimeConfig?.provider?.maas?.npm, '@ai-sdk/openai-compatible');
    assert.deepStrictEqual(seenRuntimeConfig?.provider?.maas?.models, {
      'glm-5': { id: 'upstream-glm-5', name: 'glm-5' },
    });
    await assert.rejects(readFile(seenConfigPath, 'utf-8'));
  });

  for (const { label, baseUrl } of [
    { label: 'GLM v4', baseUrl: 'https://open.bigmodel.cn/api/paas/v4' },
    { label: 'GLM Coding Plan v4', baseUrl: 'https://api.z.ai/api/coding/paas/v4' },
  ]) {
    it(`clowder-ai#1113: ${label} OpenCode binding preserves versioned baseUrl`, async () => {
      const { createProviderProfile } = await import('./helpers/create-test-account.js');
      const root = await mkdtemp(join(tmpdir(), 'clowder1113-opencode-glm-v4-'));
      process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = root;
      const apiDir = join(root, 'packages', 'api');
      await mkdir(apiDir, { recursive: true });
      await writeFile(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - "packages/*"\n', 'utf-8');

      const customProfile = await createProviderProfile(root, {
        provider: 'openai',
        name: 'zhipu-api',
        mode: 'api_key',
        authType: 'api_key',
        protocol: 'openai',
        baseUrl,
        apiKey: 'sk-zhipu-key',
        models: ['zhipu/glm-4.6v'],
        setActive: false,
      });

      const registrySnapshot = catRegistry.getAllConfigs();
      const originalConfig = catRegistry.tryGet('opencode')?.config;
      assert.ok(originalConfig, 'opencode config should exist in registry');
      const boundCatId = `opencode-zhipu-${label.toLowerCase().replace(/\W+/g, '-')}`;
      catRegistry.register(boundCatId, {
        ...originalConfig,
        id: boundCatId,
        mentionPatterns: [`@${boundCatId}`],
        clientId: 'opencode',
        accountRef: customProfile.id,
        defaultModel: 'zhipu/glm-4.6v',
        provider: 'zhipu',
      });

      const optionsSeen = [];
      let seenConfigPath;
      let seenRuntimeConfig;
      const service = {
        l0CompilerFn: dummyL0CompilerFn,
        async *invoke(_prompt, options) {
          optionsSeen.push(options ?? {});
          seenConfigPath = options?.callbackEnv?.OPENCODE_CONFIG;
          assert.ok(seenConfigPath, 'GLM OpenCode binding should receive OPENCODE_CONFIG');
          seenRuntimeConfig = JSON.parse(await readFile(seenConfigPath, 'utf-8'));
          yield { type: 'done', catId: 'opencode', timestamp: Date.now() };
        },
      };

      const deps = makeDeps();
      const previousCwd = process.cwd();
      try {
        process.chdir(apiDir);
        const messages = await collect(
          invokeSingleCat(deps, {
            catId: boundCatId,
            service,
            prompt: 'test GLM v4 routing',
            userId: 'user-clowder1113-opencode-glm-v4',
            threadId: 'thread-clowder1113-opencode-glm-v4',
            isLastCat: true,
          }),
        );
        assert.ok(messages.some((m) => m.type === 'done'));
      } finally {
        process.chdir(previousCwd);
        catRegistry.reset();
        for (const [id, config] of Object.entries(registrySnapshot)) {
          catRegistry.register(id, config);
        }
        await rmWithRetry(root);
      }

      const callbackEnv = optionsSeen[0]?.callbackEnv ?? {};
      assert.equal(callbackEnv.CAT_CAFE_OC_API_KEY, 'sk-zhipu-key');
      assert.equal(callbackEnv.CAT_CAFE_OC_BASE_URL, baseUrl);
      assert.equal(seenRuntimeConfig?.model, 'zhipu/glm-4.6v');
      assert.equal(seenRuntimeConfig?.provider?.zhipu?.npm, '@ai-sdk/openai-compatible');
      assert.deepStrictEqual(seenRuntimeConfig?.provider?.zhipu?.models, { 'glm-4.6v': { name: 'glm-4.6v' } });
      await assert.rejects(readFile(seenConfigPath, 'utf-8'));
    });
  }

  it('clowder-ai#223: bare model + provider assembles composite model for custom provider routing', async () => {
    const { createProviderProfile } = await import('./helpers/create-test-account.js');
    const root = await mkdtemp(join(tmpdir(), 'f189-oc-bare-model-'));
    process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = root;
    const apiDir = join(root, 'packages', 'api');
    await mkdir(apiDir, { recursive: true });
    await writeFile(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - "packages/*"\n', 'utf-8');

    const customProfile = await createProviderProfile(root, {
      provider: 'openai',
      name: 'minimax-api',
      mode: 'api_key',
      authType: 'api_key',
      protocol: 'openai',
      baseUrl: 'https://api.minimax.io/v1',
      apiKey: 'sk-minimax-key',
      models: ['MiniMax-M2.7'],
      setActive: false,
    });

    const registrySnapshot = catRegistry.getAllConfigs();
    const originalConfig = catRegistry.tryGet('opencode')?.config;
    assert.ok(originalConfig, 'opencode config should exist in registry');
    const boundCatId = 'opencode-minimax-bare';
    catRegistry.register(boundCatId, {
      ...originalConfig,
      id: boundCatId,
      mentionPatterns: [`@${boundCatId}`],
      clientId: 'opencode',
      accountRef: customProfile.id,
      defaultModel: 'MiniMax-M2.7',
      provider: 'minimax',
    });

    let seenConfigPath;
    let seenRuntimeConfig;
    const optionsSeen = [];
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke(_prompt, options) {
        optionsSeen.push(options ?? {});
        seenConfigPath = options?.callbackEnv?.OPENCODE_CONFIG;
        assert.ok(seenConfigPath, 'bare model + ocProviderName should receive OPENCODE_CONFIG');
        seenRuntimeConfig = JSON.parse(await readFile(seenConfigPath, 'utf-8'));
        yield { type: 'done', catId: 'opencode', timestamp: Date.now() };
      },
    };

    const deps = makeDeps();
    const previousCwd = process.cwd();
    try {
      process.chdir(apiDir);
      const messages = await collect(
        invokeSingleCat(deps, {
          catId: boundCatId,
          service,
          prompt: 'test bare model routing',
          userId: 'user-f189-bare-model',
          threadId: 'thread-f189-bare-model',
          isLastCat: true,
        }),
      );
      assert.ok(messages.some((m) => m.type === 'done'));
    } finally {
      process.chdir(previousCwd);
      catRegistry.reset();
      for (const [id, config] of Object.entries(registrySnapshot)) {
        catRegistry.register(id, config);
      }
      await rmWithRetry(root);
    }

    const callbackEnv = optionsSeen[0]?.callbackEnv ?? {};
    assert.equal(callbackEnv.CAT_CAFE_ANTHROPIC_MODEL_OVERRIDE, 'minimax/MiniMax-M2.7');
    assert.equal(callbackEnv.CAT_CAFE_OC_API_KEY, 'sk-minimax-key');
    assert.equal(callbackEnv.CAT_CAFE_OC_BASE_URL, 'https://api.minimax.io/v1');
    assert.equal(seenRuntimeConfig?.model, 'minimax/MiniMax-M2.7');
    assert.equal(seenRuntimeConfig?.provider?.minimax?.npm, '@ai-sdk/openai-compatible');
    assert.ok(seenRuntimeConfig?.provider?.minimax?.models?.['MiniMax-M2.7']);
    await assert.rejects(readFile(seenConfigPath, 'utf-8'));
  });

  it('clowder-ai#223-fix: builtin ocProviderName with custom baseUrl still generates OPENCODE_CONFIG', async () => {
    // Regression: ocProviderName="anthropic" + baseUrl="https://api.minimax.io/v1"
    // was skipped by BUILTIN_OPENCODE_PROVIDERS guard, leaving opencode without custom config.
    const { createProviderProfile } = await import('./helpers/create-test-account.js');
    const root = await mkdtemp(join(tmpdir(), 'f189-builtin-ocprovider-'));
    const apiDir = join(root, 'packages', 'api');
    await mkdir(apiDir, { recursive: true });
    await writeFile(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - "packages/*"\n', 'utf-8');

    const customProfile = await createProviderProfile(root, {
      provider: 'anthropic',
      name: 'minimax-anthropic-compat',
      mode: 'api_key',
      authType: 'api_key',
      protocol: 'openai',
      baseUrl: 'https://api.minimax.io/v1',
      apiKey: 'sk-minimax-key',
      models: ['MiniMax-M2.7'],
      setActive: false,
    });

    const registrySnapshot = catRegistry.getAllConfigs();
    const originalConfig = catRegistry.tryGet('opencode')?.config;
    assert.ok(originalConfig, 'opencode config should exist in registry');
    const boundCatId = 'opencode-minimax-builtin-oc';
    catRegistry.register(boundCatId, {
      ...originalConfig,
      id: boundCatId,
      mentionPatterns: [`@${boundCatId}`],
      clientId: 'opencode',
      accountRef: customProfile.id,
      defaultModel: 'MiniMax-M2.7',
      provider: 'anthropic',
    });

    let seenConfigPath;
    let seenRuntimeConfig;
    const optionsSeen = [];
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke(_prompt, options) {
        optionsSeen.push(options ?? {});
        seenConfigPath = options?.callbackEnv?.OPENCODE_CONFIG;
        assert.ok(seenConfigPath, 'builtin ocProviderName + custom baseUrl must still receive OPENCODE_CONFIG');
        seenRuntimeConfig = JSON.parse(await readFile(seenConfigPath, 'utf-8'));
        yield { type: 'done', catId: 'opencode', timestamp: Date.now() };
      },
    };

    const deps = makeDeps();
    const previousCwd = process.cwd();
    try {
      process.chdir(apiDir);
      const messages = await collect(
        invokeSingleCat(deps, {
          catId: boundCatId,
          service,
          prompt: 'test builtin provider with custom baseUrl',
          userId: 'user-f189-builtin-fix',
          threadId: 'thread-f189-builtin-fix',
          isLastCat: true,
        }),
      );
      assert.ok(messages.some((m) => m.type === 'done'));
    } finally {
      process.chdir(previousCwd);
      catRegistry.reset();
      for (const [id, config] of Object.entries(registrySnapshot)) {
        catRegistry.register(id, config);
      }
      await rmWithRetry(root);
    }

    const callbackEnv = optionsSeen[0]?.callbackEnv ?? {};
    assert.equal(callbackEnv.CAT_CAFE_ANTHROPIC_MODEL_OVERRIDE, 'anthropic/MiniMax-M2.7');
    assert.ok(callbackEnv.OPENCODE_CONFIG, 'OPENCODE_CONFIG must be set for custom endpoint');
    assert.equal(callbackEnv.CAT_CAFE_OC_API_KEY, 'sk-minimax-key');
    assert.equal(callbackEnv.CAT_CAFE_OC_BASE_URL, 'https://api.minimax.io/v1');
    assert.equal(seenRuntimeConfig?.model, 'anthropic/MiniMax-M2.7');
    assert.ok(seenRuntimeConfig?.provider?.anthropic);
    assert.ok(seenRuntimeConfig?.provider?.anthropic?.models?.['MiniMax-M2.7']);
    await assert.rejects(readFile(seenConfigPath, 'utf-8'));
  });

  it('fix(#280): builtin ocProviderName without baseUrl still generates OPENCODE_CONFIG', async () => {
    const { createProviderProfile } = await import('./helpers/create-test-account.js');
    const root = await mkdtemp(join(tmpdir(), 'fix280-builtin-oc-provider-'));
    const apiDir = join(root, 'packages', 'api');
    await mkdir(apiDir, { recursive: true });
    await writeFile(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - "packages/*"\n', 'utf-8');

    const anthropicProfile = await createProviderProfile(root, {
      provider: 'anthropic',
      name: 'anthropic-api',
      mode: 'api_key',
      authType: 'api_key',
      protocol: 'anthropic',
      apiKey: 'sk-ant-test-key',
      models: ['claude-opus-4-6'],
      setActive: false,
    });

    const registrySnapshot = catRegistry.getAllConfigs();
    const originalConfig = catRegistry.tryGet('opencode')?.config;
    assert.ok(originalConfig, 'opencode config should exist in registry');
    const boundCatId = 'opencode-anthropic-builtin-test';
    catRegistry.register(boundCatId, {
      ...originalConfig,
      id: boundCatId,
      mentionPatterns: [`@${boundCatId}`],
      clientId: 'opencode',
      accountRef: anthropicProfile.id,
      defaultModel: 'claude-opus-4-6',
      provider: 'anthropic',
    });

    let seenConfigPath;
    let seenRuntimeConfig;
    const optionsSeen = [];
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke(_prompt, options) {
        optionsSeen.push(options ?? {});
        seenConfigPath = options?.callbackEnv?.OPENCODE_CONFIG;
        assert.ok(seenConfigPath, 'builtin ocProviderName should still receive OPENCODE_CONFIG');
        seenRuntimeConfig = JSON.parse(await readFile(seenConfigPath, 'utf-8'));
        yield { type: 'done', catId: 'opencode', timestamp: Date.now() };
      },
    };

    const deps = makeDeps();
    const previousCwd = process.cwd();
    try {
      process.chdir(apiDir);
      const messages = await collect(
        invokeSingleCat(deps, {
          catId: boundCatId,
          service,
          prompt: 'test builtin provider routing',
          userId: 'user-fix280',
          threadId: 'thread-fix280',
          isLastCat: true,
        }),
      );
      assert.ok(messages.some((m) => m.type === 'done'));
    } finally {
      process.chdir(previousCwd);
      catRegistry.reset();
      for (const [id, config] of Object.entries(registrySnapshot)) {
        catRegistry.register(id, config);
      }
      await rmWithRetry(root);
    }

    const callbackEnv = optionsSeen[0]?.callbackEnv ?? {};
    assert.equal(callbackEnv.CAT_CAFE_ANTHROPIC_MODEL_OVERRIDE, 'anthropic/claude-opus-4-6');
    assert.equal(callbackEnv.CAT_CAFE_OC_API_KEY, 'sk-ant-test-key');
    assert.equal(seenRuntimeConfig?.model, 'anthropic/claude-opus-4-6');
    assert.equal(seenRuntimeConfig?.provider?.anthropic?.npm, '@ai-sdk/anthropic');
    assert.ok(seenRuntimeConfig?.provider?.anthropic?.models?.['claude-opus-4-6']);
    await assert.rejects(readFile(seenConfigPath, 'utf-8'));
  });

  it('known model with mcpServerPath enters clowder-ai#223 gate for deterministic MCP injection', async () => {
    // When a model IS in the known-models set (so !knownModels.has(model) is false)
    // but resolveDefaultClaudeMcpServerPath() returns a path (mcpServerPath exists),
    // the || mcpServerPath branch should trigger clowder-ai#223 config generation.
    // This ensures known models get deterministic MCP in game sessions.
    const mod = await import('../dist/domains/cats/services/agents/invocation/invoke-single-cat.js');
    mod._resetOpenCodeKnownModels(new Set(['anthropic/claude-opus-4-6']));
    const { createProviderProfile } = await import('./helpers/create-test-account.js');
    const root = await mkdtemp(join(tmpdir(), 'mcp-known-model-'));
    const apiDir = join(root, 'packages', 'api');
    await mkdir(apiDir, { recursive: true });
    await writeFile(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - "packages/*"\n', 'utf-8');

    // Create fake mcp-server/dist/index.js so resolveDefaultClaudeMcpServerPath() finds it
    const mcpDir = join(root, 'packages', 'mcp-server', 'dist');
    await mkdir(mcpDir, { recursive: true });
    await writeFile(join(mcpDir, 'index.js'), '// stub mcp server', 'utf-8');
    for (const entry of ['collab.js', 'memory.js', 'signals.js', 'limb.js']) {
      await writeFile(join(mcpDir, entry), '// stub split server', 'utf-8');
    }

    const anthropicProfile = await createProviderProfile(root, {
      provider: 'anthropic',
      name: 'claude-api-mcp',
      mode: 'api_key',
      authType: 'api_key',
      protocol: 'anthropic',
      baseUrl: 'https://api.anthropic.com',
      apiKey: 'sk-ant-mcp-key',
      models: ['claude-opus-4-6'],
      setActive: false,
    });

    const registrySnapshot = catRegistry.getAllConfigs();
    const originalConfig = catRegistry.tryGet('opencode')?.config;
    assert.ok(originalConfig, 'opencode config should exist in registry');
    const boundCatId = 'opencode-mcp-known-model-test';
    catRegistry.register(boundCatId, {
      ...originalConfig,
      id: boundCatId,
      mentionPatterns: [`@${boundCatId}`],
      clientId: 'opencode',
      accountRef: anthropicProfile.id,
      defaultModel: 'anthropic/claude-opus-4-6',
      // Deliberately NO provider field — so hasExplicitOcProvider is false.
      // The test verifies the || mcpServerPath branch alone triggers config generation.
    });

    let seenConfigPath;
    let seenRuntimeConfig;
    const optionsSeen = [];
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke(_prompt, options) {
        optionsSeen.push(options ?? {});
        seenConfigPath = options?.callbackEnv?.OPENCODE_CONFIG;
        assert.ok(seenConfigPath, 'known model must still receive OPENCODE_CONFIG when mcpServerPath exists');
        try {
          seenRuntimeConfig = JSON.parse(await readFile(seenConfigPath, 'utf-8'));
        } catch {
          /* will be checked below */
        }
        yield { type: 'done', catId: 'opencode', timestamp: Date.now() };
      },
    };

    const deps = makeDeps();
    const previousCwd = process.cwd();
    try {
      process.chdir(apiDir);
      await collect(
        invokeSingleCat(deps, {
          catId: boundCatId,
          service,
          prompt: 'test known model with mcp injection',
          userId: 'user-mcp-known-model',
          threadId: 'thread-mcp-known-model',
          isLastCat: true,
        }),
      );
    } finally {
      process.chdir(previousCwd);
      mod._resetOpenCodeKnownModels(null);
      catRegistry.reset();
      for (const [id, config] of Object.entries(registrySnapshot)) {
        catRegistry.register(id, config);
      }
      await rmWithRetry(root);
    }

    const callbackEnv = optionsSeen[0]?.callbackEnv ?? {};
    assert.ok(callbackEnv.OPENCODE_CONFIG, 'OPENCODE_CONFIG must be set when mcpServerPath exists for known model');
    assert.equal(callbackEnv.CAT_CAFE_OC_API_KEY, 'sk-ant-mcp-key');
    assert.ok(seenRuntimeConfig, 'runtime config must be parseable');
    assert.ok(seenRuntimeConfig.mcp, 'runtime config must contain mcp section');
    assert.equal(seenRuntimeConfig.mcp['cat-cafe'], undefined, 'monolith must not be injected');
    const mcpCollab = seenRuntimeConfig.mcp['cat-cafe-collab'];
    assert.ok(mcpCollab, 'split server cat-cafe-collab expected');
    const { upstream, launchEnv } = openCodeDirectMcpContract(mcpCollab);

    assert.equal(upstream.command, process.execPath, 'the original split server retains the runtime Node binary');
    assert.equal(upstream.args.length, 1);
    assert.equal(upstream.args[0], fileURLToPath(import.meta.resolve('@cat-cafe/mcp-server/dist/collab.js')));
    for (const env of [launchEnv, upstream.env])
      for (const key of ['CAT_CAFE_API_URL', 'CAT_CAFE_INVOCATION_ID', 'CAT_CAFE_CALLBACK_TOKEN'])
        assert.equal(env[key], undefined, `the disk config must defer ${key} to the native config hook`);
    assert.ok(callbackEnv.CAT_CAFE_API_URL);
    assert.ok(callbackEnv.CAT_CAFE_INVOCATION_ID);
    assert.ok(callbackEnv.CAT_CAFE_CALLBACK_TOKEN);
    // Config file should be cleaned up after invocation
    await assert.rejects(readFile(seenConfigPath, 'utf-8'));
  });

  it(
    'known model with CAT_CAFE_MCP_SERVER_PATH enters clowder-ai#223 gate without default candidates',
    { concurrency: false },
    async () => {
      const mod = await import('../dist/domains/cats/services/agents/invocation/invoke-single-cat.js');
      mod._resetOpenCodeKnownModels(new Set(['anthropic/claude-opus-4-6']));
      const { createProviderProfile } = await import('./helpers/create-test-account.js');
      const root = await mkdtemp(join(tmpdir(), 'mcp-env-known-model-'));
      const apiDir = join(root, 'packages', 'api');
      const externalMcpDir = join(root, 'tmp-mcp');
      await mkdir(apiDir, { recursive: true });
      await mkdir(externalMcpDir, { recursive: true });
      await writeFile(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - "packages/*"\n', 'utf-8');
      const envMcpPath = join(externalMcpDir, 'index.js');
      await writeFile(envMcpPath, '// stub mcp server from env', 'utf-8');
      for (const entry of ['collab.js', 'memory.js', 'signals.js', 'limb.js']) {
        await writeFile(join(externalMcpDir, entry), '// stub split server', 'utf-8');
      }

      const anthropicProfile = await createProviderProfile(root, {
        provider: 'anthropic',
        name: 'claude-api-mcp-env',
        mode: 'api_key',
        authType: 'api_key',
        protocol: 'anthropic',
        baseUrl: 'https://api.anthropic.com',
        apiKey: 'sk-ant-mcp-env-key',
        models: ['claude-opus-4-6'],
        setActive: false,
      });

      const registrySnapshot = catRegistry.getAllConfigs();
      const originalConfig = catRegistry.tryGet('opencode')?.config;
      assert.ok(originalConfig, 'opencode config should exist in registry');
      const boundCatId = 'opencode-mcp-env-known-model-test';
      catRegistry.register(boundCatId, {
        ...originalConfig,
        id: boundCatId,
        mentionPatterns: [`@${boundCatId}`],
        clientId: 'opencode',
        accountRef: anthropicProfile.id,
        defaultModel: 'anthropic/claude-opus-4-6',
      });

      let seenConfigPath;
      let seenRuntimeConfig;
      const optionsSeen = [];
      const service = {
        l0CompilerFn: dummyL0CompilerFn,
        async *invoke(_prompt, options) {
          optionsSeen.push(options ?? {});
          seenConfigPath = options?.callbackEnv?.OPENCODE_CONFIG;
          assert.ok(
            seenConfigPath,
            'known model must still receive OPENCODE_CONFIG when CAT_CAFE_MCP_SERVER_PATH is set',
          );
          try {
            seenRuntimeConfig = JSON.parse(await readFile(seenConfigPath, 'utf-8'));
          } catch {
            /* checked below */
          }
          yield { type: 'done', catId: 'opencode', timestamp: Date.now() };
        },
      };

      const deps = makeDeps();
      const previousCwd = process.cwd();
      const previousEnvMcpPath = process.env.CAT_CAFE_MCP_SERVER_PATH;
      try {
        process.chdir(apiDir);
        process.env.CAT_CAFE_MCP_SERVER_PATH = envMcpPath;
        await collect(
          invokeSingleCat(deps, {
            catId: boundCatId,
            service,
            prompt: 'test known model with env mcp injection',
            userId: 'user-mcp-env-known-model',
            threadId: 'thread-mcp-env-known-model',
            isLastCat: true,
          }),
        );
      } finally {
        process.chdir(previousCwd);
        if (previousEnvMcpPath === undefined) delete process.env.CAT_CAFE_MCP_SERVER_PATH;
        else process.env.CAT_CAFE_MCP_SERVER_PATH = previousEnvMcpPath;
        mod._resetOpenCodeKnownModels(null);
        catRegistry.reset();
        for (const [id, config] of Object.entries(registrySnapshot)) {
          catRegistry.register(id, config);
        }
        await rmWithRetry(root);
      }

      const callbackEnv = optionsSeen[0]?.callbackEnv ?? {};
      assert.ok(
        callbackEnv.OPENCODE_CONFIG,
        'OPENCODE_CONFIG must be set when CAT_CAFE_MCP_SERVER_PATH exists for known model',
      );
      assert.equal(callbackEnv.CAT_CAFE_OC_API_KEY, 'sk-ant-mcp-env-key');
      assert.ok(seenRuntimeConfig, 'runtime config must be parseable');
      assert.ok(seenRuntimeConfig.mcp, 'runtime config must contain mcp section');
      assert.equal(seenRuntimeConfig.mcp['cat-cafe'], undefined, 'monolith must not be injected');
      const mcpCollab = seenRuntimeConfig.mcp['cat-cafe-collab'];
      assert.ok(mcpCollab, 'split server cat-cafe-collab expected');
      const { upstream, launchEnv } = openCodeDirectMcpContract(mcpCollab);

      assert.equal(upstream.command, process.execPath);
      assert.deepEqual(
        upstream.args,
        [fileURLToPath(import.meta.resolve('@cat-cafe/mcp-server/dist/collab.js'))],
        'managed execution uses the API package even with an explicit MCP discovery path',
      );
      for (const env of [launchEnv, upstream.env])
        for (const key of ['CAT_CAFE_API_URL', 'CAT_CAFE_INVOCATION_ID', 'CAT_CAFE_CALLBACK_TOKEN'])
          assert.equal(env[key], undefined, `the disk config must defer ${key} to the native config hook`);
      assert.ok(callbackEnv.CAT_CAFE_API_URL);
      assert.ok(callbackEnv.CAT_CAFE_INVOCATION_ID);
      assert.ok(callbackEnv.CAT_CAFE_CALLBACK_TOKEN);
      await assert.rejects(readFile(seenConfigPath, 'utf-8'));
    },
  );

  // F203 Phase I AC-I4: subscription/unresolved OpenCode path gets instructions-only L0 config
  it('F203-I: OpenCode subscription path → full runtime config (MCP + L0) + no API key injection', async () => {
    const { createProviderProfile } = await import('./helpers/create-test-account.js');
    const root = await mkdtemp(join(tmpdir(), 'f203-subscription-oc-'));
    const apiDir = join(root, 'packages', 'api');
    await mkdir(apiDir, { recursive: true });
    await writeFile(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - "packages/*"\n', 'utf-8');
    const mcpDir = join(root, 'packages', 'mcp-server', 'dist');
    await mkdir(mcpDir, { recursive: true });
    await writeFile(join(mcpDir, 'index.js'), '// stub mcp server', 'utf-8');
    for (const entry of ['collab.js', 'memory.js', 'signals.js', 'limb.js']) {
      await writeFile(join(mcpDir, entry), '// stub split server', 'utf-8');
    }

    // OpenCode owns this native subscription; the model provider is Anthropic.
    const subscriptionProfile = await createProviderProfile(root, {
      clientId: 'opencode',
      provider: 'anthropic',
      name: 'claude-subscription',
      mode: 'subscription',
      authType: 'subscription',
      protocol: 'anthropic',
      baseUrl: '',
      apiKey: '',
      models: ['claude-opus-4-6'],
      setActive: false,
    });

    const registrySnapshot = catRegistry.getAllConfigs();
    const originalConfig = catRegistry.tryGet('opencode')?.config;
    assert.ok(originalConfig);
    const boundCatId = 'opencode-subscription-test';
    catRegistry.register(boundCatId, {
      ...originalConfig,
      id: boundCatId,
      mentionPatterns: [`@${boundCatId}`],
      clientId: 'opencode',
      accountRef: subscriptionProfile.id,
      defaultModel: 'anthropic/claude-opus-4-6',
    });

    const optionsSeen = [];
    let seenRuntimeConfig;
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke(_prompt, options) {
        optionsSeen.push(options ?? {});
        const configPath = options?.callbackEnv?.OPENCODE_CONFIG;
        if (configPath) {
          seenRuntimeConfig = JSON.parse(await readFile(configPath, 'utf-8'));
        }
        yield { type: 'done', catId: 'opencode', timestamp: Date.now() };
      },
    };

    const deps = makeDeps();
    const previousCwd = process.cwd();
    try {
      process.chdir(apiDir);
      await collect(
        invokeSingleCat(deps, {
          catId: boundCatId,
          service,
          prompt: 'test subscription opencode path',
          userId: 'user-f203-subscription',
          threadId: 'thread-f203-subscription',
          isLastCat: true,
        }),
      );

      const callbackEnv = optionsSeen[0]?.callbackEnv ?? {};
      // Non-api_key auth gets full runtime config (MCP + L0 + model routing)
      // but signals instructions-only so buildEnv preserves native auth
      assert.ok(callbackEnv.OPENCODE_CONFIG, 'subscription path must get OPENCODE_CONFIG with MCP + L0');
      assert.strictEqual(
        callbackEnv.CAT_CAFE_OC_INSTRUCTIONS_ONLY,
        '1',
        'non-api_key must signal instructions-only to preserve native auth',
      );
      // Non-api_key: no credential injection (auth handled natively by OpenCode)
      assert.strictEqual(callbackEnv.CAT_CAFE_OC_API_KEY, undefined, 'no API key for non-api_key auth');
      assert.strictEqual(
        callbackEnv.CAT_CAFE_ANTHROPIC_PROFILE_MODE,
        'subscription',
        'must pass subscription profile mode',
      );
      const runtimeConfig = seenRuntimeConfig;
      assert.ok(runtimeConfig, 'fake service must observe runtime config before cleanup');
      assert.equal(runtimeConfig.model, 'anthropic/claude-opus-4-6', 'model routing must stay in runtime config');
      assert.ok(runtimeConfig.provider?.anthropic, 'provider routing must stay in runtime config');
      assert.equal(
        runtimeConfig.provider.anthropic.options.apiKey,
        undefined,
        'non-api_key runtime config must not reference missing CAT_CAFE_OC_API_KEY',
      );
      assert.equal(
        runtimeConfig.provider.anthropic.options.baseURL,
        undefined,
        'non-api_key runtime config must not reference missing CAT_CAFE_OC_BASE_URL',
      );
      assert.equal(runtimeConfig.mcp?.['cat-cafe'], undefined, 'monolith must not be injected for subscription path');
      assert.ok(
        runtimeConfig.mcp?.['cat-cafe-collab'],
        'split server cat-cafe-collab must be present for subscription path',
      );
    } finally {
      process.chdir(previousCwd);
      catRegistry.reset();
      for (const [id, config] of Object.entries(registrySnapshot)) {
        catRegistry.register(id, config);
      }
      await rmWithRetry(root);
    }
  });

  it('#1329/#1359: bare OpenCode native subscription binds the window at the Clowder AI layer and supplies no limit block', async () => {
    const root = await mkdtemp(join(tmpdir(), 'context-binding-native-oc-'));
    const apiDir = join(root, 'packages', 'api');
    await mkdir(apiDir, { recursive: true });
    await writeFile(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - "packages/*"\n', 'utf-8');

    const registrySnapshot = catRegistry.getAllConfigs();
    const originalConfig = catRegistry.tryGet('opencode')?.config;
    assert.ok(originalConfig);
    const boundCatId = 'opencode-native-capacity-test';
    catRegistry.register(boundCatId, {
      ...originalConfig,
      id: boundCatId,
      mentionPatterns: [`@${boundCatId}`],
      clientId: 'opencode',
      provider: undefined,
      accountRef: undefined,
      defaultModel: 'claude-opus-4-6',
      contextWindow: undefined,
    });

    const optionsSeen = [];
    const callOrder = [];
    let seenPrompt;
    const { SessionChainStore } = await import('../dist/domains/cats/services/stores/ports/SessionChainStore.js');
    const sessionChainStore = new SessionChainStore();
    const active = sessionChainStore.create({
      cliSessionId: 'cli-native-capacity-old',
      threadId: 'thread-native-capacity',
      catId: boundCatId,
      userId: 'user-native-capacity',
    });
    sessionChainStore.update(active.id, {
      contextHealth: {
        usedTokens: 900_000,
        windowTokens: 1_000_000,
        fillRatio: 0.9,
        source: 'exact',
        usedFrom: 'last_turn',
        measuredAt: Date.now(),
      },
    });
    const sessionSealer = {
      async reconcileStuck() {
        return 0;
      },
      async requestSeal({ sessionId, reason }) {
        callOrder.push(['requestSeal', reason]);
        sessionChainStore.update(sessionId, { status: 'sealing', sealReason: reason });
        return { accepted: true, status: 'sealing', sessionId };
      },
      async finalize({ sessionId }) {
        callOrder.push(['finalize']);
        sessionChainStore.update(sessionId, { status: 'sealed' });
      },
    };
    let seenRuntimeConfig;
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      contextCapability() {
        return {
          provider: 'opencode',
          carrier: 'run_json',
          reportsRuntimeWindow: false,
          authoritativeUsage: true,
          usageTelemetry: 'available',
          nativeWindowControl: true,
          nativeCompressionControl: true,
          observesCompression: false,
          reason: 'OpenCode test carrier',
        };
      },
      async *invoke(prompt, options) {
        callOrder.push(['invoke']);
        seenPrompt = prompt;
        optionsSeen.push(options ?? {});
        const configPath = options?.callbackEnv?.OPENCODE_CONFIG;
        if (configPath) seenRuntimeConfig = JSON.parse(await readFile(configPath, 'utf-8'));
        yield { type: 'done', catId: boundCatId, timestamp: Date.now() };
      },
    };

    const previousCwd = process.cwd();
    try {
      process.chdir(apiDir);
      const deps = makeDeps();
      deps.sessionManager.get = async () => 'cli-native-capacity-old';
      deps.sessionManager.delete = async () => {
        callOrder.push(['clearProviderSession']);
      };
      await collect(
        invokeSingleCat(
          { ...deps, sessionChainStore, sessionSealer },
          {
            catId: boundCatId,
            service,
            prompt: 'resume-only current delta',
            rebuildPromptAfterSessionSeal: async () => {
              callOrder.push(['rebuildPrompt']);
              return '[Previous Session Summary]\nactive-session history\n\nresume-only current delta';
            },
            userId: 'user-native-capacity',
            threadId: 'thread-native-capacity',
            isLastCat: true,
          },
        ),
      );

      assert.ok(seenRuntimeConfig, 'provider must observe a per-invocation runtime config');
      assert.equal(seenRuntimeConfig.model, 'anthropic/claude-opus-4-6');
      const nativeEntry = seenRuntimeConfig.provider?.anthropic?.models?.['claude-opus-4-6'];
      assert.ok(nativeEntry, 'the native model must still be registered in the runtime config');
      assert.equal(nativeEntry.name, 'claude-opus-4-6');
      assert.equal(nativeEntry.limit, undefined, 'no limit block may be supplied at this layer');
      assert.equal(seenRuntimeConfig.$schema, 'https://opencode.ai/config.json');
      // The invocation window is still bound at the Clowder AI layer, where it
      // drives context health and session handoff.
      assert.equal(optionsSeen[0]?.contextCapacity?.windowTokens, 1_000_000);
      assert.equal(optionsSeen[0]?.contextCapacity?.inputCeilingTokens, 984_000);
      assert.equal(optionsSeen[0]?.contextCapacity?.actionable, true);
      assertStagingPromptContract(seenPrompt, '#1329 native OpenCode capacity binding');
      assert.ok(seenPrompt.endsWith('resume-only current delta'));
      assert.ok(!seenPrompt.includes('[Previous Session Summary]'));
      assert.ok(!seenPrompt.includes('active-session history'));
      assert.deepEqual(callOrder, [['invoke']]);
    } finally {
      process.chdir(previousCwd);
      catRegistry.reset();
      for (const [id, config] of Object.entries(registrySnapshot)) catRegistry.register(id, config);
      await rmWithRetry(root);
    }
  });

  // F203 Phase I: compile fail-closed — throwing l0CompilerFn aborts invocation
  it('F203-I: OpenCode compile failure → fail-closed, service.invoke never called', async () => {
    const { createProviderProfile } = await import('./helpers/create-test-account.js');
    const root = await mkdtemp(join(tmpdir(), 'f203-fail-closed-'));
    const apiDir = join(root, 'packages', 'api');
    await mkdir(apiDir, { recursive: true });
    await writeFile(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - "packages/*"\n', 'utf-8');

    const anthropicProfile = await createProviderProfile(root, {
      provider: 'anthropic',
      name: 'claude-api-fail-closed',
      mode: 'api_key',
      authType: 'api_key',
      protocol: 'anthropic',
      baseUrl: 'https://api.anthropic.com',
      apiKey: 'sk-ant-fail-closed-key',
      models: ['claude-opus-4-6'],
      setActive: false,
    });

    const registrySnapshot = catRegistry.getAllConfigs();
    const originalConfig = catRegistry.tryGet('opencode')?.config;
    assert.ok(originalConfig);
    const boundCatId = 'opencode-fail-closed-test';
    catRegistry.register(boundCatId, {
      ...originalConfig,
      id: boundCatId,
      mentionPatterns: [`@${boundCatId}`],
      clientId: 'opencode',
      accountRef: anthropicProfile.id,
      defaultModel: 'anthropic/claude-opus-4-6',
    });

    let invokedService = false;
    const service = {
      // Throwing l0CompilerFn — simulates compile failure
      l0CompilerFn: async () => {
        throw new Error('deliberate L0 compile failure');
      },
      async *invoke() {
        invokedService = true;
        yield { type: 'done', catId: 'opencode', timestamp: Date.now() };
      },
    };

    const deps = makeDeps();
    const previousCwd = process.cwd();
    try {
      process.chdir(apiDir);
      // invokeSingleCat catches internal errors and yields them as events
      // (it doesn't reject — it's an async generator with internal error handling).
      const msgs = await collect(
        invokeSingleCat(deps, {
          catId: boundCatId,
          service,
          prompt: 'test compile failure',
          userId: 'user-f203-fail-closed',
          threadId: 'thread-f203-fail-closed',
          isLastCat: true,
        }),
      );
      // Verify error event contains F203 fail-closed message
      const _errorMsgs = msgs.filter(
        (m) =>
          m.type === 'error' ||
          (m.type === 'system_info' && typeof m.content === 'string' && m.content.includes('F203')),
      );
      const allContent = msgs.map((m) => m.error || m.content || '').join('\n');
      assert.ok(
        allContent.includes('F203 fail-closed') || allContent.includes('deliberate L0 compile failure'),
        `must contain F203 fail-closed or compile error in events, got: ${msgs.map((m) => m.type).join(',')}`,
      );
      // service.invoke() must NOT have been called — no naked invocation
      assert.strictEqual(invokedService, false, 'service.invoke must not run when L0 compile fails');
    } finally {
      process.chdir(previousCwd);
      catRegistry.reset();
      for (const [id, config] of Object.entries(registrySnapshot)) {
        catRegistry.register(id, config);
      }
      await rmWithRetry(root);
    }
  });

  it('issue #1208/#1359: known native OpenCode model receives a schema-valid, limit-free runtime config', async () => {
    const mod = await import('../dist/domains/cats/services/agents/invocation/invoke-single-cat.js');
    mod._resetOpenCodeKnownModels(new Set(['anthropic/claude-opus-4-6']));
    const { createProviderProfile } = await import('./helpers/create-test-account.js');
    const root = await mkdtemp(join(tmpdir(), 'fix280-known-legacy-model-'));
    const apiDir = join(root, 'packages', 'api');
    await mkdir(apiDir, { recursive: true });
    await writeFile(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - "packages/*"\n', 'utf-8');

    const anthropicProfile = await createProviderProfile(root, {
      provider: 'anthropic',
      name: 'claude-api-known',
      mode: 'api_key',
      authType: 'api_key',
      protocol: 'anthropic',
      baseUrl: 'https://api.anthropic.com',
      apiKey: 'sk-ant-known-key',
      models: ['claude-opus-4-6'],
      setActive: false,
    });

    const registrySnapshot = catRegistry.getAllConfigs();
    const originalConfig = catRegistry.tryGet('opencode')?.config;
    assert.ok(originalConfig, 'opencode config should exist in registry');
    const boundCatId = 'opencode-known-legacy-model-test';
    catRegistry.register(boundCatId, {
      ...originalConfig,
      id: boundCatId,
      mentionPatterns: [`@${boundCatId}`],
      clientId: 'opencode',
      accountRef: anthropicProfile.id,
      defaultModel: 'anthropic/claude-opus-4-6',
      contextWindow: 256_000,
    });

    const optionsSeen = [];
    let seenRuntimeConfig;
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke(_prompt, options) {
        optionsSeen.push(options ?? {});
        const configPath = options?.callbackEnv?.OPENCODE_CONFIG;
        assert.ok(configPath, 'known native model must receive an invocation-scoped runtime config');
        seenRuntimeConfig = JSON.parse(await readFile(configPath, 'utf-8'));
        yield { type: 'done', catId: 'opencode', timestamp: Date.now() };
      },
    };

    const deps = makeDeps();
    const previousCwd = process.cwd();
    const previousEnvMcpPath = process.env.CAT_CAFE_MCP_SERVER_PATH;
    try {
      process.chdir(apiDir);
      delete process.env.CAT_CAFE_MCP_SERVER_PATH;
      await collect(
        invokeSingleCat(deps, {
          catId: boundCatId,
          service,
          prompt: 'test known legacy model skip',
          userId: 'user-fix280-known-legacy',
          threadId: 'thread-fix280-known-legacy',
          isLastCat: true,
        }),
      );
    } finally {
      process.chdir(previousCwd);
      if (previousEnvMcpPath === undefined) delete process.env.CAT_CAFE_MCP_SERVER_PATH;
      else process.env.CAT_CAFE_MCP_SERVER_PATH = previousEnvMcpPath;
      mod._resetOpenCodeKnownModels(null);
      catRegistry.reset();
      for (const [id, config] of Object.entries(registrySnapshot)) {
        catRegistry.register(id, config);
      }
      await rmWithRetry(root);
    }

    const callbackEnv = optionsSeen[0]?.callbackEnv ?? {};
    assert.ok(callbackEnv.OPENCODE_CONFIG);
    assert.equal(callbackEnv.CAT_CAFE_OC_INSTRUCTIONS_ONLY, undefined);
    const knownEntry = seenRuntimeConfig?.provider?.anthropic?.models?.['claude-opus-4-6'];
    assert.ok(knownEntry, 'the known native model must still be registered');
    assert.equal(knownEntry.limit, undefined, 'no limit block may be supplied at this layer');
    assert.equal(seenRuntimeConfig?.$schema, 'https://opencode.ai/config.json');
    assert.ok(seenRuntimeConfig?.provider?.anthropic?.options, 'provider options must survive');
  });

  it('clowder-ai#223-P1: provider takes priority over parseOpenCodeModel for namespaced models', async () => {
    // Regression (砚砚 review): defaultModel="z-ai/glm-4.7" + provider="openrouter"
    // parseOpenCodeModel parses "z-ai" as providerName, but the real provider is "openrouter".
    // provider must take priority when set — the "/" in the model is a namespace separator.
    const { createProviderProfile } = await import('./helpers/create-test-account.js');
    const root = await mkdtemp(join(tmpdir(), 'f189-namespace-priority-'));
    const apiDir = join(root, 'packages', 'api');
    await mkdir(apiDir, { recursive: true });
    await writeFile(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - "packages/*"\n', 'utf-8');

    const orProfile = await createProviderProfile(root, {
      provider: 'anthropic',
      name: 'openrouter-profile',
      mode: 'api_key',
      authType: 'api_key',
      protocol: 'openai',
      baseUrl: 'https://openrouter.ai/api',
      apiKey: 'sk-or-key',
      models: ['z-ai/glm-4.7'],
      setActive: false,
    });

    const registrySnapshot = catRegistry.getAllConfigs();
    const originalConfig = catRegistry.tryGet('opencode')?.config;
    assert.ok(originalConfig, 'opencode config should exist in registry');
    const boundCatId = 'opencode-or-namespace';
    catRegistry.register(boundCatId, {
      ...originalConfig,
      id: boundCatId,
      mentionPatterns: [`@${boundCatId}`],
      clientId: 'opencode',
      accountRef: orProfile.id,
      defaultModel: 'z-ai/glm-4.7',
      provider: 'openrouter',
    });

    let seenRuntimeConfig;
    const optionsSeen = [];
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke(_prompt, options) {
        optionsSeen.push(options ?? {});
        const configPath = options?.callbackEnv?.OPENCODE_CONFIG;
        if (configPath) {
          seenRuntimeConfig = JSON.parse(await readFile(configPath, 'utf-8'));
        }
        yield { type: 'done', catId: 'opencode', timestamp: Date.now() };
      },
    };

    const deps = makeDeps();
    const previousCwd = process.cwd();
    try {
      process.chdir(apiDir);
      await collect(
        invokeSingleCat(deps, {
          catId: boundCatId,
          service,
          prompt: 'test namespace model priority',
          userId: 'user-f189-ns',
          threadId: 'thread-f189-ns',
          isLastCat: true,
        }),
      );
    } finally {
      process.chdir(previousCwd);
      catRegistry.reset();
      for (const [id, config] of Object.entries(registrySnapshot)) {
        catRegistry.register(id, config);
      }
      await rmWithRetry(root);
    }

    const callbackEnv = optionsSeen[0]?.callbackEnv ?? {};
    // Key assertions: provider "openrouter" must win over parsed "z-ai"
    assert.equal(
      callbackEnv.CAT_CAFE_ANTHROPIC_MODEL_OVERRIDE,
      'openrouter/z-ai/glm-4.7',
      'effective model must use provider as provider prefix, not parsed z-ai',
    );
    assert.ok(callbackEnv.OPENCODE_CONFIG, 'OPENCODE_CONFIG must be set');
    assert.equal(seenRuntimeConfig?.model, 'openrouter/z-ai/glm-4.7');
    assert.ok(seenRuntimeConfig?.provider?.openrouter, 'runtime config provider must be openrouter, not z-ai');
  });

  it('clowder-ai#223-P1-2: same-provider prefix in defaultModel + provider must NOT double-prefix', async () => {
    // Regression (砚砚 review R2): defaultModel="openai/gpt-5.4" + provider="openai"
    // Must produce effectiveModel="openai/gpt-5.4", NOT "openai/openai/gpt-5.4".
    const { createProviderProfile } = await import('./helpers/create-test-account.js');
    const root = await mkdtemp(join(tmpdir(), 'f189-double-prefix-'));
    const apiDir = join(root, 'packages', 'api');
    await mkdir(apiDir, { recursive: true });
    await writeFile(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - "packages/*"\n', 'utf-8');

    const oaiProfile = await createProviderProfile(root, {
      clientId: 'openai',
      provider: 'anthropic',
      name: 'openai-compat',
      mode: 'api_key',
      authType: 'api_key',
      protocol: 'openai',
      baseUrl: 'https://api.openai.com/v1',
      apiKey: 'sk-openai-key',
      models: ['gpt-5.4'],
      setActive: false,
    });

    const registrySnapshot = catRegistry.getAllConfigs();
    const originalConfig = catRegistry.tryGet('opencode')?.config;
    assert.ok(originalConfig);
    const boundCatId = 'opencode-double-prefix-test';
    catRegistry.register(boundCatId, {
      ...originalConfig,
      id: boundCatId,
      mentionPatterns: [`@${boundCatId}`],
      clientId: 'opencode',
      accountRef: oaiProfile.id,
      defaultModel: 'openai/gpt-5.4',
      provider: 'openai',
    });

    const optionsSeen = [];
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke(_prompt, options) {
        optionsSeen.push(options ?? {});
        yield { type: 'done', catId: 'opencode', timestamp: Date.now() };
      },
    };

    const deps = makeDeps();
    const previousCwd = process.cwd();
    try {
      process.chdir(apiDir);
      await collect(
        invokeSingleCat(deps, {
          catId: boundCatId,
          service,
          prompt: 'test double prefix',
          userId: 'user-f189-dp',
          threadId: 'thread-f189-dp',
          isLastCat: true,
        }),
      );
    } finally {
      process.chdir(previousCwd);
      catRegistry.reset();
      for (const [id, config] of Object.entries(registrySnapshot)) {
        catRegistry.register(id, config);
      }
      await rmWithRetry(root);
    }

    const callbackEnv = optionsSeen[0]?.callbackEnv ?? {};
    // With safeProviderName remapping, 'openai' → 'openai-compat', so the
    // model override becomes 'openai-compat/gpt-5.4' (no double-prefix).
    assert.equal(
      callbackEnv.CAT_CAFE_ANTHROPIC_MODEL_OVERRIDE,
      'openai-compat/gpt-5.4',
      'must remap openai → openai-compat and NOT double-prefix',
    );
  });

  it('F062-fix: skips auto-seal for api_key mode when context health is approx', async () => {
    const { createProviderProfile } = await import('./helpers/create-test-account.js');
    const root = await mkdtemp(join(tmpdir(), 'f062-approx-no-seal-'));
    const apiDir = join(root, 'packages', 'api');
    await mkdir(apiDir, { recursive: true });
    await writeFile(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - "packages/*"\n', 'utf-8');
    // clowder-ai#340: Use well-known ID 'claude' so resolveForClient('anthropic') discovers it.
    await createProviderProfile(root, {
      provider: 'anthropic',
      name: 'claude',
      mode: 'api_key',
      baseUrl: 'https://api.sponsor.example',
      apiKey: 'sk-sponsor',
      setActive: true,
    });

    const activeRecord = {
      id: 'sess-approx-no-seal',
      catId: 'opus',
      threadId: 'thread-f062-approx-no-seal',
      userId: 'user-f062-approx-no-seal',
      seq: 0,
      status: 'active',
      compressionCount: 0,
      cliSessionId: 'cli-approx-no-seal',
    };

    const sealRequests = [];
    const sessionChainStore = {
      getChain: async () => [activeRecord],
      getActive: async () => activeRecord,
      create: async () => activeRecord,
      update: async () => activeRecord,
    };
    const sessionSealer = {
      requestSeal: async (input) => {
        sealRequests.push(input);
        return { accepted: true, status: 'sealing' };
      },
      finalize: async () => {},
      reconcileStuck: async () => 0,
      reconcileAllStuck: async () => 0,
    };

    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke() {
        yield { type: 'session_init', catId: 'opus', sessionId: 'cli-approx-no-seal', timestamp: Date.now() };
        yield {
          type: 'done',
          catId: 'opus',
          timestamp: Date.now(),
          metadata: {
            provider: 'anthropic',
            model: 'claude-opus-4-6',
            usage: {
              // Simulate non-standard gateway semantics where this value is
              // not a trustworthy "current context fill" signal.
              inputTokens: 195000,
              lastTurnInputTokens: 195000,
              outputTokens: 10,
              // Intentionally omit contextWindowSize so source becomes approx.
            },
          },
        };
      },
    };

    const deps = {
      ...makeDeps(),
      sessionChainStore,
      sessionSealer,
    };

    const previousCwd = process.cwd();
    const previousProxyEnabled = process.env.ANTHROPIC_PROXY_ENABLED;
    try {
      process.env.ANTHROPIC_PROXY_ENABLED = '0';
      process.chdir(apiDir);
      const msgs = await collect(
        invokeSingleCat(deps, {
          catId: 'opus',
          service,
          prompt: 'test',
          userId: 'user-f062-approx-no-seal',
          threadId: 'thread-f062-approx-no-seal',
          isLastCat: true,
        }),
      );

      const healthInfo = msgs.find((m) => {
        if (m.type !== 'system_info') return false;
        try {
          return JSON.parse(m.content).type === 'context_health';
        } catch {
          return false;
        }
      });
      assert.ok(healthInfo, 'should still emit context_health for observability');
      const _healthPayload = JSON.parse(healthInfo.content);

      const hasSealRequested = msgs.some((m) => {
        if (m.type !== 'system_info') return false;
        try {
          return JSON.parse(m.content).type === 'session_seal_requested';
        } catch {
          return false;
        }
      });
      assert.equal(hasSealRequested, false, 'should not emit session_seal_requested on approx api_key telemetry');
      assert.equal(sealRequests.length, 0, 'should not request seal on approx api_key telemetry');
    } finally {
      process.chdir(previousCwd);
      restoreGlobalRoot();
      if (previousProxyEnabled === undefined) delete process.env.ANTHROPIC_PROXY_ENABLED;
      else process.env.ANTHROPIC_PROXY_ENABLED = previousProxyEnabled;
      await rmWithRetry(root);
    }
  });

  it('issue #1329: preserves an api_key compress policy without rewriting it to handoff', async () => {
    const { createProviderProfile } = await import('./helpers/create-test-account.js');
    const { _setTestStrategyOverride, _clearTestStrategyOverrides } = await import(
      '../dist/config/session-strategy.js'
    );
    _setTestStrategyOverride('opus', {
      strategy: 'compress',
      thresholds: { warn: 0.8, action: 0.9 },
      turnBudget: 12000,
      safetyMargin: 4000,
    });
    const root = await mkdtemp(join(tmpdir(), 'f062-exact-no-seal-'));
    const apiDir = join(root, 'packages', 'api');
    await mkdir(apiDir, { recursive: true });
    await writeFile(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - "packages/*"\n', 'utf-8');
    setGlobalRoot(root);
    await createProviderProfile(root, {
      provider: 'anthropic',
      name: 'sponsor-gateway',
      mode: 'api_key',
      baseUrl: 'https://api.sponsor.example',
      apiKey: 'sk-sponsor',
      setActive: true,
    });

    const activeRecord = {
      id: 'sess-exact-no-seal',
      catId: 'opus',
      threadId: 'thread-f062-exact-no-seal',
      userId: 'user-f062-exact-no-seal',
      seq: 0,
      status: 'active',
      compressionCount: 0,
      cliSessionId: 'cli-exact-no-seal',
    };

    const sealRequests = [];
    const sessionChainStore = {
      getChain: async () => [activeRecord],
      getActive: async () => activeRecord,
      create: async () => activeRecord,
      update: async () => activeRecord,
    };
    const sessionSealer = {
      requestSeal: async (input) => {
        sealRequests.push(input);
        return { accepted: true, status: 'sealing' };
      },
      finalize: async () => {},
      reconcileStuck: async () => 0,
      reconcileAllStuck: async () => 0,
    };

    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke() {
        yield { type: 'session_init', catId: 'opus', sessionId: 'cli-exact-no-seal', timestamp: Date.now() };
        yield {
          type: 'done',
          catId: 'opus',
          timestamp: Date.now(),
          metadata: {
            provider: 'anthropic',
            model: 'claude-opus-4-6',
            usage: {
              // Simulate gateway telemetry that reports at/over window.
              inputTokens: 128211,
              lastTurnInputTokens: 128211,
              outputTokens: 10,
              contextWindowSize: 128000,
            },
          },
        };
      },
    };

    const deps = {
      ...makeDeps(),
      sessionChainStore,
      sessionSealer,
    };

    const previousCwd = process.cwd();
    const previousProxyEnabled = process.env.ANTHROPIC_PROXY_ENABLED;
    try {
      process.env.ANTHROPIC_PROXY_ENABLED = '0';
      process.chdir(apiDir);
      const msgs = await collect(
        invokeSingleCat(deps, {
          catId: 'opus',
          service,
          prompt: 'test',
          userId: 'user-f062-exact-no-seal',
          threadId: 'thread-f062-exact-no-seal',
          isLastCat: true,
        }),
      );

      const healthInfo = msgs.find((m) => {
        if (m.type !== 'system_info') return false;
        try {
          return JSON.parse(m.content).type === 'context_health';
        } catch {
          return false;
        }
      });
      assert.ok(healthInfo, 'should emit context_health for observability');
      const healthPayload = JSON.parse(healthInfo.content);

      assert.equal(healthPayload.health.fillRatio, 1);

      const hasSealRequested = msgs.some((m) => {
        if (m.type !== 'system_info') return false;
        try {
          return JSON.parse(m.content).type === 'session_seal_requested';
        } catch {
          return false;
        }
      });
      assert.equal(hasSealRequested, false, 'capability status must not rewrite compress into handoff');
      assert.equal(sealRequests.length, 0, 'compress intent must never execute the handoff action family');
    } finally {
      process.chdir(previousCwd);
      restoreGlobalRoot();
      if (previousProxyEnabled === undefined) delete process.env.ANTHROPIC_PROXY_ENABLED;
      else process.env.ANTHROPIC_PROXY_ENABLED = previousProxyEnabled;
      _clearTestStrategyOverrides();
      await rmWithRetry(root);
    }
  });

  it('#1329 commits the next invocation policy only after the active invocation releases session custody', async () => {
    const { SessionChainStore } = await import('../dist/domains/cats/services/stores/ports/SessionChainStore.js');
    const sessionChainStore = new SessionChainStore();
    const originalRecord = sessionChainStore.create({
      cliSessionId: 'cli-policy-custody',
      threadId: 'thread-policy-custody',
      catId: 'opus',
      userId: 'user-policy-custody',
      compressionCount: 0,
    });
    const queuedLookup = installNextActiveRecordLookupBarrier(sessionChainStore);

    let firstStarted;
    const firstStartedPromise = new Promise((resolve) => {
      firstStarted = resolve;
    });
    let releaseFirst;
    const firstReleasePromise = new Promise((resolve) => {
      releaseFirst = resolve;
    });
    const firstService = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke() {
        firstStarted();
        await firstReleasePromise;
        yield { type: 'done', catId: 'opus', timestamp: Date.now() };
      },
    };
    let secondInvokeCount = 0;
    const secondService = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke() {
        secondInvokeCount += 1;
        yield { type: 'done', catId: 'opus', timestamp: Date.now() };
      },
    };
    const policy = (strategy, revision) => ({
      config: { strategy, thresholds: { warn: 0.8, action: 0.9 } },
      source: 'runtime_override',
      revision,
      changedAt: 10,
      execution: { status: 'unavailable', missingCapabilities: [] },
    });
    const deps = {
      ...makeDeps(),
      sessionChainStore,
      sessionManager: {
        get: async () => 'cli-policy-custody',
        store: async () => {},
        delete: async () => {},
      },
    };
    const common = {
      catId: 'opus',
      prompt: 'test',
      userId: 'user-policy-custody',
      threadId: 'thread-policy-custody',
      isLastCat: true,
    };

    const first = collect(
      invokeSingleCat(deps, {
        ...common,
        service: firstService,
        sessionPolicySnapshot: policy('compress', 'revision-a'),
      }),
    );
    await firstStartedPromise;
    assert.equal(sessionChainStore.getActive('opus', 'thread-policy-custody').appliedPolicy.revision, 'revision-a');

    queuedLookup.arm();
    const second = collect(
      invokeSingleCat(deps, {
        ...common,
        service: secondService,
        sessionPolicySnapshot: policy('handoff', 'revision-b'),
      }),
    );
    const queuedPreCustodyRecord = await queuedLookup.reached;
    assert.equal(queuedPreCustodyRecord.id, originalRecord.id);
    assert.equal(secondInvokeCount, 0, 'the queued provider must still be blocked behind policy custody');
    assert.equal(
      sessionChainStore.getActive('opus', 'thread-policy-custody').appliedPolicy.revision,
      'revision-a',
      'a queued invocation must not rewrite the active invocation policy snapshot',
    );

    releaseFirst();
    await Promise.all([first, second]);
    assert.equal(sessionChainStore.getActive('opus', 'thread-policy-custody').appliedPolicy.revision, 'revision-b');
  });

  it('#1329 re-resolves the active logical session after queued policy custody transfers', async () => {
    const { SessionChainStore } = await import('../dist/domains/cats/services/stores/ports/SessionChainStore.js');
    const sessionChainStore = new SessionChainStore();
    const originalRecord = sessionChainStore.create({
      cliSessionId: 'cli-policy-custody-sealed',
      threadId: 'thread-policy-custody-sealed',
      catId: 'opus',
      userId: 'user-policy-custody-sealed',
      compressionCount: 0,
    });
    const queuedLookup = installNextActiveRecordLookupBarrier(sessionChainStore);

    let firstStarted;
    const firstStartedPromise = new Promise((resolve) => {
      firstStarted = resolve;
    });
    let releaseFirst;
    const firstReleasePromise = new Promise((resolve) => {
      releaseFirst = resolve;
    });
    const firstService = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke() {
        firstStarted();
        await firstReleasePromise;
        yield { type: 'done', catId: 'opus', timestamp: Date.now() };
      },
    };
    let secondInvokeCount = 0;
    const secondService = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke() {
        secondInvokeCount += 1;
        yield { type: 'done', catId: 'opus', timestamp: Date.now() };
      },
    };
    const policy = (strategy, revision) => ({
      config: { strategy, thresholds: { warn: 0.8, action: 0.9 } },
      source: 'runtime_override',
      revision,
      changedAt: 10,
      execution: { status: 'unavailable', missingCapabilities: [] },
    });
    const deps = {
      ...makeDeps(),
      sessionChainStore,
      sessionManager: {
        get: async () => 'cli-policy-custody-sealed',
        store: async () => {},
        delete: async () => {},
      },
    };
    const common = {
      catId: 'opus',
      prompt: 'test',
      userId: 'user-policy-custody-sealed',
      threadId: 'thread-policy-custody-sealed',
      isLastCat: true,
    };

    const first = collect(
      invokeSingleCat(deps, {
        ...common,
        service: firstService,
        sessionPolicySnapshot: policy('compress', 'revision-a'),
      }),
    );
    await firstStartedPromise;

    queuedLookup.arm();
    const second = collect(
      invokeSingleCat(deps, {
        ...common,
        service: secondService,
        sessionPolicySnapshot: policy('handoff', 'revision-b'),
      }),
    );
    const queuedPreCustodyRecord = await queuedLookup.reached;
    assert.equal(
      queuedPreCustodyRecord.id,
      originalRecord.id,
      'the queued invocation must select the original active record before it can be sealed',
    );
    assert.equal(secondInvokeCount, 0, 'the queued provider must still be blocked behind policy custody');

    assert.ok(
      sessionChainStore.transitionToSealing(originalRecord.id, 'test-custody-race', 'revision-a'),
      'the active holder should seal the record while the next invocation is queued',
    );
    releaseFirst();
    const [, secondMessages] = await Promise.all([first, second]);

    assert.equal(secondInvokeCount, 1, 'the queued provider must launch on a fresh active logical record');
    assert.equal(
      secondMessages.some((message) => message.type === 'error'),
      false,
    );
    const replacement = sessionChainStore.getActive(
      'opus',
      'thread-policy-custody-sealed',
      'user-policy-custody-sealed',
    );
    assert.ok(replacement);
    assert.notEqual(replacement.id, originalRecord.id);
    assert.equal(replacement.cliSessionId, undefined, 'the sealed runtime ID must not be resumed');
    assert.equal(replacement.appliedPolicy.revision, 'revision-b');
  });

  it('#1329 keeps policy custody across a runtime session rotation inside the active invocation', async () => {
    const { SessionChainStore } = await import('../dist/domains/cats/services/stores/ports/SessionChainStore.js');
    const sessionChainStore = new SessionChainStore();
    const originalRecord = sessionChainStore.create({
      cliSessionId: 'cli-policy-before-rotation',
      threadId: 'thread-policy-rotation',
      catId: 'opus',
      userId: 'user-policy-rotation',
      compressionCount: 0,
    });
    const queuedLookup = installNextActiveRecordLookupBarrier(sessionChainStore);

    let currentCliSessionId = 'cli-policy-before-rotation';
    let firstRotated;
    const firstRotatedPromise = new Promise((resolve) => {
      firstRotated = resolve;
    });
    let releaseFirst;
    const firstReleasePromise = new Promise((resolve) => {
      releaseFirst = resolve;
    });
    const firstService = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke() {
        yield {
          type: 'session_init',
          catId: 'opus',
          sessionId: 'cli-policy-after-rotation',
          timestamp: Date.now(),
        };
        firstRotated();
        await firstReleasePromise;
        yield { type: 'done', catId: 'opus', timestamp: Date.now() };
      },
    };
    let secondInvokeCount = 0;
    const secondService = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke() {
        secondInvokeCount += 1;
        yield { type: 'done', catId: 'opus', timestamp: Date.now() };
      },
    };
    const policy = (strategy, revision) => ({
      config: { strategy, thresholds: { warn: 0.8, action: 0.9 } },
      source: 'runtime_override',
      revision,
      changedAt: 10,
      execution: { status: 'unavailable', missingCapabilities: [] },
    });
    const deps = {
      ...makeDeps(),
      sessionChainStore,
      sessionManager: {
        get: async () => currentCliSessionId,
        store: async (_userId, _catId, _threadId, cliSessionId) => {
          currentCliSessionId = cliSessionId;
        },
        delete: async () => {},
      },
    };
    const common = {
      catId: 'opus',
      prompt: 'test',
      userId: 'user-policy-rotation',
      threadId: 'thread-policy-rotation',
      isLastCat: true,
    };

    const first = collect(
      invokeSingleCat(deps, {
        ...common,
        service: firstService,
        sessionPolicySnapshot: policy('compress', 'revision-a'),
      }),
    );
    await firstRotatedPromise;
    assert.equal(currentCliSessionId, 'cli-policy-after-rotation');
    const rotatedRecord = sessionChainStore.getActive('opus', 'thread-policy-rotation', 'user-policy-rotation');
    assert.ok(rotatedRecord);
    assert.notEqual(rotatedRecord.id, originalRecord.id);
    assert.equal(rotatedRecord.appliedPolicy.revision, 'revision-a');

    queuedLookup.arm();
    const second = collect(
      invokeSingleCat(deps, {
        ...common,
        service: secondService,
        sessionPolicySnapshot: policy('handoff', 'revision-b'),
      }),
    );
    const queuedPreCustodyRecord = await queuedLookup.reached;
    assert.equal(queuedPreCustodyRecord.id, rotatedRecord.id);
    assert.equal(secondInvokeCount, 0, 'the queued provider must still be blocked behind policy custody');
    assert.equal(
      sessionChainStore.getActive('opus', 'thread-policy-rotation').appliedPolicy.revision,
      'revision-a',
      'a runtime ID rotation must not let the next invocation bypass conversation policy custody',
    );

    releaseFirst();
    await Promise.all([first, second]);
    assert.equal(sessionChainStore.getActive('opus', 'thread-policy-rotation').appliedPolicy.revision, 'revision-b');
  });

  it('F062-fix: keeps auto-seal for api_key + handoff strategy on exact budget overflow', async () => {
    const { createProviderProfile } = await import('./helpers/create-test-account.js');
    const { _setTestStrategyOverride, _clearTestStrategyOverrides } = await import(
      '../dist/config/session-strategy.js'
    );
    _setTestStrategyOverride('opus', {
      strategy: 'handoff',
      thresholds: { warn: 0.8, action: 0.9 },
      turnBudget: 12000,
      safetyMargin: 4000,
    });
    const root = await mkdtemp(join(tmpdir(), 'f062-exact-handoff-seal-'));
    const apiDir = join(root, 'packages', 'api');
    await mkdir(apiDir, { recursive: true });
    await writeFile(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - "packages/*"\n', 'utf-8');
    setGlobalRoot(root);
    await createProviderProfile(root, {
      provider: 'anthropic',
      name: 'sponsor-gateway',
      mode: 'api_key',
      baseUrl: 'https://api.sponsor.example',
      apiKey: 'sk-sponsor',
      setActive: true,
    });

    const activeRecord = {
      id: 'sess-exact-handoff-seal',
      catId: 'opus',
      threadId: 'thread-f062-exact-handoff-seal',
      userId: 'user-f062-exact-handoff-seal',
      seq: 0,
      status: 'active',
      compressionCount: 0,
      cliSessionId: 'cli-exact-handoff-seal',
    };

    const sealRequests = [];
    const sessionChainStore = {
      getChain: async () => [activeRecord],
      getActive: async () => activeRecord,
      create: async () => activeRecord,
      update: async () => activeRecord,
    };
    const sessionSealer = {
      requestSeal: async (input) => {
        sealRequests.push(input);
        return { accepted: true, status: 'sealing' };
      },
      finalize: async () => {},
      reconcileStuck: async () => 0,
      reconcileAllStuck: async () => 0,
    };

    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke() {
        yield { type: 'session_init', catId: 'opus', sessionId: 'cli-exact-handoff-seal', timestamp: Date.now() };
        yield {
          type: 'done',
          catId: 'opus',
          timestamp: Date.now(),
          metadata: {
            provider: 'anthropic',
            model: 'claude-opus-4-6',
            usage: {
              inputTokens: 128211,
              lastTurnInputTokens: 128211,
              outputTokens: 10,
              contextWindowSize: 128000,
            },
          },
        };
      },
    };

    const deps = {
      ...makeDeps(),
      sessionChainStore,
      sessionSealer,
    };

    const previousCwd = process.cwd();
    const previousProxyEnabled = process.env.ANTHROPIC_PROXY_ENABLED;
    try {
      process.env.ANTHROPIC_PROXY_ENABLED = '0';
      process.chdir(apiDir);
      const msgs = await collect(
        invokeSingleCat(deps, {
          catId: 'opus',
          service,
          prompt: 'test',
          userId: 'user-f062-exact-handoff-seal',
          threadId: 'thread-f062-exact-handoff-seal',
          isLastCat: true,
          rebuildPromptAfterSessionSeal: async () => 'rebuilt after threshold seal',
        }),
      );

      const sealEvent = msgs.find((m) => {
        if (m.type !== 'system_info') return false;
        try {
          return JSON.parse(m.content).type === 'session_seal_requested';
        } catch {
          return false;
        }
      });
      assert.ok(sealEvent, 'should emit session_seal_requested in handoff mode');
      assert.equal(sealRequests.length, 1, 'should request seal in handoff mode');
    } finally {
      process.chdir(previousCwd);
      restoreGlobalRoot();
      if (previousProxyEnabled === undefined) delete process.env.ANTHROPIC_PROXY_ENABLED;
      else process.env.ANTHROPIC_PROXY_ENABLED = previousProxyEnabled;
      _clearTestStrategyOverrides();
      await rmWithRetry(root);
    }
  });

  it('configures cat invocation liveness as warning-only so only manual cancel terminates', async () => {
    const optionsSeen = [];
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke(_prompt, options) {
        optionsSeen.push(options ?? {});
        yield { type: 'done', catId: 'codex', timestamp: Date.now() };
      },
    };

    const msgs = await collect(
      invokeSingleCat(makeDeps(), {
        catId: 'codex',
        service,
        prompt: 'test liveness probe config',
        userId: 'user-liveness-probe-config',
        threadId: 'thread-liveness-probe-config',
        isLastCat: true,
      }),
    );

    assert.ok(
      msgs.some((m) => m.type === 'done'),
      'service should be invoked',
    );
    assert.equal(
      optionsSeen[0]?.livenessProbe?.stallAutoKill,
      false,
      'suspected stalls must remain visible without automatically terminating the CLI',
    );
    assert.equal(
      optionsSeen[0]?.livenessProbe?.stallWarningMs,
      30 * 60_000,
      'the 30-minute warning threshold remains diagnostic-only until manual cancel',
    );
  });

  it('CLI_TIMEOUT_MS=0 does not arm the invocation hard-timeout timer', async () => {
    const savedTimeout = process.env.CLI_TIMEOUT_MS;
    const originalSetTimeout = global.setTimeout;
    const armedDelays = [];
    global.setTimeout = (handler, delay, ...args) => {
      armedDelays.push(delay);
      return originalSetTimeout(handler, delay, ...args);
    };
    process.env.CLI_TIMEOUT_MS = '0';

    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke() {
        yield { type: 'done', catId: 'codex', timestamp: Date.now() };
      },
    };

    try {
      await collect(
        invokeSingleCat(makeDeps(), {
          catId: 'codex',
          service,
          prompt: 'manual cancel only',
          userId: 'user-no-invocation-timeout',
          threadId: 'thread-no-invocation-timeout',
          isLastCat: true,
        }),
      );

      assert.equal(
        armedDelays.includes(60 * 60_000),
        false,
        'disabled CLI timeout must not silently fall back to a 60 minute invocation kill',
      );
    } finally {
      global.setTimeout = originalSetTimeout;
      if (savedTimeout === undefined) delete process.env.CLI_TIMEOUT_MS;
      else process.env.CLI_TIMEOUT_MS = savedTimeout;
    }
  });

  it('F101: game thread projectPath (games/*) does not trigger governance gate', async () => {
    const optionsSeen = [];
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke(_prompt, options) {
        optionsSeen.push(options ?? {});
        yield { type: 'done', catId: 'opus', timestamp: Date.now() };
      },
    };

    const deps = {
      ...makeDeps(),
      threadStore: {
        get: async () => ({ projectPath: 'games/werewolf', createdBy: 'user1' }),
        updateParticipantActivity: async () => {},
      },
    };

    const msgs = await collect(
      invokeSingleCat(deps, {
        catId: 'opus',
        service,
        prompt: 'test game briefing',
        userId: 'user1',
        threadId: 'thread-game-werewolf',
        isLastCat: true,
      }),
    );

    assert.ok(
      !msgs.some((m) => m.type === 'system_info' && m.content?.includes('governance_blocked')),
      'game thread must NOT trigger governance_blocked',
    );
    assert.ok(
      msgs.some((m) => m.type === 'done'),
      'should reach done (service was invoked)',
    );
    assert.equal(optionsSeen[0]?.workingDirectory, undefined, 'workingDirectory must be undefined for game threads');
  });

  it('fails loud for OpenCode when thread projectPath is a virtual game path', async () => {
    let invokedService = false;
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke() {
        invokedService = true;
        yield { type: 'done', catId: 'opencode', timestamp: Date.now() };
      },
    };

    const deps = {
      ...makeDeps(),
      threadStore: {
        get: async () => ({ projectPath: 'games/werewolf', createdBy: 'user1' }),
        updateParticipantActivity: async () => {},
      },
    };

    const msgs = await collect(
      invokeSingleCat(deps, {
        catId: 'opencode',
        service,
        prompt: 'test game briefing',
        userId: 'user1',
        threadId: 'thread-opencode-game-werewolf',
        isLastCat: true,
      }),
    );

    assert.equal(invokedService, false, 'OpenCode must not inherit runtime cwd for virtual game projectPaths');
    assert.ok(
      msgs.some((m) => m.type === 'error' && String(m.error).includes('virtual game projectPath games/werewolf')),
      `expected virtual game projectPath error, got: ${msgs.map((m) => m.type).join(',')}`,
    );
  });

  it('passes a valid thread projectPath as OpenCode workingDirectory', async () => {
    const projectRoot = await realpath(join(__dirname, '..', '..', '..'));

    const optionsSeen = [];
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke(_prompt, options) {
        optionsSeen.push(options ?? {});
        yield { type: 'done', catId: 'opencode', timestamp: Date.now() };
      },
    };

    const deps = {
      ...makeDeps(),
      threadStore: {
        get: async () => ({ projectPath: projectRoot, createdBy: 'user1' }),
        updateParticipantActivity: async () => {},
      },
    };

    const msgs = await collect(
      invokeSingleCat(deps, {
        catId: 'opencode',
        service,
        prompt: 'test project cwd',
        userId: 'user1',
        threadId: 'thread-opencode-project-cwd',
        isLastCat: true,
      }),
    );

    assert.ok(
      msgs.some((m) => m.type === 'done'),
      'service should complete',
    );
    assert.equal(optionsSeen.length, 1, `service should be invoked once, got messages: ${JSON.stringify(msgs)}`);
    assert.equal(optionsSeen[0]?.workingDirectory, projectRoot);
  });

  it('invokes an uninitialized external project from a runtime checkout without writing governance files', async () => {
    const previousCwd = process.cwd();
    const previousRuntimeRoot = process.env.CAT_CAFE_RUNTIME_ROOT;
    const previousWorkspaceRoot = process.env.CAT_CAFE_WORKSPACE_ROOT;
    const runtimeRoot = await realpath(await mkdtemp(join(tmpdir(), 'governance-runtime-root-')));
    const workspaceRoot = await realpath(await mkdtemp(join(tmpdir(), 'governance-workspace-root-')));
    const externalProject = await realpath(await mkdtemp(join(tmpdir(), 'governance-external-project-')));
    await Promise.all([
      writeFile(join(runtimeRoot, 'pnpm-workspace.yaml'), 'packages: []\n'),
      writeFile(join(workspaceRoot, 'pnpm-workspace.yaml'), 'packages: []\n'),
    ]);
    // The Host's persistent source is initialized; only the external workspace
    // is uninitialized. Missing mapped authority must never enable default tools.
    await mkdir(join(workspaceRoot, '.cat-cafe'), { recursive: true });
    await writeFile(
      join(workspaceRoot, '.cat-cafe/capabilities.json'),
      JSON.stringify({ version: 1, capabilities: [] }),
    );
    process.env.CAT_CAFE_RUNTIME_ROOT = runtimeRoot;
    process.env.CAT_CAFE_WORKSPACE_ROOT = workspaceRoot;
    process.chdir(runtimeRoot);

    const beforeEntries = await readdir(externalProject);

    let invokedService = false;
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke() {
        invokedService = true;
        yield { type: 'done', catId: 'codex', timestamp: Date.now() };
      },
    };
    const deps = {
      ...makeDeps(),
      threadStore: {
        get: async () => ({ projectPath: externalProject, createdBy: 'user1' }),
        updateParticipantActivity: async () => {},
      },
    };

    try {
      const msgs = await collect(
        invokeSingleCat(deps, {
          catId: 'codex',
          service,
          prompt: 'invoke initialized external project',
          userId: 'user1',
          threadId: 'thread-persistent-governance-root',
          isLastCat: true,
        }),
      );

      assert.equal(invokedService, true, 'an uninitialized external project should reach the agent service');
      assert.equal(
        msgs.some((m) => m.type === 'system_info' && m.content?.includes('governance_blocked')),
        false,
        'governance installation is not a dispatch readiness gate',
      );
      assert.deepStrictEqual(await readdir(externalProject), beforeEntries, 'dispatch must not materialize governance');
    } finally {
      process.chdir(previousCwd);
      if (previousRuntimeRoot === undefined) delete process.env.CAT_CAFE_RUNTIME_ROOT;
      else process.env.CAT_CAFE_RUNTIME_ROOT = previousRuntimeRoot;
      if (previousWorkspaceRoot === undefined) delete process.env.CAT_CAFE_WORKSPACE_ROOT;
      else process.env.CAT_CAFE_WORKSPACE_ROOT = previousWorkspaceRoot;
      await Promise.all([rmWithRetry(runtimeRoot), rmWithRetry(workspaceRoot), rmWithRetry(externalProject)]);
    }
  });

  it('migrates a legacy runtime-root thread before invoking the agent', async () => {
    const workspaceRoot = await realpath(join(__dirname, '..', '..', '..'));
    const runtimeRoot = await realpath(await mkdtemp(join(tmpdir(), 'legacy-thread-runtime-root-')));
    const previousRuntimeRoot = process.env.CAT_CAFE_RUNTIME_ROOT;
    const previousWorkspaceRoot = process.env.CAT_CAFE_WORKSPACE_ROOT;
    const previousConfigRoot = process.env.CAT_CAFE_CONFIG_ROOT;
    await mkdir(join(testGlobalConfigRoot, '.cat-cafe'), { recursive: true });
    await writeFile(
      join(testGlobalConfigRoot, 'cat-template.json'),
      await readFile(join(workspaceRoot, 'cat-template.json')),
    );
    await writeFile(
      join(testGlobalConfigRoot, '.cat-cafe/capabilities.json'),
      JSON.stringify({ version: 1, capabilities: [] }),
    );
    process.env.CAT_CAFE_CONFIG_ROOT = testGlobalConfigRoot;
    process.env.CAT_CAFE_RUNTIME_ROOT = runtimeRoot;
    process.env.CAT_CAFE_WORKSPACE_ROOT = workspaceRoot;

    const optionsSeen = [];
    const migrations = [];
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke(_prompt, options) {
        optionsSeen.push(options ?? {});
        yield { type: 'done', catId: 'opencode', timestamp: Date.now() };
      },
    };
    const threadId = 'thread-legacy-runtime-root';
    let threadProjectPath = runtimeRoot;
    const deps = {
      ...makeDeps(),
      threadStore: {
        get: async () => ({ projectPath: threadProjectPath, createdBy: 'user1' }),
        updateProjectPath: async (id, path) => {
          migrations.push([id, path]);
          threadProjectPath = path;
        },
        updateParticipantActivity: async () => {},
      },
    };

    try {
      const invoke = () =>
        invokeSingleCat(deps, {
          catId: 'opencode',
          service,
          prompt: 'test legacy runtime cwd migration',
          userId: 'user1',
          threadId,
          isLastCat: true,
        });
      const firstAdmission = await collect(invoke());
      assert.ok(firstAdmission.some((message) => message.errorCode === 'execution_binding_conflict'));
      assert.equal(optionsSeen.length, 0, 'the migrated source must be reparsed before any provider call');
      const msgs = await collect(invoke());

      assert.ok(msgs.some((m) => m.type === 'done'));
      assert.equal(optionsSeen[0]?.workingDirectory, workspaceRoot, JSON.stringify(msgs));
      assert.deepEqual(migrations, [[threadId, workspaceRoot]]);
    } finally {
      if (previousRuntimeRoot === undefined) delete process.env.CAT_CAFE_RUNTIME_ROOT;
      else process.env.CAT_CAFE_RUNTIME_ROOT = previousRuntimeRoot;
      if (previousWorkspaceRoot === undefined) delete process.env.CAT_CAFE_WORKSPACE_ROOT;
      else process.env.CAT_CAFE_WORKSPACE_ROOT = previousWorkspaceRoot;
      if (previousConfigRoot === undefined) delete process.env.CAT_CAFE_CONFIG_ROOT;
      else process.env.CAT_CAFE_CONFIG_ROOT = previousConfigRoot;
      await rmWithRetry(runtimeRoot);
    }
  });

  it('drops OpenCode resume when the stored session workspace differs from the current thread workspace', async () => {
    const repoA = await makeSameProjectWorkspace('opencode-repo-a-');
    const repoB = await makeSameProjectWorkspace('opencode-repo-b-');
    const optionsSeen = [];
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke(_prompt, options) {
        optionsSeen.push(options ?? {});
        yield { type: 'done', catId: 'opencode', timestamp: Date.now() };
      },
    };
    const activeRecord = {
      id: 'rec-opencode-repo-a',
      seq: 0,
      status: 'active',
      cliSessionId: 'ses_repo_a',
      catId: 'opencode',
      threadId: 'thread-opencode-stale-workspace',
      userId: 'user1',
      messageCount: 0,
      workspaceFingerprint: repoA,
      workingDirectory: repoA,
    };
    const chainStore = {
      getChain: async () => [activeRecord],
      getActive: async () => activeRecord,
      get: async () => activeRecord,
      create: async () => activeRecord,
      update: async (_id, patch) => Object.assign(activeRecord, patch),
    };

    try {
      await collect(
        invokeSingleCat(
          {
            ...makeDeps(),
            sessionChainStore: chainStore,
            threadStore: {
              get: async () => ({ projectPath: repoB, createdBy: 'user1' }),
              updateParticipantActivity: async () => {},
            },
          },
          {
            catId: 'opencode',
            service,
            prompt: 'test stale workspace resume',
            userId: 'user1',
            threadId: 'thread-opencode-stale-workspace',
            isLastCat: true,
          },
        ),
      );
    } finally {
      await rmWithRetry(repoA);
      await rmWithRetry(repoB);
    }

    assert.equal(optionsSeen.length, 1);
    assert.equal(optionsSeen[0]?.workingDirectory, repoB);
    assert.equal(optionsSeen[0]?.sessionId, undefined, 'OpenCode must start fresh on workspace mismatch');
    assert.equal(optionsSeen[0]?.cliSessionId, undefined, 'stale session id must not be used for diagnostics either');
  });

  it('keeps OpenCode resume when the stored session workspace matches the current thread workspace', async () => {
    const repo = await makeSameProjectWorkspace('opencode-repo-match-');
    const optionsSeen = [];
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke(_prompt, options) {
        optionsSeen.push(options ?? {});
        yield { type: 'done', catId: 'opencode', timestamp: Date.now() };
      },
    };
    const activeRecord = {
      id: 'rec-opencode-repo-match',
      seq: 0,
      status: 'active',
      cliSessionId: 'ses_repo_match',
      catId: 'opencode',
      threadId: 'thread-opencode-matching-workspace',
      userId: 'user1',
      messageCount: 0,
      workspaceFingerprint: repo,
      workingDirectory: repo,
    };
    const chainStore = {
      getChain: async () => [activeRecord],
      getActive: async () => activeRecord,
      get: async () => activeRecord,
      create: async () => activeRecord,
      update: async (_id, patch) => Object.assign(activeRecord, patch),
    };

    try {
      await collect(
        invokeSingleCat(
          {
            ...makeDeps(),
            sessionChainStore: chainStore,
            threadStore: {
              get: async () => ({ projectPath: repo, createdBy: 'user1' }),
              updateParticipantActivity: async () => {},
            },
          },
          {
            catId: 'opencode',
            service,
            prompt: 'test matching workspace resume',
            userId: 'user1',
            threadId: 'thread-opencode-matching-workspace',
            isLastCat: true,
          },
        ),
      );
    } finally {
      await rmWithRetry(repo);
    }

    assert.equal(optionsSeen.length, 1);
    assert.equal(optionsSeen[0]?.workingDirectory, repo);
    assert.equal(optionsSeen[0]?.sessionId, 'ses_repo_match');
    assert.equal(optionsSeen[0]?.cliSessionId, 'ses_repo_match');
  });

  it('drops OpenCode resume when the stored session workspace is unknown', async () => {
    const repo = await makeSameProjectWorkspace('opencode-repo-unknown-');
    const optionsSeen = [];
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke(_prompt, options) {
        optionsSeen.push(options ?? {});
        yield { type: 'done', catId: 'opencode', timestamp: Date.now() };
      },
    };
    const activeRecord = {
      id: 'rec-opencode-unknown',
      seq: 0,
      status: 'active',
      cliSessionId: 'ses_unknown_workspace',
      catId: 'opencode',
      threadId: 'thread-opencode-unknown-workspace',
      userId: 'user1',
      messageCount: 0,
    };
    const chainStore = {
      getChain: async () => [activeRecord],
      getActive: async () => activeRecord,
      get: async () => activeRecord,
      create: async () => activeRecord,
      update: async (_id, patch) => Object.assign(activeRecord, patch),
    };

    try {
      await collect(
        invokeSingleCat(
          {
            ...makeDeps(),
            sessionChainStore: chainStore,
            threadStore: {
              get: async () => ({ projectPath: repo, createdBy: 'user1' }),
              updateParticipantActivity: async () => {},
            },
          },
          {
            catId: 'opencode',
            service,
            prompt: 'test unknown workspace resume',
            userId: 'user1',
            threadId: 'thread-opencode-unknown-workspace',
            isLastCat: true,
          },
        ),
      );
    } finally {
      await rmWithRetry(repo);
    }

    assert.equal(optionsSeen.length, 1);
    assert.equal(optionsSeen[0]?.workingDirectory, repo);
    assert.equal(optionsSeen[0]?.sessionId, undefined, 'OpenCode must start fresh when stored workspace is unknown');
    assert.equal(optionsSeen[0]?.cliSessionId, undefined, 'unknown-workspace resume id must not reach diagnostics');
  });

  it('fails loud for OpenCode when thread projectPath is default', async () => {
    let invokedService = false;
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke() {
        invokedService = true;
        yield { type: 'done', catId: 'opencode', timestamp: Date.now() };
      },
    };

    const deps = {
      ...makeDeps(),
      threadStore: {
        get: async () => ({ projectPath: 'default', createdBy: 'user1' }),
        updateParticipantActivity: async () => {},
      },
    };

    const msgs = await collect(
      invokeSingleCat(deps, {
        catId: 'opencode',
        service,
        prompt: 'test missing project path',
        userId: 'user1',
        threadId: 'thread-default-project-path',
        isLastCat: true,
      }),
    );

    assert.equal(invokedService, false, 'OpenCode must not inherit runtime cwd when projectPath is default');
    assert.ok(
      msgs.some((m) => m.type === 'error' && String(m.error).includes('OpenCode requires a thread projectPath')),
      `expected missing projectPath error, got: ${msgs.map((m) => m.type).join(',')}`,
    );
  });

  it('fails loud for native AGY when thread projectPath is default', async () => {
    let invokedService = false;
    const service = {
      freshnessCarrierCapability: () => ({
        provider: 'google',
        carrier: 'agy_stream_json',
        deliverySemantics: 'unsupported',
        activeInvocationGuidance: 'unsupported',
      }),
      async *invoke() {
        invokedService = true;
        yield { type: 'done', catId: 'gemini38', timestamp: Date.now() };
      },
    };

    const msgs = await collect(
      invokeSingleCat(
        {
          ...makeDeps(),
          threadStore: {
            get: async () => ({ projectPath: 'default', createdBy: 'user1' }),
            updateParticipantActivity: async () => {},
          },
        },
        {
          catId: 'gemini38',
          service,
          prompt: 'test missing project path',
          userId: 'user1',
          threadId: 'thread-agy-default-project-path',
          isLastCat: true,
        },
      ),
    );
    assert.equal(invokedService, false, 'native AGY must not inherit runtime cwd');
    assert.ok(
      msgs.some(
        (message) =>
          message.type === 'error' && /AGY(?: native)? requires a thread projectPath/u.test(String(message.error)),
      ),
      JSON.stringify(msgs.filter((message) => message.type === 'error')),
    );
  });

  it('F325 freezes native L0 independently from resumed dynamic context and preserves tool policy', async (t) => {
    const { renderFrozenL0Input } = await import('@cat-cafe/shared/l0-input');
    const { prepareInvocationExecutionBinding } = await import(
      '../dist/domains/cats/services/agents/invocation/invoke-single-cat.js'
    );
    const { SessionChainStore } = await import('../dist/domains/cats/services/stores/ports/SessionChainStore.js');
    const { toolExecutionPolicyDenial } = await import(
      '../dist/domains/cats/services/agents/invocation/tool-execution-policy.js'
    );
    const workspace = await realpath(await mkdtemp(join(tmpdir(), 'f325-native-route-l0-')));
    t.after(() => rm(workspace, { recursive: true, force: true }));
    const identity = 'F325-CANONICAL-NATIVE-L0';
    const reference = 'F325-REFERENCE-DIRECTORY-ONLY';
    const hooks = new LifecycleHookRegistry();
    const lifecycle = new AbortController();
    hooks.register(
      { pluginId: 'dev.fixture.opening', pluginInstanceId: 'opening-instance' },
      [{ type: 'lifecycle-hook', id: 'opening', hook: 'session.init', method: 'fixture.opening' }],
      async () => ({
        fragments: [
          { id: 'identity', section: 'identity_context', text: identity, fingerprint: 'stable-identity' },
          { id: 'references', section: 'reference_directory', text: reference, fingerprint: 'stable-references' },
        ],
      }),
      lifecycle.signal,
      { catalogVerified: true, sessionIdentityWrite: true },
    );
    const dynamicPack = 'F129-DYNAMIC-PACK-MUST-NOT-BECOME-NATIVE-L0';
    const nativeId = 'f325-native-route-session';
    const nativeEpochStore = new InMemoryContextEpochStore();
    const calls = [];
    const service = {
      injectsL0Natively: () => true,
      supportsToolExecutionPolicy: ({ mode }) => mode === 'read_only',
      contextCapability: () => ({
        provider: 'google',
        carrier: 'agy_stream_json',
        reportsRuntimeWindow: false,
        authoritativeUsage: true,
        usageTelemetry: 'available',
        nativeWindowControl: false,
        nativeCompressionControl: true,
        observesCompression: true,
        reason: 'native L0 route fixture',
      }),
      freshnessCarrierCapability: () => ({
        provider: 'google',
        carrier: 'agy_stream_json',
        deliverySemantics: 'unsupported',
        activeInvocationGuidance: 'unsupported',
      }),
      async *invokeWithContinuityPreflight(preflight, options) {
        const { sessionId, frozenL0Input, toolExecutionPolicy } = options;
        const runtimeSessionId = sessionId ?? nativeId;
        const input = await preflight.settle({
          evidence: sessionId
            ? { kind: 'resumed', requestedRuntimeSessionId: sessionId, runtimeSessionId }
            : { kind: 'started', runtimeSessionId },
        });
        calls.push({
          sessionId,
          l0: renderFrozenL0Input(frozenL0Input),
          l0Digest: frozenL0Input.inputDigest,
          prompt: input.prompt,
          toolExecutionPolicy,
        });
        yield {
          type: 'session_init',
          catId: 'gemini38',
          sessionId: runtimeSessionId,
          nativeSessionBinding: {
            v: 1,
            carrier: 'agy_stream_json',
            cliSessionId: runtimeSessionId,
            model: 'gemini-3.8-flash-high',
            profileHome: join(workspace, 'profile'),
            workspaceRoot: workspace,
            l0Hash: '0'.repeat(64),
            permissionMode: 'request-review',
            agentName: 'selected-native-agent',
          },
          timestamp: Date.now(),
        };
        yield { type: 'text', catId: 'gemini38', content: 'OK', timestamp: Date.now() };
        yield { type: 'done', catId: 'gemini38', timestamp: Date.now() };
      },
    };
    const deps = {
      ...makeDeps(),
      contextEpochOwner: new ContextEpochOwner(nativeEpochStore),
      sessionChainStore: new SessionChainStore(),
      threadStore: {
        get: async () => ({ projectPath: workspace, createdBy: 'user1' }),
        updateParticipantActivity: async () => {},
      },
      turnLifecycleHooks: new HostTurnLifecycleHooks(
        hooks,
        ({ ownerUserId, threadId }) => ownerUserId === 'user1' && threadId === 'thread-native-route-l0',
      ),
    };
    let storedSession;
    deps.sessionManager = {
      ...deps.sessionManager,
      get: async () => storedSession,
      store: async (_userId, _catId, _threadId, id) => {
        storedSession = id;
      },
    };
    const params = {
      catId: 'gemini38',
      service,
      prompt: 'Read the current task.',
      userId: 'user1',
      ownerAuthProvenance: 'strict',
      threadId: 'thread-native-route-l0',
      isLastCat: true,
      toolExecutionPolicy: { mode: 'read_only' },
    };
    const first = await collect(invokeSingleCat(deps, params));
    assert.equal(first.find((message) => message.type === 'error')?.error, undefined);
    const persisted = await deps.sessionChainStore.getActive('gemini38', params.threadId, 'user1');
    assert.equal(persisted.cliSessionId, nativeId);
    assert.equal(persisted.nativeSessionBinding.cliSessionId, nativeId);
    const resumed = await collect(invokeSingleCat(deps, { ...params, systemPrompt: dynamicPack }));
    assert.equal(resumed.find((message) => message.type === 'error')?.error, undefined);
    const epoch = nativeEpochStore.get('user1::gemini38::thread-native-route-l0');
    assert.equal(epoch.contextEpoch, 1, 'verified resume does not create another cold epoch');
    assert.equal(epoch.contextMode, 'hot');
    assert.equal(epoch.boundRuntimeSessionId, nativeId);
    assert.deepEqual(
      calls.map(({ sessionId }) => sessionId),
      [undefined, nativeId],
    );
    assert.ok(calls[0].prompt.includes(reference));
    assert.equal(calls[0].l0Digest, calls[1].l0Digest);
    const compatible = await prepareInvocationExecutionBinding(deps, {
      ...params,
      ownerAuthProvenance: 'compatibility_fallback',
    });
    assert.ok(!renderFrozenL0Input(compatible.frozenL0Input).includes(identity));
    for (const { l0, prompt, toolExecutionPolicy } of calls) {
      assert.ok(l0.includes(identity));
      assert.ok(!l0.includes(reference));
      assert.ok(!prompt.includes(identity));
      assert.ok(!l0.includes(dynamicPack));
      assert.deepEqual(toolExecutionPolicy, { mode: 'read_only' });
    }

    const { toolExecutionPolicy: _readOnly, ...ordinary } = params;
    const owner = await collect(invokeSingleCat(deps, ordinary));
    assert.equal(owner.find((message) => message.type === 'error')?.error, undefined);
    assert.equal(toolExecutionPolicyDenial(calls[2].toolExecutionPolicy, 'GET /api/callbacks/search-evidence'), null);
  });

  it('fails loud for OpenCode when thread projectPath is rejected by project-path validation', async () => {
    let invokedService = false;
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke() {
        invokedService = true;
        yield { type: 'done', catId: 'opencode', timestamp: Date.now() };
      },
    };

    const deps = {
      ...makeDeps(),
      threadStore: {
        get: async () => ({ projectPath: '/dev', createdBy: 'user1' }),
        updateParticipantActivity: async () => {},
      },
    };

    const msgs = await collect(
      invokeSingleCat(deps, {
        catId: 'opencode',
        service,
        prompt: 'test invalid project path',
        userId: 'user1',
        threadId: 'thread-invalid-project-path',
        isLastCat: true,
      }),
    );

    assert.equal(invokedService, false, 'OpenCode must not spawn when projectPath is invalid');
    assert.ok(
      msgs.some((m) => m.type === 'error' && String(m.error).includes('Invalid thread projectPath')),
      `expected invalid projectPath error, got: ${msgs.map((m) => m.type).join(',')}`,
    );
  });

  it('degrades for non-OpenCode when thread projectPath is rejected by project-path validation', async () => {
    let invokedService = false;
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke(_prompt, options) {
        invokedService = true;
        assert.equal(options?.workingDirectory, undefined);
        yield { type: 'done', catId: 'opus', timestamp: Date.now() };
      },
    };

    const deps = {
      ...makeDeps(),
      threadStore: {
        get: async () => ({ projectPath: '/dev', createdBy: 'user1' }),
        updateParticipantActivity: async () => {},
      },
    };

    const msgs = await collect(
      invokeSingleCat(deps, {
        catId: 'opus',
        service,
        prompt: 'test invalid project path degrade',
        userId: 'user1',
        threadId: 'thread-invalid-project-path-non-opencode',
        isLastCat: true,
      }),
    );

    assert.equal(invokedService, true, 'non-OpenCode providers keep best-effort fallback');
    assert.ok(
      msgs.some((m) => m.type === 'done'),
      'should reach done',
    );
    assert.ok(
      !msgs.some((m) => m.type === 'error' && String(m.error).includes('Invalid thread projectPath')),
      'non-OpenCode provider must not hard-fail historical invalid projectPath',
    );
  });

  it('degrades when thread workspace lookup fails before spawn', async () => {
    let invokedService = false;
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke(_prompt, options) {
        invokedService = true;
        assert.equal(options?.workingDirectory, undefined);
        yield { type: 'done', catId: 'opus', timestamp: Date.now() };
      },
    };

    const deps = {
      ...makeDeps(),
      threadStore: {
        get: async () => {
          throw new Error('thread store unavailable');
        },
        updateParticipantActivity: async () => {},
      },
    };

    const msgs = await collect(
      invokeSingleCat(deps, {
        catId: 'opus',
        service,
        prompt: 'test workspace lookup failure degrade',
        userId: 'user1',
        threadId: 'thread-workspace-lookup-fails',
        isLastCat: true,
      }),
    );

    assert.equal(invokedService, true, 'threadStore transient failure should keep best-effort fallback');
    assert.ok(
      msgs.some((m) => m.type === 'done'),
      'should reach done',
    );
    assert.ok(
      !msgs.some((m) => m.type === 'error' && String(m.error).includes('Unable to resolve thread workspace')),
      'threadStore transient failure must not hard-fail invocation',
    );
  });

  it('fails loud for OpenCode when thread workspace lookup fails before spawn', async () => {
    let invokedService = false;
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke() {
        invokedService = true;
        yield { type: 'done', catId: 'opencode', timestamp: Date.now() };
      },
    };

    const deps = {
      ...makeDeps(),
      threadStore: {
        get: async () => {
          throw new Error('thread store unavailable');
        },
        updateParticipantActivity: async () => {},
      },
    };

    const msgs = await collect(
      invokeSingleCat(deps, {
        catId: 'opencode',
        service,
        prompt: 'test opencode workspace lookup failure',
        userId: 'user1',
        threadId: 'thread-opencode-workspace-lookup-fails',
        isLastCat: true,
      }),
    );

    assert.equal(invokedService, false, 'OpenCode must not inherit runtime cwd when workspace lookup fails');
    assert.ok(
      msgs.some((m) => m.type === 'error' && String(m.error).includes('Unable to resolve thread workspace')),
      `expected OpenCode workspace lookup error, got: ${msgs.map((m) => m.type).join(',')}`,
    );
  });

  it('F302: sidecar-free external project resolves bound accounts from the runtime root', async () => {
    // Regression: thread.projectPath points to an external repository with no Clowder AI sidecar.
    // Account resolution must always use process.cwd() (the runtime root).
    const { createProviderProfile } = await import('./helpers/create-test-account.js');

    // runtimeRoot = where the API process runs (has the custom account)
    const runtimeRoot = await mkdtemp(join(tmpdir(), 'account-runtime-root-'));
    const runtimeApiDir = join(runtimeRoot, 'packages', 'api');
    await mkdir(runtimeApiDir, { recursive: true });
    await writeFile(join(runtimeRoot, 'pnpm-workspace.yaml'), 'packages:\n  - "packages/*"\n', 'utf-8');

    // devRoot = where thread.projectPath points (no .cat-cafe directory at all)
    const devRoot = await mkdtemp(join(tmpdir(), 'account-dev-root-'));
    const devApiDir = join(devRoot, 'packages', 'api');
    await mkdir(devApiDir, { recursive: true });
    await writeFile(join(devRoot, 'pnpm-workspace.yaml'), 'packages:\n  - "packages/*"\n', 'utf-8');
    // Create the custom account only in runtimeRoot
    const customProfile = await createProviderProfile(runtimeRoot, {
      provider: 'openai',
      name: 'custom-runtime-only',
      mode: 'api_key',
      authType: 'api_key',
      protocol: 'openai',
      baseUrl: 'https://custom.example.com/v1',
      apiKey: 'sk-custom-key',
      models: ['custom-model'],
      setActive: false,
    });

    const registrySnapshot = catRegistry.getAllConfigs();
    const originalConfig = catRegistry.tryGet('opencode')?.config;
    assert.ok(originalConfig);
    const boundCatId = 'opencode-divergent-path-test';
    catRegistry.register(boundCatId, {
      ...originalConfig,
      id: boundCatId,
      mentionPatterns: [`@${boundCatId}`],
      clientId: 'opencode',
      accountRef: customProfile.id,
      defaultModel: 'custom-model',
      provider: 'custom',
    });

    const optionsSeen = [];
    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke(_prompt, options) {
        optionsSeen.push(options ?? {});
        yield { type: 'done', catId: 'opencode', timestamp: Date.now() };
      },
    };

    // threadStore returns devRoot as projectPath — simulates Hub-created thread
    const deps = {
      ...makeDeps(),
      threadStore: {
        get: async () => ({ projectPath: devRoot, createdBy: 'user1' }),
        updateParticipantActivity: async () => {},
      },
    };

    const previousCwd = process.cwd();
    try {
      // process.cwd() = runtimeRoot (where the custom account exists)
      process.chdir(runtimeApiDir);
      const msgs = await collect(
        invokeSingleCat(deps, {
          catId: boundCatId,
          service,
          prompt: 'test divergent projectPath account resolution',
          userId: 'user-divergent',
          threadId: 'thread-divergent',
          isLastCat: true,
        }),
      );
      // Must reach done — account resolution should succeed via process.cwd().
      // If it used thread.projectPath (devRoot), it would throw "bound account not found".
      assert.ok(
        msgs.some((m) => m.type === 'done'),
        'invocation must succeed despite divergent thread.projectPath',
      );
      assert.ok(
        !msgs.some((m) => m.type === 'error' && m.error?.includes('bound account')),
        'must NOT fail with "bound account not found"',
      );
    } finally {
      process.chdir(previousCwd);
      catRegistry.reset();
      for (const [id, config] of Object.entries(registrySnapshot)) {
        catRegistry.register(id, config);
      }
      await rmWithRetry(runtimeRoot);
      await rmWithRetry(devRoot);
    }
  });

  it('#679: skips auto-seal when usage is cumulative (Gemini CLI token stats)', async () => {
    const { SessionChainStore } = await import('../dist/domains/cats/services/stores/ports/SessionChainStore.js');
    const sessionChainStore = new SessionChainStore();

    sessionChainStore.create({
      catId: 'gemini',
      threadId: 'thread-gemini-cumul',
      userId: 'user-gemini-cumul',
      compressionCount: 0,
      cliSessionId: 'cli-gemini-cumul',
    });

    const sealRequests = [];
    const sessionSealer = {
      requestSeal: async (input) => {
        sealRequests.push(input);
        return { accepted: true, status: 'sealing' };
      },
      finalize: async () => {},
      reconcileStuck: async () => 0,
      reconcileAllStuck: async () => 0,
    };

    const service = {
      l0CompilerFn: dummyL0CompilerFn,
      async *invoke() {
        yield { type: 'session_init', catId: 'gemini', sessionId: 'cli-gemini-cumul', timestamp: Date.now() };
        yield {
          type: 'done',
          catId: 'gemini',
          timestamp: Date.now(),
          metadata: {
            provider: 'google',
            model: 'gemini-2.5-pro',
            usage: {
              // Gemini CLI stats are CUMULATIVE across all turns.
              // After 10 turns, inputTokens = 800k (cumulative), but actual
              // context fill is only ~80k. Without the guard, this 800k / 1M
              // triggers auto-seal at 80% threshold.
              inputTokens: 800000,
              totalTokens: 850000,
              outputTokens: 50000,
              contextWindowSize: 1000000,
              isCumulativeUsage: true,
            },
          },
        };
      },
    };

    const deps = {
      ...makeDeps(),
      sessionChainStore,
      sessionSealer,
    };

    const msgs = await collect(
      invokeSingleCat(deps, {
        catId: 'gemini',
        service,
        prompt: 'test',
        userId: 'user-gemini-cumul',
        threadId: 'thread-gemini-cumul',
        isLastCat: true,
      }),
    );

    // Must NOT emit context_health at all — cumulative tokens produce fake fillRatio
    const healthInfos = msgs.filter((m) => {
      if (m.type !== 'system_info') return false;
      try {
        return JSON.parse(m.content).type === 'context_health';
      } catch {
        return false;
      }
    });
    assert.equal(healthInfos.length, 0, 'must not emit context_health for cumulative Gemini token stats');

    // Must NOT trigger auto-seal either
    const hasSealRequested = msgs.some((m) => {
      if (m.type !== 'system_info') return false;
      try {
        return JSON.parse(m.content).type === 'session_seal_requested';
      } catch {
        return false;
      }
    });
    assert.equal(hasSealRequested, false, 'must not trigger auto-seal on cumulative Gemini token stats');
    assert.equal(sealRequests.length, 0, 'must not request seal on cumulative Gemini token stats');

    // Raw invocation_usage should still be emitted (telemetry preserved)
    const usageInfo = msgs.find((m) => {
      if (m.type !== 'system_info') return false;
      try {
        return JSON.parse(m.content).type === 'invocation_usage';
      } catch {
        return false;
      }
    });
    assert.ok(usageInfo, 'should still emit invocation_usage for telemetry');
  });
});

// F155: Old pre-invocation guide routing hook tests removed.
// Guide matching now happens at routing layer (route-serial/route-parallel)
// and is injected via SystemPromptBuilder + guide-interaction skill.
// New tests for the routing-layer matching should be added separately.
