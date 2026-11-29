import './helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { describe, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { catRegistry } from '@cat-cafe/shared';
import { invokeSingleCat } from '../dist/domains/cats/services/agents/invocation/invoke-single-cat.js';
import { ContextEpochOwner } from '../dist/domains/cats/services/session/context/ContextEpochOwner.js';
import { PresentationLedger } from '../dist/domains/cats/services/session/context/PresentationLedger.js';
import { InMemoryContextEpochStore } from '../dist/domains/cats/services/stores/ports/ContextEpochStore.js';
import { InMemoryPresentationLedgerStore } from '../dist/domains/cats/services/stores/ports/PresentationLedgerStore.js';
import { SessionChainStore } from '../dist/domains/cats/services/stores/ports/SessionChainStore.js';
import { matterOpeningDirectorySnapshot } from '../dist/domains/memory/matters/matter-opening-directory.js';
import {
  decidePreActionReminderTurn,
  PRE_ACTION_MEMORY_REMINDER,
  PRE_ACTION_REMINDER_FAMILY_SWITCH,
  PRE_ACTION_REMINDER_HOLDOUT_RATE,
  resolvePreActionReminderFamily,
} from '../dist/domains/memory/matters/pre-action-reminder.js';
import {
  clearPreActionReminderSessionCache,
  PreActionReminderTurnTracker,
  readPreActionReminderObservations,
  recordPreActionReminderOutcome,
  recordPreActionReminderOutcomeByInvocation,
  recordPreActionReminderTurnGradeByInvocation,
  summarizePreActionReminderObservations,
} from '../dist/domains/memory/matters/pre-action-reminder-log.js';

const execFileAsync = promisify(execFile);
const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../..');
const GRADE_CLI_PATH = join(REPO_ROOT, 'scripts/pre-action-reminder-grade.mjs');

const FROZEN_REMINDER =
  '动手前，先查这件事在家里的过去：研究过吗？他说过、否过什么？这类东西有什么规矩？涉及的猫或人有什么已知情况？拿题目关键词搜一次。行家会怎么做，也想一下。';

function extractDirectory(prompt) {
  const parts = prompt.split('[事情目录]');
  assert.equal(parts.length, 2, 'must have exactly one [事情目录] block and no extra injected block');
  const endIdx = parts[1].indexOf('[/事情目录]');
  assert.ok(endIdx >= 0, 'directory block must close cleanly');
  return parts[1].slice(0, endIdx);
}

function directoryOpeningLines(prompt) {
  return extractDirectory(prompt)
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

function registerTestCat(catId, overrides) {
  if (catRegistry.has(catId)) return;
  const base = catRegistry.getOrThrow('opus').config;
  catRegistry.register(catId, {
    ...base,
    id: catId,
    name: catId,
    displayName: catId,
    ...overrides,
  });
}

function buildHarness({
  catId,
  randomSequence = [0.9],
  familySwitch,
  holdoutRate,
  logPath,
  acpCommand,
  acpStartupArgs,
  invocationOrigin = 'interactive',
  providerEventsFactory,
  sessionChainStore,
  initialSessionId = 'runtime-pre-action',
} = {}) {
  const epochStore = new InMemoryContextEpochStore();
  const ledger = new PresentationLedger(new InMemoryPresentationLedgerStore(epochStore));
  const pages = new Map([
    ['matter-a', { title: 'Alpha page', revision: 1 }],
    ['matter-b', { title: 'Bravo page', revision: 1 }],
  ]);
  const prompts = [];
  let rollIdx = 0;
  let currentSessionId = initialSessionId;
  let nextEvidence = { kind: 'started', runtimeSessionId: currentSessionId };
  let compactNext = false;
  let failNext = false;

  const deps = {
    registry: {
      create: async () => ({ invocationId: `inv-par-${prompts.length + 1}`, callbackToken: 't' }),
      verify: async () => ({ ok: false, reason: 'unknown_invocation' }),
    },
    sessionManager: {
      get: async () => (prompts.length === 0 ? undefined : currentSessionId),
      getOrCreate: async () => ({}),
      store: async (_u, _c, _t, sid) => {
        currentSessionId = sid;
      },
      delete: async () => {},
      resolveWorkingDirectory: () => '/tmp/test',
    },
    threadStore: null,
    ...(sessionChainStore ? { sessionChainStore } : {}),
    apiUrl: 'http://127.0.0.1:3004',
    claudeCompactionHooks: () => ({ preCompact: async () => {}, postCompactContext: async () => undefined }),
    contextEpochOwner: new ContextEpochOwner(epochStore),
    presentationLedger: ledger,
    matterMemoryService: {
      async catalog() {
        return {
          items: [...pages].map(([matterId, page]) => ({
            matterId,
            title: page.title,
            revision: page.revision,
            entryCount: 1,
            updatedAt: page.revision,
          })),
        };
      },
    },
  };

  const service = {
    contextCapability: () => ({
      provider: 'anthropic',
      carrier: 'agent_sdk',
      reportsRuntimeWindow: true,
      authoritativeUsage: true,
      usageTelemetry: 'available',
      nativeWindowControl: false,
      nativeCompressionControl: false,
      observesCompression: true,
      reason: 'pre-action reminder test',
    }),
    async *invokeWithContinuityPreflight(preflight) {
      const settled = await preflight.settle({ evidence: nextEvidence });
      prompts.push(settled.prompt);
      if (failNext) {
        failNext = false;
        yield { type: 'error', catId, error: 'provider_rejected', timestamp: Date.now() };
        yield { type: 'done', catId, errorCode: 'provider_failed', timestamp: Date.now() };
        return;
      }
      if (providerEventsFactory) {
        for (const ev of providerEventsFactory(prompts.length, catId)) {
          yield ev;
        }
      }
      yield { type: 'text', catId, content: 'ok', timestamp: Date.now() };
      if (compactNext) {
        compactNext = false;
        yield {
          type: 'provider_signal',
          catId,
          content: JSON.stringify({ type: 'compact_boundary', catId }),
          contextCompaction: { eventSource: 'claude_compact_boundary' },
          metadata: { provider: 'anthropic', model: 'claude-opus-5-5', sessionId: currentSessionId },
          timestamp: Date.now(),
        };
      }
      yield { type: 'done', catId, timestamp: Date.now() };
    },
  };

  const params = {
    catId,
    service,
    prompt: '帮我查一下这个功能怎么改',
    userId: 'owner',
    threadId: `thread-par-${catId}`,
    isLastCat: true,
    ownerAuthProvenance: 'strict',
    invocationOrigin,
    contextPromptFactory: async () => ({ prompt: 'turn body', promptMessageIds: [] }),
    preActionReminderOptions: {
      random: () => {
        const value = randomSequence[Math.min(rollIdx, randomSequence.length - 1)];
        rollIdx += 1;
        return value;
      },
      ...(familySwitch ? { familySwitch } : {}),
      ...(holdoutRate !== undefined ? { holdoutRate } : {}),
      ...(logPath ? { logPath } : {}),
      ...(acpCommand ? { acpCommand } : {}),
      ...(acpStartupArgs ? { acpStartupArgs } : {}),
    },
  };

  return {
    prompts,
    resumeNext() {
      nextEvidence = {
        kind: 'resumed',
        requestedRuntimeSessionId: currentSessionId,
        runtimeSessionId: currentSessionId,
      };
    },
    freshSessionNext(newSessionId) {
      currentSessionId = newSessionId;
      nextEvidence = { kind: 'started', runtimeSessionId: newSessionId };
    },
    compactNext() {
      compactNext = true;
    },
    failNext() {
      failNext = true;
    },
    async turn() {
      const turnSeq = prompts.length + 1;
      for await (const _ of invokeSingleCat(deps, {
        ...params,
        executionCausal: { triggerMessageId: `msg-trigger-${turnSeq}` },
      })) {
      }
      return prompts.at(-1);
    },
  };
}

describe('F332 pre-action reminder copy and placement', () => {
  test('uses the frozen copy verbatim inside the first two lines of the matter directory without a new block', async () => {
    assert.equal(PRE_ACTION_MEMORY_REMINDER, FROZEN_REMINDER);
    const service = {
      async catalog() {
        return {
          items: [{ matterId: 'm1', title: 'Matter 1', revision: 1, entryCount: 1, updatedAt: 1 }],
        };
      },
    };
    const withReminder = await matterOpeningDirectorySnapshot(service, 'owner', 'opus', 't1', {
      includePreActionReminder: true,
    });
    const withoutReminder = await matterOpeningDirectorySnapshot(service, 'owner', 'opus', 't1', {
      includePreActionReminder: false,
    });

    const renderedOn = withReminder.render();
    const renderedOff = withoutReminder.render();
    const linesOn = directoryOpeningLines(renderedOn);
    const linesOff = directoryOpeningLines(renderedOff);

    assert.equal(withReminder.preActionReminderIncluded, true);
    assert.equal(withoutReminder.preActionReminderIncluded, false);
    assert.ok(linesOn.slice(0, 2).some((line) => line.includes(FROZEN_REMINDER)));
    assert.equal(
      linesOn.findIndex((line) => line.startsWith('{')),
      linesOff.findIndex((line) => line.startsWith('{')),
      'reminder must live inside the existing two opening lines without adding a new block or line',
    );
    assert.ok(!renderedOff.includes(FROZEN_REMINDER));
  });
});

describe('F332 pre-action reminder family switch (no hardcoded catId)', () => {
  test('enables Claude, Kimi, AGY/Gemini and disables Codex, DSH, and unknown families by config', () => {
    assert.equal(PRE_ACTION_REMINDER_FAMILY_SWITCH.claude, true);
    assert.equal(PRE_ACTION_REMINDER_FAMILY_SWITCH.kimi, true);
    assert.equal(PRE_ACTION_REMINDER_FAMILY_SWITCH.agy_gemini, true);
    assert.equal(PRE_ACTION_REMINDER_FAMILY_SWITCH.codex, false);
    assert.equal(PRE_ACTION_REMINDER_FAMILY_SWITCH.dsh, false);
    assert.equal(PRE_ACTION_REMINDER_FAMILY_SWITCH.other, false);

    assert.equal(
      resolvePreActionReminderFamily({ catConfig: { clientId: 'anthropic', defaultModel: 'claude-opus-5-5' } }),
      'claude',
    );
    assert.equal(
      resolvePreActionReminderFamily({ catConfig: { clientId: 'kimi', defaultModel: 'kimi-code/k3.1-pro' } }),
      'kimi',
    );
    assert.equal(
      resolvePreActionReminderFamily({
        catConfig: { clientId: 'google', defaultModel: 'gemini-4-neon-high', agyProfile: { enabled: true } },
      }),
      'agy_gemini',
    );
    assert.equal(
      resolvePreActionReminderFamily({
        catConfig: { clientId: 'antigravity', defaultModel: 'gemini-4-argon-high' },
      }),
      'agy_gemini',
    );
    assert.equal(
      resolvePreActionReminderFamily({ catConfig: { clientId: 'openai', defaultModel: 'gpt-6.2-sol' } }),
      'codex',
    );
    assert.equal(
      resolvePreActionReminderFamily({
        catConfig: { clientId: 'acp', defaultModel: '["deepseek-official","deepseek-flash"]' },
        acpCommand: '/usr/local/bin/dsh',
        acpStartupArgs: ['acp'],
      }),
      'dsh',
    );
    assert.equal(
      resolvePreActionReminderFamily({
        catConfig: { clientId: 'opencode', provider: 'zhipu', defaultModel: 'zhipu/glm-5.2' },
      }),
      'other',
    );
  });

  test('routes non-standard catIds purely by family config during real invokeSingleCat', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'par-switch-'));
    const logPath = join(dir, 'pre-action-reminder.jsonl');
    try {
      registerTestCat('cat-alpha-claude', { clientId: 'anthropic', defaultModel: 'claude-sonnet-5-5' });
      registerTestCat('cat-beta-kimi', { clientId: 'kimi', defaultModel: 'kimi-code/k3.1-pro' });
      registerTestCat('cat-gamma-agy', {
        clientId: 'google',
        defaultModel: 'gemini-4-neon-high',
        agyProfile: { enabled: true },
      });
      registerTestCat('cat-delta-codex', { clientId: 'openai', defaultModel: 'gpt-6.2-sol' });
      registerTestCat('cat-epsilon-dsh', {
        clientId: 'acp',
        defaultModel: '["deepseek-official","deepseek-flash"]',
      });

      const claudePrompt = await buildHarness({ catId: 'cat-alpha-claude', randomSequence: [0.9], logPath }).turn();
      const kimiPrompt = await buildHarness({ catId: 'cat-beta-kimi', randomSequence: [0.9], logPath }).turn();
      const agyPrompt = await buildHarness({ catId: 'cat-gamma-agy', randomSequence: [0.9], logPath }).turn();
      const codexPrompt = await buildHarness({ catId: 'cat-delta-codex', randomSequence: [0.9], logPath }).turn();
      const dshPrompt = await buildHarness({
        catId: 'cat-epsilon-dsh',
        randomSequence: [0.9],
        logPath,
        acpCommand: 'dsh',
        acpStartupArgs: ['acp'],
      }).turn();

      assert.ok(extractDirectory(claudePrompt).includes(FROZEN_REMINDER));
      assert.ok(extractDirectory(kimiPrompt).includes(FROZEN_REMINDER));
      assert.ok(extractDirectory(agyPrompt).includes(FROZEN_REMINDER));
      assert.ok(!codexPrompt.includes(FROZEN_REMINDER));
      assert.ok(!dshPrompt.includes(FROZEN_REMINDER));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe('F332 pre-action reminder session-level holdout, hot turns, and compaction redraw', () => {
  test('locks assignment per native session on hot turns, redraws on compaction/new session, and tracks prior reminder exposure', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'par-hot-'));
    const logPath = join(dir, 'pre-action-reminder.jsonl');
    try {
      const sessionChainStore = new SessionChainStore();
      sessionChainStore.create({
        cliSessionId: 'runtime-sess-A',
        threadId: 'thread-par-opus',
        catId: 'opus',
        userId: 'owner',
      });
      // holdoutRate=0.25:
      // - Turn 1 (sess-A, epoch 1): draws 0.8 -> treatment (reminder shown, prior=false)
      // - Turn 2 (sess-A, epoch 1, hot): reuses treatment even though next random is 0.05 (prior=true)
      // - Turn 2 triggers compaction -> Turn 3 (sess-A, epoch 2, cold): redraws 0.05 -> control,
      //   but sessionHadPriorReminder=true (sess-A already received reminders before compaction)
      // - Turn 4 (sess-B, new native session): redraws 0.1 -> clean control (prior=false)
      // - Turn 5 (sess-B, hot): reuses control even though next random is 0.95 (prior=false)
      const h = buildHarness({
        catId: 'opus',
        initialSessionId: 'runtime-sess-A',
        randomSequence: [0.8, 0.05, 0.1, 0.95],
        holdoutRate: 0.25,
        logPath,
        sessionChainStore,
      });

      const turn1 = await h.turn();
      assert.ok(extractDirectory(turn1).includes(FROZEN_REMINDER), 'turn 1 cold treatment shows reminder');
      assert.match(turn1, /Alpha page/, 'cold turn lists directory entries');

      h.resumeNext();
      h.compactNext();
      const turn2 = await h.turn();
      assert.ok(
        extractDirectory(turn2).includes(FROZEN_REMINDER),
        'hot turn in same session reuses treatment without redrawing',
      );
      assert.doesNotMatch(turn2, /Alpha page/, 'hot turn omits unchanged directory entries');

      const turn3 = await h.turn();
      assert.ok(!turn3.includes(FROZEN_REMINDER), 'post-compaction new epoch redraws and can land in control');
      assert.match(turn3, /Alpha page/, 'post-compaction cold turn resends full directory entries');
      assert.match(turn3, /Bravo page/, 'post-compaction cold turn resends all entries');

      h.freshSessionNext('runtime-sess-B');
      const turn4 = await h.turn();
      assert.ok(!turn4.includes(FROZEN_REMINDER), 'new native session redraws into clean control');
      assert.match(extractDirectory(turn4), /这是全家共用的记事本/, 'directory opening still stays on holdout');

      h.resumeNext();
      const turn5 = await h.turn();
      assert.ok(!turn5.includes(FROZEN_REMINDER), 'hot turn in control session keeps control without flipping');

      const turns = (await readPreActionReminderObservations(logPath)).filter((r) => r.kind === 'turn_observation');
      assert.equal(turns.length, 5);
      assert.equal(turns[0].arm, 'treatment');
      assert.equal(turns[0].assignmentReused, false);
      assert.equal(turns[0].sessionHadPriorReminder, false);

      assert.equal(turns[1].arm, 'treatment');
      assert.equal(turns[1].assignmentReused, true);
      assert.equal(turns[1].sessionHadPriorReminder, true);

      assert.equal(turns[2].arm, 'control');
      assert.equal(turns[2].assignmentReused, false);
      assert.equal(turns[2].sessionHadPriorReminder, true, 'compacted session keeps prior-reminder contamination flag');

      assert.equal(turns[3].arm, 'control');
      assert.equal(turns[3].assignmentReused, false);
      assert.equal(turns[3].sessionHadPriorReminder, false, 'brand-new native session starts clean');

      assert.equal(turns[4].arm, 'control');
      assert.equal(turns[4].assignmentReused, true);
      assert.equal(turns[4].sessionHadPriorReminder, false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('keeps assignment sticky across resumed non-preflight native sessions (Kimi ACP) and survives cache reset (restart)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'par-kimi-sticky-'));
    const logPath = join(dir, 'pre-action-reminder.jsonl');
    try {
      registerTestCat('cat-kimi-sticky', { clientId: 'kimi', defaultModel: 'kimi-code/k3.1-pro' });
      const prompts = [];
      let storedSessionId;
      let invocationSeq = 0;
      let rollIdx = 0;
      // Turn 1 draws 0.1 -> control on kimi-native-1;
      // Turn 2 & 3 (after cache reset simulating restart) resume kimi-native-1 -> must stay control despite 0.95;
      // Turn 4 starts kimi-native-2 -> redraws 0.95 -> treatment.
      const rolls = [0.1, 0.95, 0.95];
      const deps = {
        registry: {
          create: async () => ({ invocationId: `inv-kimi-sticky-${++invocationSeq}`, callbackToken: 't' }),
          verify: async () => ({ ok: false, reason: 'unknown_invocation' }),
        },
        sessionManager: {
          get: async () => storedSessionId,
          getOrCreate: async () => ({}),
          store: async (_u, _c, _t, sid) => {
            storedSessionId = sid;
          },
          delete: async () => {},
          resolveWorkingDirectory: () => '/tmp/test',
        },
        contextEpochOwner: new ContextEpochOwner(new InMemoryContextEpochStore()),
        threadStore: null,
        apiUrl: 'http://127.0.0.1:3004',
        matterMemoryService: {
          async catalog() {
            return {
              items: [{ matterId: 'm-kimi', title: 'Kimi matter', revision: 1, entryCount: 1, updatedAt: 1 }],
            };
          },
        },
      };

      const runTurn = async (emittedSessionId) => {
        const params = {
          catId: 'cat-kimi-sticky',
          service: {
            async *invoke(prompt) {
              prompts.push(prompt);
              if (emittedSessionId) {
                yield {
                  type: 'session_init',
                  catId: 'cat-kimi-sticky',
                  sessionId: emittedSessionId,
                  timestamp: Date.now(),
                };
              }
              yield { type: 'text', catId: 'cat-kimi-sticky', content: 'ok', timestamp: Date.now() };
              yield { type: 'done', catId: 'cat-kimi-sticky', timestamp: Date.now() };
            },
          },
          prompt: '继续帮我查这个事情',
          userId: 'owner',
          threadId: 'thread-kimi-sticky',
          isLastCat: true,
          ownerAuthProvenance: 'strict',
          invocationOrigin: 'interactive',
          preActionReminderOptions: {
            holdoutRate: 0.25,
            random: () => rolls[Math.min(rollIdx++, rolls.length - 1)],
            logPath,
          },
        };
        for await (const _ of invokeSingleCat(deps, params)) {
        }
        return prompts.at(-1);
      };

      const t1 = await runTurn('kimi-native-1');
      assert.ok(!t1.includes(FROZEN_REMINDER), 'turn 1 draws control');

      const t2 = await runTurn('kimi-native-1');
      assert.ok(!t2.includes(FROZEN_REMINDER), 'turn 2 resumes kimi-native-1 and stays control');

      // Simulate process restart by wiping in-memory session cache; recovery must read pre-action-reminder.jsonl.
      clearPreActionReminderSessionCache(logPath);
      const t3 = await runTurn('kimi-native-1');
      assert.ok(!t3.includes(FROZEN_REMINDER), 'turn 3 after restart still honors kimi-native-1 control cohort');

      storedSessionId = undefined;
      const t4 = await runTurn('kimi-native-2');
      assert.ok(
        !t4.includes(FROZEN_REMINDER),
        'same thread keeps thread-level control even when ACP swaps native session',
      );

      const records = await readPreActionReminderObservations(logPath);
      assert.equal(records.length, 4);
      assert.equal(records[0].assignmentUnit, 'thread');
      assert.equal(records[0].nativeSessionId, 'kimi-native-1');
      assert.equal(records[0].arm, 'control');
      assert.equal(records[0].assignmentReused, false);
      assert.equal(records[1].arm, 'control');
      assert.equal(records[1].assignmentReused, true);
      assert.equal(records[2].arm, 'control');
      assert.equal(records[2].assignmentReused, true);
      // Same thread even after ACP internal session replacement keeps thread-level cohort
      assert.equal(records[3].nativeSessionId, 'kimi-native-2');
      assert.equal(records[3].arm, 'control');
      assert.equal(records[3].assignmentReused, true);
      assert.equal(records[3].sessionHadPriorReminder, false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('P1-A: non-preflight ACP uses explicit thread-level cohort (new thread redraws, ACP load-failure session swap stays coherent)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'par-acp-thread-'));
    const logPath = join(dir, 'pre-action-reminder.jsonl');
    try {
      registerTestCat('cat-kimi-thread-cohort', { clientId: 'kimi', defaultModel: 'kimi-code/k3.1-pro' });
      let storedSessionId;
      let invocationSeq = 0;
      let rollIdx = 0;
      const rolls = [0.05, 0.9];
      const runTurn = async (threadId, emittedSessionId) => {
        const deps = {
          registry: {
            create: async () => ({ invocationId: `inv-ktc-${++invocationSeq}`, callbackToken: 't' }),
            verify: async () => ({ ok: false, reason: 'unknown_invocation' }),
          },
          sessionManager: {
            get: async () => storedSessionId,
            getOrCreate: async () => ({}),
            store: async (_u, _c, _t, sid) => {
              storedSessionId = sid;
            },
            delete: async () => {},
            resolveWorkingDirectory: () => '/tmp/test',
          },
          contextEpochOwner: new ContextEpochOwner(new InMemoryContextEpochStore()),
          threadStore: null,
          apiUrl: 'http://127.0.0.1:3004',
          matterMemoryService: {
            async catalog() {
              return { items: [{ matterId: 'm1', title: 'M1', revision: 1, entryCount: 1, updatedAt: 1 }] };
            },
          },
        };
        const prompts = [];
        const params = {
          catId: 'cat-kimi-thread-cohort',
          service: {
            async *invoke(prompt) {
              prompts.push(prompt);
              yield {
                type: 'session_init',
                catId: 'cat-kimi-thread-cohort',
                sessionId: emittedSessionId,
                timestamp: Date.now(),
              };
              yield { type: 'text', catId: 'cat-kimi-thread-cohort', content: 'ok', timestamp: Date.now() };
              yield { type: 'done', catId: 'cat-kimi-thread-cohort', timestamp: Date.now() };
            },
          },
          prompt: '继续查一下',
          userId: 'owner',
          threadId,
          isLastCat: true,
          ownerAuthProvenance: 'strict',
          invocationOrigin: 'interactive',
          preActionReminderOptions: {
            holdoutRate: 0.25,
            random: () => rolls[Math.min(rollIdx++, rolls.length - 1)],
            logPath,
          },
        };
        for await (const _ of invokeSingleCat(deps, params)) {
        }
        return prompts[0];
      };

      // Thread 1, turn 1: draws control
      const t1 = await runTurn('thread-acp-1', 'kimi-native-1');
      assert.ok(!t1.includes(FROZEN_REMINDER));
      // Thread 1, turn 2: Host still asks for kimi-native-1, adapter load-fails and creates kimi-native-2
      const t2 = await runTurn('thread-acp-1', 'kimi-native-2');
      assert.ok(!t2.includes(FROZEN_REMINDER));
      // Thread 2 (brand new thread): redraws 0.9 -> treatment
      storedSessionId = undefined;
      const t3 = await runTurn('thread-acp-2', 'kimi-native-3');
      assert.ok(extractDirectory(t3).includes(FROZEN_REMINDER));

      const records = await readPreActionReminderObservations(logPath);
      assert.equal(records.length, 3);
      assert.equal(records[0].assignmentUnit, 'thread');
      assert.equal(records[1].assignmentUnit, 'thread');
      assert.equal(records[1].assignmentReused, true);
      assert.equal(records[2].assignmentUnit, 'thread');
      assert.equal(records[2].assignmentReused, false);
      assert.equal(records[2].arm, 'treatment');
      assert.equal(rollIdx, 2, 'exactly one draw per thread (2 threads = 2 draws)');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('P1-B: if JSONL append fails after reminder delivery, same session never enters clean control (in-process or after restart)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'par-log-fail-'));
    // Point logPath to a directory path on turn 1 so appendFile fails with EISDIR after delivery.
    const brokenLogPath = dir;
    const recoveredLogPath = join(dir, 'recovered.jsonl');
    try {
      const hFail = buildHarness({
        catId: 'opus',
        initialSessionId: 'sess-write-fail',
        randomSequence: [0.9, 0.05],
        holdoutRate: 0.25,
        logPath: brokenLogPath,
      });
      // Turn 1: treatment delivered, JSONL write fails (EISDIR)
      const turn1 = await hFail.turn();
      assert.ok(extractDirectory(turn1).includes(FROZEN_REMINDER));

      // Turn 2 (same process, same session): delivery-boundary in-memory index must still know sess-write-fail was exposed
      hFail.resumeNext();
      const turn2 = await hFail.turn();
      assert.ok(
        extractDirectory(turn2).includes(FROZEN_REMINDER),
        'in-process resumed turn must retain treatment and exposure even after JSONL append failed',
      );

      // Turn 3 (simulated restart with empty recovered log file, resuming same pre-existing session):
      // because turn 1 failed to persist, recovered file has no history -> must fail closed to unverified, NOT clean control.
      clearPreActionReminderSessionCache(recoveredLogPath);
      const hRestarted = buildHarness({
        catId: 'opus',
        initialSessionId: 'sess-write-fail',
        randomSequence: [0.05],
        holdoutRate: 0.25,
        logPath: recoveredLogPath,
      });
      hRestarted.resumeNext();
      await hRestarted.turn();
      await recordPreActionReminderTurnGradeByInvocation(
        { invocationId: 'inv-par-1', ordinaryNoSearchNeeded: true },
        { logPath: recoveredLogPath },
      );
      const records = await readPreActionReminderObservations(recoveredLogPath);
      const turn = records.find((r) => r.kind === 'turn_observation');
      assert.equal(turn.arm, 'control');
      assert.equal(turn.priorReminderEvidence, 'unverified');
      const summary = summarizePreActionReminderObservations(records);
      assert.equal(summary.byFamily.claude.control.turnCount, 0, 'failed-log session must never enter clean control');
      assert.equal(summary.byFamily.claude.control.ordinaryTurnCount, 0);
      assert.equal(summary.byFamily.claude.unverifiedControlTurnCount, 1);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('P1-B2: 3-epoch control -> treatment(append fails) -> control(writable again) never lets epoch 3 into clean control', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'par-3epoch-fail-'));
    const logPath = join(dir, 'pre-action-reminder.jsonl');
    const tempSwap = join(dir, 'saved.jsonl');
    try {
      const sessionChainStore = new SessionChainStore();
      sessionChainStore.create({
        cliSessionId: 'sess-3ep',
        threadId: 'thread-par-opus',
        catId: 'opus',
        userId: 'owner',
      });
      const h = buildHarness({
        catId: 'opus',
        initialSessionId: 'sess-3ep',
        // Epoch 1: 0.05 -> control (writes to disk)
        // Epoch 2: 0.90 -> treatment (delivered, but append fails because logPath is swapped to a directory)
        // Epoch 3: 0.05 -> control (logPath restored & writable, must see prior exposure from delivery boundary)
        randomSequence: [0.05, 0.9, 0.05],
        holdoutRate: 0.25,
        logPath,
        sessionChainStore,
      });

      h.compactNext();
      const t1 = await h.turn();
      assert.ok(!t1.includes(FROZEN_REMINDER), 'epoch 1 draws clean control');

      // Temporarily replace logPath with a directory so epoch 2 append fails after delivery
      const { renameSync, mkdirSync } = await import('node:fs');
      renameSync(logPath, tempSwap);
      mkdirSync(logPath);

      h.compactNext();
      const t2 = await h.turn();
      assert.ok(extractDirectory(t2).includes(FROZEN_REMINDER), 'epoch 2 draws treatment');

      // Restore writable logPath before epoch 3
      rmSync(logPath, { recursive: true, force: true });
      renameSync(tempSwap, logPath);

      const t3 = await h.turn();
      assert.ok(!t3.includes(FROZEN_REMINDER), 'epoch 3 draws control');

      const records = await readPreActionReminderObservations(logPath);
      const turns = records.filter((r) => r.kind === 'turn_observation');
      assert.equal(turns.length, 2, 'epoch 1 and epoch 3 persisted; epoch 2 write failed');
      assert.equal(turns[0].priorReminderEvidence, 'verified_clean');
      assert.equal(turns[1].arm, 'control');
      assert.equal(turns[1].sessionHadPriorReminder, true, 'delivery-boundary overlay must preserve epoch 2 exposure');
      assert.equal(turns[1].priorReminderEvidence, 'exposed');

      const summary = summarizePreActionReminderObservations(records);
      assert.equal(summary.byFamily.claude.control.turnCount, 1, 'clean control must remain 1, not 2');
      assert.equal(summary.byFamily.claude.contaminatedControlTurnCount, 1);

      // Even if a restart wiped in-memory overlay between epoch 2 write failure and epoch 3 (epoch gap 1 -> 3),
      // missing intermediate epoch must fail closed to unverified instead of verified_clean.
      clearPreActionReminderSessionCache(logPath);
      const stateAfterRestartGap = await (
        await import('../dist/domains/memory/matters/pre-action-reminder-log.js')
      ).lookupPreActionReminderSessionState(
        {
          cohortKey: 'owner:thread-par-opus:opus:session:sess-3ep:epoch:3',
          exposureScopeKey: 'owner:thread-par-opus:opus:session:sess-3ep',
          nativeSessionKey: 'owner:thread-par-opus:opus:session:sess-3ep',
          hasPreexistingNativeSession: true,
          tracksCompactionEpochs: true,
          contextEpoch: 3,
        },
        { logPath },
      );
      assert.notEqual(
        stateAfterRestartGap.priorReminderEvidence,
        'verified_clean',
        'epoch gap after restart must never be treated as verified_clean',
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('P1-B3: restart continuing the same epoch after a failed write fails closed to unverified, while genuine first entry into a new epoch stays verified_clean', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'par-same-ep-restart-'));
    const logPath = join(dir, 'pre-action-reminder.jsonl');
    const tempSwap = join(dir, 'saved.jsonl');
    const cleanLogPath = join(dir, 'clean-new-epoch.jsonl');
    try {
      const { renameSync, mkdirSync } = await import('node:fs');

      // Path 1: epoch 1 persisted control -> compact -> epoch 2 cold delivers treatment (write fails)
      // -> restore old log + wipe process cache (restart) -> continue same epoch 2 (hot, no 2nd compaction)
      // -> must fail closed to unverified so clean control stays 1 (not 2).
      const sessionChainStore = new SessionChainStore();
      sessionChainStore.create({
        cliSessionId: 'sess-same-ep',
        threadId: 'thread-par-opus',
        catId: 'opus',
        userId: 'owner',
      });
      const h = buildHarness({
        catId: 'opus',
        initialSessionId: 'sess-same-ep',
        randomSequence: [0.05, 0.9, 0.05],
        holdoutRate: 0.25,
        logPath,
        sessionChainStore,
      });

      h.compactNext();
      const t1 = await h.turn();
      assert.ok(!t1.includes(FROZEN_REMINDER), 'epoch 1 draws clean control');

      // Fail JSONL append on epoch 2 cold delivery
      renameSync(logPath, tempSwap);
      mkdirSync(logPath);

      h.resumeNext();
      const t2 = await h.turn();
      assert.ok(extractDirectory(t2).includes(FROZEN_REMINDER), 'epoch 2 cold delivers treatment');

      // Restore epoch-1-only log and wipe in-memory cache to simulate process restart;
      // ContextEpochOwner still knows epoch 2 cold was consumed, so turn 3 enters epoch 2 as hot.
      rmSync(logPath, { recursive: true, force: true });
      renameSync(tempSwap, logPath);
      clearPreActionReminderSessionCache(logPath);

      h.resumeNext();
      const t3 = await h.turn();
      assert.ok(!t3.includes(FROZEN_REMINDER), 'turn 3 draws control after restart');

      const records = await readPreActionReminderObservations(logPath);
      const turns = records.filter((r) => r.kind === 'turn_observation');
      assert.equal(turns.length, 2, 'epoch 1 and restarted epoch 2 turn 3 persisted');
      assert.equal(turns[1].contextMode, 'hot');
      assert.equal(turns[1].contextEpoch, 2);
      assert.equal(turns[1].arm, 'control');
      assert.equal(
        turns[1].priorReminderEvidence,
        'unverified',
        'hot continuation of an epoch missing from the log must fail closed to unverified',
      );
      assert.equal(turns[1].cohortEntryEvidence, 'unverified');

      const summary = summarizePreActionReminderObservations(records);
      assert.equal(summary.byFamily.claude.control.turnCount, 1, 'clean control must remain 1, not 2');
      assert.equal(summary.byFamily.claude.unverifiedControlTurnCount, 1);

      // Path 2: genuine first entry into epoch 2 after clean control epoch 1 (cold, no lost delivery)
      const cleanChainStore = new SessionChainStore();
      cleanChainStore.create({
        cliSessionId: 'sess-clean-new-ep',
        threadId: 'thread-par-opus',
        catId: 'opus',
        userId: 'owner',
      });
      const hClean = buildHarness({
        catId: 'opus',
        initialSessionId: 'sess-clean-new-ep',
        randomSequence: [0.05, 0.05],
        holdoutRate: 0.25,
        logPath: cleanLogPath,
        sessionChainStore: cleanChainStore,
      });

      hClean.compactNext();
      await hClean.turn();
      // Simulate clean restart before first cold entry into epoch 2
      clearPreActionReminderSessionCache(cleanLogPath);
      hClean.resumeNext();
      await hClean.turn();

      const cleanRecords = await readPreActionReminderObservations(cleanLogPath);
      const cleanTurns = cleanRecords.filter((r) => r.kind === 'turn_observation');
      assert.equal(cleanTurns.length, 2);
      assert.equal(cleanTurns[1].contextMode, 'cold');
      assert.equal(cleanTurns[1].contextEpoch, 2);
      assert.equal(cleanTurns[1].priorReminderEvidence, 'verified_clean');
      assert.equal(cleanTurns[1].cohortEntryEvidence, 'verified_clean');
      const cleanSummary = summarizePreActionReminderObservations(cleanRecords);
      assert.equal(
        cleanSummary.byFamily.claude.control.turnCount,
        2,
        'genuine clean new epoch counts in clean control',
      );
      assert.equal(cleanSummary.byFamily.claude.unverifiedControlTurnCount, 0);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('P1-C: multi-query invocation rejects ambiguous blind backfill unless explicit originalQuery or queryIndex is selected', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'par-multi-q-'));
    const logPath = join(dir, 'pre-action-reminder.jsonl');
    try {
      const h = buildHarness({
        catId: 'opus',
        initialSessionId: 'sess-multi-q',
        randomSequence: [0.9],
        holdoutRate: 0.25,
        logPath,
        providerEventsFactory: (_n, catId) => [
          {
            type: 'tool_use',
            catId,
            toolName: 'cat_cafe_search_evidence',
            toolUseId: 'q0',
            toolInput: { query: '钛合金内裤' },
            timestamp: Date.now(),
          },
          {
            type: 'tool_result',
            catId,
            toolUseId: 'q0',
            toolResultStatus: 'ok',
            content: '<recall-meta>{"resultStatus":"counted","resultCount":1}</recall-meta>',
            timestamp: Date.now(),
          },
          {
            type: 'tool_use',
            catId,
            toolName: 'cat_cafe_search_evidence',
            toolUseId: 'q1',
            toolInput: { query: 'cat-planet 奇观高概念' },
            timestamp: Date.now(),
          },
          {
            type: 'tool_result',
            catId,
            toolUseId: 'q1',
            toolResultStatus: 'ok',
            content: '<recall-meta>{"resultStatus":"no_results","resultCount":0}</recall-meta>',
            timestamp: Date.now(),
          },
        ],
      });
      await h.turn();

      await assert.rejects(
        () =>
          recordPreActionReminderOutcomeByInvocation(
            {
              invocationId: 'inv-par-1',
              recalledAndOpened: false,
              targetDocument: 'cat-planet:docs/plans/2026-11-13-f329-high-concept.md',
            },
            { logPath },
          ),
        /pre_action_reminder_ambiguous_original_query/,
      );

      // Selecting queryIndex=1 via CLI picks the matching query instead of query 0
      const graded = JSON.parse(
        (
          await execFileAsync('node', [
            GRADE_CLI_PATH,
            'grade',
            '--log',
            logPath,
            '--invocation-id',
            'inv-par-1',
            '--has-opportunity',
            'true',
            '--recalled-and-opened',
            'false',
            '--target-document',
            'cat-planet:docs/plans/2026-11-13-f329-high-concept.md',
            '--query-index',
            '1',
          ])
        ).stdout,
      );
      assert.equal(graded.written.opportunityOutcome.originalQuery, 'cat-planet 奇观高概念');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('decidePreActionReminderTurn partitions enabled family into control and treatment by holdoutRate', () => {
    assert.ok(PRE_ACTION_REMINDER_HOLDOUT_RATE > 0 && PRE_ACTION_REMINDER_HOLDOUT_RATE < 0.5);
    const control = decidePreActionReminderTurn({
      family: 'agy_gemini',
      holdoutRate: 0.25,
      random: () => 0.1,
    });
    const treatment = decidePreActionReminderTurn({
      family: 'agy_gemini',
      holdoutRate: 0.25,
      random: () => 0.25,
    });
    const disabled = decidePreActionReminderTurn({
      family: 'codex',
      holdoutRate: 0.25,
      random: () => 0.99,
    });

    assert.equal(control.arm, 'control');
    assert.equal(control.reminderShown, false);
    assert.equal(treatment.arm, 'treatment');
    assert.equal(treatment.reminderShown, true);
    assert.equal(disabled.arm, 'disabled');
    assert.equal(disabled.reminderShown, false);
  });
});

describe('F332 pre-action reminder control-group logging and natural miss tracking', () => {
  test('excludes contaminated control turns from clean control summary while logging natural misses with original query and target doc', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'par-log-'));
    const logPath = join(dir, 'pre-action-reminder.jsonl');
    try {
      const sessionChainStore = new SessionChainStore();
      sessionChainStore.create({
        cliSessionId: 'runtime-log-A',
        threadId: 'thread-par-opus',
        catId: 'opus',
        userId: 'owner',
      });
      const h = buildHarness({
        catId: 'opus',
        initialSessionId: 'runtime-log-A',
        // Turn 1 (sess-A, epoch 1): draws 0.8 -> treatment (2 searches, 1 opened), compacts
        // Turn 2 (sess-A, epoch 2): redraws 0.05 -> contaminated control (1 search; sessionHadPriorReminder=true, excluded from clean control)
        // Turn 3 (sess-B, new session): draws 0.05 -> clean control (0 searches; sessionHadPriorReminder=false)
        // Turn 4 (sess-C, failed delivery): not logged
        randomSequence: [0.8, 0.05, 0.05, 0.9],
        holdoutRate: 0.25,
        logPath,
        sessionChainStore,
        providerEventsFactory: (turnNumber, catId) => {
          if (turnNumber === 1) {
            return [
              {
                type: 'tool_use',
                catId,
                toolName: 'mcp__cat-cafe-memory__cat_cafe_search_evidence',
                toolUseId: 'tu-1',
                toolInput: { query: '钛合金内裤' },
                timestamp: Date.now(),
              },
              {
                type: 'tool_result',
                catId,
                toolUseId: 'tu-1',
                toolResultStatus: 'ok',
                content:
                  'readRef: {"kind":"file","path":"cat-cafe://published/abc/doc%3Ataste%2Freal-risk","startLine":1,"endLine":120}\n<recall-meta>{"resultStatus":"counted","resultCount":1}</recall-meta>',
                timestamp: Date.now(),
              },
              {
                type: 'tool_use',
                catId,
                toolName: 'mcp__cat-cafe-memory__cat_cafe_read_memory',
                toolUseId: 'tu-2',
                toolInput: {
                  ref: { kind: 'file', path: 'cat-cafe://published/abc/doc%3Ataste%2Freal-risk', startLine: 1 },
                },
                timestamp: Date.now(),
              },
              {
                type: 'tool_result',
                catId,
                toolUseId: 'tu-2',
                toolResultStatus: 'ok',
                content: '{"status":"ok","content":"real risk taste content"}',
                timestamp: Date.now(),
              },
              {
                type: 'tool_use',
                catId,
                toolName: 'cat_cafe_search_evidence',
                toolUseId: 'tu-3',
                toolInput: { query: 'cat-planet 奇观高概念' },
                timestamp: Date.now(),
              },
              {
                type: 'tool_result',
                catId,
                toolUseId: 'tu-3',
                toolResultStatus: 'ok',
                content: '<recall-meta>{"resultStatus":"no_results","resultCount":0}</recall-meta>',
                timestamp: Date.now(),
              },
            ];
          }
          if (turnNumber === 2) {
            return [
              {
                type: 'tool_use',
                catId,
                toolName: 'cat_cafe_search_evidence',
                toolUseId: 'tu-4',
                toolInput: { query: '压缩后残余记忆搜索' },
                timestamp: Date.now(),
              },
              {
                type: 'tool_result',
                catId,
                toolUseId: 'tu-4',
                toolResultStatus: 'ok',
                content: '<recall-meta>{"resultStatus":"no_results","resultCount":0}</recall-meta>',
                timestamp: Date.now(),
              },
            ];
          }
          return [];
        },
      });

      h.compactNext();
      await h.turn();
      await h.turn();
      h.freshSessionNext('runtime-log-B');
      await h.turn();
      h.freshSessionNext('runtime-log-C');
      h.failNext();
      await h.turn();

      await recordPreActionReminderOutcome(
        {
          invocationId: 'inv-par-1',
          threadId: 'thread-par-opus',
          catId: 'opus',
          family: 'claude',
          arm: 'treatment',
          reminderShown: true,
          recalledAndOpened: true,
          originalQuery: '钛合金内裤',
          targetDocument: 'docs/taste/real-risk.md',
        },
        { logPath },
      );
      await recordPreActionReminderOutcome(
        {
          invocationId: 'inv-par-1',
          threadId: 'thread-par-opus',
          catId: 'opus',
          family: 'claude',
          arm: 'treatment',
          reminderShown: true,
          recalledAndOpened: false,
          originalQuery: 'cat-planet 奇观高概念',
          targetDocument: 'cat-planet:docs/plans/2026-11-13-f329-high-concept.md',
          repo: 'cat-planet',
        },
        { logPath },
      );
      // Outcome on contaminated control turn (inv-par-2 had prior reminder): must NOT pollute clean control group
      await recordPreActionReminderOutcome(
        {
          invocationId: 'inv-par-2',
          threadId: 'thread-par-opus',
          catId: 'opus',
          family: 'claude',
          arm: 'control',
          reminderShown: false,
          recalledAndOpened: true,
          originalQuery: '压缩后残余记忆搜索',
          targetDocument: 'docs/plans/contaminated.md',
        },
        { logPath },
      );
      // Outcome on clean control turn (inv-par-3 never received reminder and never searched):
      // backfill blindly by invocationId only, without passing arm/reminderShown/originalQuery.
      const blindOutcome = await recordPreActionReminderOutcomeByInvocation(
        {
          invocationId: 'inv-par-3',
          recalledAndOpened: false,
          targetDocument: 'docs/team/cat-dossier.md',
          repo: 'cat-cafe',
        },
        { logPath },
      );
      assert.equal(blindOutcome.arm, 'control');
      assert.equal(blindOutcome.reminderShown, false);
      assert.equal(blindOutcome.sessionHadPriorReminder, false);
      assert.equal(blindOutcome.originalQuery, null);

      // Grade which turns are genuinely ordinary no-search-needed work turns (P1-2).
      await recordPreActionReminderTurnGradeByInvocation(
        { invocationId: 'inv-par-1', ordinaryNoSearchNeeded: true },
        { logPath },
      );
      await recordPreActionReminderTurnGradeByInvocation(
        { invocationId: 'inv-par-2', ordinaryNoSearchNeeded: true },
        { logPath },
      );
      await recordPreActionReminderTurnGradeByInvocation(
        { invocationId: 'inv-par-3', ordinaryNoSearchNeeded: true },
        { logPath },
      );

      const records = await readPreActionReminderObservations(logPath);
      const turns = records.filter((r) => r.kind === 'turn_observation');
      assert.equal(turns.length, 3, 'only delivered turns are logged as observations');
      assert.equal(turns[0].arm, 'treatment');
      assert.equal(turns[0].sessionHadPriorReminder, false);
      assert.equal(turns[0].priorReminderEvidence, 'verified_clean');
      assert.equal(turns[0].searchEvidenceCount, 2);
      assert.equal(turns[0].readMemoryCount, 1);
      assert.equal(turns[0].recalledAndOpenedCount, 1);
      assert.deepEqual(turns[0].zeroHitQueries, ['cat-planet 奇观高概念']);

      assert.equal(turns[1].arm, 'control');
      assert.equal(turns[1].sessionHadPriorReminder, true);
      assert.equal(turns[1].priorReminderEvidence, 'exposed');

      assert.equal(turns[2].arm, 'control');
      assert.equal(turns[2].sessionHadPriorReminder, false);
      assert.equal(turns[2].priorReminderEvidence, 'verified_clean');
      assert.equal(turns[2].searchEvidenceCount, 0);

      const summary = summarizePreActionReminderObservations(records);
      const claude = summary.byFamily.claude;
      assert.equal(claude.treatment.ordinaryTurnCount, 1);
      assert.equal(claude.treatment.ordinaryTurnAvgSearchEvidence, 2);
      assert.equal(claude.treatment.trueOpportunityCount, 2);
      assert.equal(claude.treatment.recalledAndOpenedCount, 1);

      // Clean control only counts inv-par-3 (0 searches, 1 opp, 0 recalled); inv-par-2 is segregated as contaminated
      assert.equal(claude.control.ordinaryTurnCount, 1);
      assert.equal(claude.control.ordinaryTurnAvgSearchEvidence, 0);
      assert.equal(claude.control.trueOpportunityCount, 1);
      assert.equal(claude.control.recalledAndOpenedCount, 0);
      assert.equal(claude.contaminatedControlTurnCount, 1);
      assert.equal(claude.contaminatedControlOpportunityCount, 1);
      assert.equal(claude.extraSearchEvidencePerOrdinaryTurn, 2);
      assert.equal(claude.exceedsCostThreshold, true);

      assert.equal(summary.naturalMisses.length, 2);
      assert.deepEqual(
        summary.naturalMisses.map((m) => ({
          originalQuery: m.originalQuery,
          targetDocument: m.targetDocument,
          reminderShown: m.reminderShown,
          arm: m.arm,
        })),
        [
          {
            originalQuery: 'cat-planet 奇观高概念',
            targetDocument: 'cat-planet:docs/plans/2026-11-13-f329-high-concept.md',
            reminderShown: true,
            arm: 'treatment',
          },
          {
            originalQuery: null,
            targetDocument: 'docs/team/cat-dossier.md',
            reminderShown: false,
            arm: 'control',
          },
        ],
      );

      const rawLines = readFileSync(logPath, 'utf8').trim().split('\n');
      assert.equal(rawLines.length, 10);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('P1-1: pre-existing native sessions without prior observation log are marked unverified and excluded symmetrically from both control and treatment', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'par-unverified-'));
    const logPath = join(dir, 'pre-action-reminder.jsonl');
    try {
      const runPreexisting = async ({ threadId, sessionId, invocationId, roll }) => {
        const deps = {
          registry: {
            create: async () => ({ invocationId, callbackToken: 't' }),
            verify: async () => ({ ok: false, reason: 'unknown_invocation' }),
          },
          sessionManager: {
            // Pre-existing session already active before rollout / log start
            get: async () => sessionId,
            getOrCreate: async () => ({}),
            store: async () => {},
            delete: async () => {},
            resolveWorkingDirectory: () => '/tmp/test',
          },
          contextEpochOwner: new ContextEpochOwner(new InMemoryContextEpochStore()),
          threadStore: null,
          apiUrl: 'http://127.0.0.1:3004',
          matterMemoryService: {
            async catalog() {
              return { items: [{ matterId: 'm-pre', title: 'Pre', revision: 1, entryCount: 1, updatedAt: 1 }] };
            },
          },
        };
        const params = {
          catId: 'opus',
          service: {
            async *invoke() {
              yield { type: 'text', catId: 'opus', content: 'ok', timestamp: Date.now() };
              yield { type: 'done', catId: 'opus', timestamp: Date.now() };
            },
          },
          prompt: '继续刚才的话题',
          userId: 'owner',
          threadId,
          isLastCat: true,
          ownerAuthProvenance: 'strict',
          invocationOrigin: 'interactive',
          preActionReminderOptions: { holdoutRate: 0.25, random: () => roll, logPath },
        };
        for await (const _ of invokeSingleCat(deps, params)) {
        }
      };

      // Pre-existing session A draws control
      await runPreexisting({
        threadId: 'thread-preexisting-ctrl',
        sessionId: 'preexisting-native-ctrl',
        invocationId: 'inv-preexisting-ctrl-1',
        roll: 0.05,
      });
      await recordPreActionReminderTurnGradeByInvocation(
        { invocationId: 'inv-preexisting-ctrl-1', ordinaryNoSearchNeeded: true },
        { logPath },
      );

      // Pre-existing session B draws treatment, then continues for a 2nd turn in the same cohort
      await runPreexisting({
        threadId: 'thread-preexisting-treat',
        sessionId: 'preexisting-native-treat',
        invocationId: 'inv-preexisting-treat-1',
        roll: 0.9,
      });
      await runPreexisting({
        threadId: 'thread-preexisting-treat',
        sessionId: 'preexisting-native-treat',
        invocationId: 'inv-preexisting-treat-2',
        roll: 0.05,
      });
      await recordPreActionReminderTurnGradeByInvocation(
        { invocationId: 'inv-preexisting-treat-1', ordinaryNoSearchNeeded: true },
        { logPath },
      );
      await recordPreActionReminderTurnGradeByInvocation(
        { invocationId: 'inv-preexisting-treat-2', ordinaryNoSearchNeeded: true },
        { logPath },
      );
      await recordPreActionReminderOutcomeByInvocation(
        {
          invocationId: 'inv-preexisting-treat-2',
          recalledAndOpened: true,
          targetDocument: 'docs/plans/preexisting.md',
        },
        { logPath },
      );

      const records = await readPreActionReminderObservations(logPath);
      const turns = records.filter((r) => r.kind === 'turn_observation');
      assert.equal(turns.length, 3);
      assert.equal(turns[0].arm, 'control');
      assert.equal(turns[0].priorReminderEvidence, 'unverified');
      assert.equal(turns[0].cohortEntryEvidence, 'unverified');
      assert.equal(turns[1].arm, 'treatment');
      assert.equal(turns[1].priorReminderEvidence, 'unverified');
      assert.equal(turns[1].cohortEntryEvidence, 'unverified');
      assert.equal(turns[2].arm, 'treatment');
      assert.equal(turns[2].sessionHadPriorReminder, true);
      assert.equal(
        turns[2].cohortEntryEvidence,
        'unverified',
        'resumed turn in unverified cohort stays unverified at entry',
      );

      const summary = summarizePreActionReminderObservations(records);
      assert.equal(summary.byFamily.claude.control.turnCount, 0, 'unverified session must not enter clean control');
      assert.equal(summary.byFamily.claude.control.ordinaryTurnCount, 0);
      assert.equal(summary.byFamily.claude.unverifiedControlTurnCount, 1);
      assert.equal(
        summary.byFamily.claude.treatment.turnCount,
        0,
        'unverified session must also be excluded from treatment',
      );
      assert.equal(summary.byFamily.claude.treatment.ordinaryTurnCount, 0);
      assert.equal(summary.byFamily.claude.treatment.trueOpportunityCount, 0);
      assert.equal(summary.byFamily.claude.unverifiedTreatmentTurnCount, 2);
      assert.equal(summary.byFamily.claude.unverifiedTreatmentOpportunityCount, 1);

      // Blind sample must exclude ineligible unverified sessions by default so --limit is not consumed by excluded turns
      const defaultSample = JSON.parse(
        (
          await execFileAsync('node', [
            GRADE_CLI_PATH,
            'sample',
            '--log',
            logPath,
            '--family',
            'claude',
            '--include-graded',
          ])
        ).stdout,
      );
      assert.equal(defaultSample.items.length, 0, 'unverified pre-existing turns must not consume blind sample slots');
      const auditSample = JSON.parse(
        (
          await execFileAsync('node', [
            GRADE_CLI_PATH,
            'sample',
            '--log',
            logPath,
            '--family',
            'claude',
            '--include-graded',
            '--include-ineligible',
          ])
        ).stdout,
      );
      assert.equal(auditSample.items.length, 3, '--include-ineligible exposes excluded turns for auditing');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('P1-2: ungraded or search-needed turns are excluded from ordinary cost denominator; blind CLI sample -> grade -> report works end-to-end', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'par-cli-'));
    const logPath = join(dir, 'pre-action-reminder.jsonl');
    try {
      const h = buildHarness({
        catId: 'opus',
        initialSessionId: 'cli-sess-1',
        // Turn 1 (treatment, ordinary no-search-needed, 1 search)
        // Turn 2 (treatment, actually needed search, 5 searches -> must NOT inflate ordinary cost)
        // Turn 3 (clean control, ordinary no-search-needed, 0 searches)
        randomSequence: [0.9, 0.9, 0.05],
        holdoutRate: 0.25,
        logPath,
        providerEventsFactory: (turnNumber, catId) => {
          if (turnNumber === 1) {
            return [
              {
                type: 'tool_use',
                catId,
                toolName: 'cat_cafe_search_evidence',
                toolUseId: 's1',
                toolInput: { query: '普通开工多余搜' },
                timestamp: Date.now(),
              },
              {
                type: 'tool_result',
                catId,
                toolUseId: 's1',
                toolResultStatus: 'ok',
                content: '<recall-meta>{"resultStatus":"no_results","resultCount":0}</recall-meta>',
                timestamp: Date.now(),
              },
            ];
          }
          if (turnNumber === 2) {
            return Array.from({ length: 5 }, (_, idx) => [
              {
                type: 'tool_use',
                catId,
                toolName: 'cat_cafe_search_evidence',
                toolUseId: `s2-${idx}`,
                toolInput: { query: `该查的问题-${idx}` },
                timestamp: Date.now(),
              },
              {
                type: 'tool_result',
                catId,
                toolUseId: `s2-${idx}`,
                toolResultStatus: 'ok',
                content: '<recall-meta>{"resultStatus":"counted","resultCount":1}</recall-meta>',
                timestamp: Date.now(),
              },
            ]).flat();
          }
          return [];
        },
      });
      await h.turn();
      h.freshSessionNext('cli-sess-2');
      await h.turn();
      h.freshSessionNext('cli-sess-3');
      await h.turn();

      // Before grading: ordinaryTurnCount must be 0 even though interactiveTurnCount > 0
      const preReport = JSON.parse((await execFileAsync('node', [GRADE_CLI_PATH, 'report', '--log', logPath])).stdout);
      assert.equal(preReport.byFamily.claude.treatment.ordinaryTurnCount, 0);
      assert.equal(preReport.byFamily.claude.treatment.interactiveTurnCount, 2);
      assert.equal(preReport.byFamily.claude.extraSearchEvidencePerOrdinaryTurn, null);

      // Step 1: blind sample hides arm/reminderShown and preserves trigger message coordinate
      const sample = JSON.parse(
        (await execFileAsync('node', [GRADE_CLI_PATH, 'sample', '--log', logPath, '--family', 'claude'])).stdout,
      );
      assert.equal(sample.items.length, 3);
      for (const item of sample.items) {
        assert.equal('arm' in item, false, 'blind sample must hide arm');
        assert.equal('reminderShown' in item, false, 'blind sample must hide reminderShown');
      }
      assert.equal(sample.items[0].originTriggerMessageId, 'msg-trigger-1');
      assert.equal(sample.items[0].searchQueries[0].queryIndex, 0);

      // Step 2: grade via real CLI by invocationId; receipts must be pure JSON and stay blind (no arm/reminderShown/log lines)
      const grade1Out = (
        await execFileAsync('node', [
          GRADE_CLI_PATH,
          'grade',
          '--log',
          logPath,
          '--invocation-id',
          'inv-par-1',
          '--ordinary-no-search-needed',
          'true',
          '--has-opportunity',
          'false',
        ])
      ).stdout;
      const grade1 = JSON.parse(grade1Out);
      assert.equal('arm' in grade1.written.ordinaryTurnGrade, false, 'grade receipt must stay blind');
      assert.equal('reminderShown' in grade1.written.ordinaryTurnGrade, false);
      assert.equal(grade1.written.opportunityAssessment.hasOpportunity, false);

      // After marking inv-par-1 with --has-opportunity false, sample --limit 1 must advance to inv-par-2
      const nextSample = JSON.parse(
        (
          await execFileAsync('node', [
            GRADE_CLI_PATH,
            'sample',
            '--log',
            logPath,
            '--family',
            'claude',
            '--limit',
            '1',
          ])
        ).stdout,
      );
      assert.equal(nextSample.items.length, 1);
      assert.equal(nextSample.items[0].invocationId, 'inv-par-2', 'negative opportunity grade must mark turn complete');

      const grade2Out = (
        await execFileAsync('node', [
          GRADE_CLI_PATH,
          'grade',
          '--log',
          logPath,
          '--invocation-id',
          'inv-par-2',
          '--ordinary-no-search-needed',
          'false',
          '--has-opportunity',
          'true',
          '--recalled-and-opened',
          'false',
          '--query-index',
          '0',
          '--target-document',
          'cat-planet:docs/plans/wow.md',
          '--repo',
          'cat-planet',
        ])
      ).stdout;
      const grade2 = JSON.parse(grade2Out);
      assert.equal('arm' in grade2.written.opportunityOutcome, false, 'opportunity grade receipt must stay blind');
      assert.equal('reminderShown' in grade2.written.opportunityOutcome, false);

      // Retrying the exact same (invocationId, targetDocument) must overwrite (dedupe), not double-count,
      // while a second distinct targetDocument on the same invocation must be preserved.
      await execFileAsync('node', [
        GRADE_CLI_PATH,
        'grade',
        '--log',
        logPath,
        '--invocation-id',
        'inv-par-2',
        '--has-opportunity',
        'true',
        '--recalled-and-opened',
        'false',
        '--query-index',
        '1',
        '--target-document',
        'cat-planet:docs/plans/wow.md',
        '--repo',
        'cat-planet',
      ]);
      await execFileAsync('node', [
        GRADE_CLI_PATH,
        'grade',
        '--log',
        logPath,
        '--invocation-id',
        'inv-par-2',
        '--has-opportunity',
        'true',
        '--recalled-and-opened',
        'true',
        '--query-index',
        '2',
        '--target-document',
        'docs/plans/second-target.md',
      ]);
      await execFileAsync('node', [
        GRADE_CLI_PATH,
        'grade',
        '--log',
        logPath,
        '--invocation-id',
        'inv-par-3',
        '--ordinary-no-search-needed',
        'true',
        '--has-opportunity',
        'false',
      ]);

      // Step 3: report reflects only graded ordinary turns in cost denominator (1.0 - 0.0 = 1.0, not inflated by inv-par-2's 5 searches)
      const postReport = JSON.parse((await execFileAsync('node', [GRADE_CLI_PATH, 'report', '--log', logPath])).stdout);
      const claude = postReport.byFamily.claude;
      assert.equal(claude.treatment.ordinaryTurnCount, 1);
      assert.equal(claude.treatment.ordinaryTurnAvgSearchEvidence, 1);
      assert.equal(claude.control.ordinaryTurnCount, 1);
      assert.equal(claude.control.ordinaryTurnAvgSearchEvidence, 0);
      assert.equal(claude.extraSearchEvidencePerOrdinaryTurn, 1);
      assert.equal(claude.exceedsCostThreshold, false);
      assert.equal(
        claude.treatment.trueOpportunityCount,
        2,
        'retry deduped to 1 + second distinct target preserved = 2',
      );
      assert.equal(claude.treatment.recalledAndOpenedCount, 1);
      assert.equal(claude.treatment.naturalMissCount, 1);
      assert.equal(postReport.naturalMisses.length, 1);
      assert.equal(postReport.naturalMisses[0].targetDocument, 'cat-planet:docs/plans/wow.md');
      assert.equal(postReport.naturalMisses[0].originalQuery, '该查的问题-1', 'latest retry wins for same target');
      assert.equal(postReport.naturalMisses[0].reminderShown, true);

      // Step 4 (P1-C2): correcting inv-par-2 to --has-opportunity false retracts prior outcomes/misses,
      // stays idempotent on retry, and preserves targets re-entered afterwards.
      await execFileAsync('node', [
        GRADE_CLI_PATH,
        'grade',
        '--log',
        logPath,
        '--invocation-id',
        'inv-par-2',
        '--has-opportunity',
        'false',
      ]);
      // Retry same negative grade command -> idempotent
      await execFileAsync('node', [
        GRADE_CLI_PATH,
        'grade',
        '--log',
        logPath,
        '--invocation-id',
        'inv-par-2',
        '--has-opportunity',
        'false',
      ]);
      const retractedReport = JSON.parse(
        (await execFileAsync('node', [GRADE_CLI_PATH, 'report', '--log', logPath])).stdout,
      );
      assert.equal(
        retractedReport.byFamily.claude.treatment.trueOpportunityCount,
        0,
        'negative assessment must retract prior opportunity outcomes for that invocation',
      );
      assert.equal(retractedReport.byFamily.claude.treatment.naturalMissCount, 0);
      assert.equal(retractedReport.naturalMisses.length, 0);

      // Re-entering a target after negative assessment preserves only the new target (and retry stays deduped)
      const reenterArgs = [
        GRADE_CLI_PATH,
        'grade',
        '--log',
        logPath,
        '--invocation-id',
        'inv-par-2',
        '--has-opportunity',
        'true',
        '--recalled-and-opened',
        'false',
        '--query-index',
        '3',
        '--target-document',
        'docs/plans/reentered.md',
      ];
      await execFileAsync('node', reenterArgs);
      await execFileAsync('node', reenterArgs);
      const reenteredReport = JSON.parse(
        (await execFileAsync('node', [GRADE_CLI_PATH, 'report', '--log', logPath])).stdout,
      );
      assert.equal(reenteredReport.byFamily.claude.treatment.trueOpportunityCount, 1);
      assert.equal(reenteredReport.byFamily.claude.treatment.naturalMissCount, 1);
      assert.equal(reenteredReport.naturalMisses.length, 1);
      assert.equal(reenteredReport.naturalMisses[0].targetDocument, 'docs/plans/reentered.md');
      assert.equal(reenteredReport.naturalMisses[0].originalQuery, '该查的问题-3');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('P2-3: failed reads and read-before-search are never counted as recalledAndOpened', () => {
    const refPath = 'cat-cafe://published/abc/doc%3Ataste%2Freal-risk';

    // Counterexample 1: search hits target, read_memory fails with error or not_available
    const failedTracker = new PreActionReminderTurnTracker();
    failedTracker.observeToolUse({
      toolName: 'cat_cafe_search_evidence',
      toolUseId: 's-1',
      toolInput: { query: 'real risk' },
    });
    failedTracker.observeToolResult({
      toolUseId: 's-1',
      toolResultStatus: 'ok',
      content: `readRef: {"kind":"file","path":"${refPath}","startLine":1}\n<recall-meta>{"resultStatus":"counted","resultCount":1}</recall-meta>`,
    });
    failedTracker.observeToolUse({
      toolName: 'cat_cafe_read_memory',
      toolUseId: 'r-err',
      toolInput: { ref: { kind: 'file', path: refPath, startLine: 1 } },
    });
    failedTracker.observeToolResult({
      toolUseId: 'r-err',
      toolResultStatus: 'error',
      content: '{"status":"not_available","error":{"reason":"404"}}',
    });
    failedTracker.observeToolUse({
      toolName: 'cat_cafe_read_memory',
      toolUseId: 'r-404',
      toolInput: { ref: { kind: 'file', path: refPath, startLine: 1 } },
    });
    failedTracker.observeToolResult({
      toolUseId: 'r-404',
      toolResultStatus: 'ok',
      content: '{"status":"not_available","complete":false}',
    });
    assert.equal(failedTracker.snapshot().recalledAndOpenedCount, 0);
    assert.deepEqual(failedTracker.snapshot().openedTargets, []);

    // Counterexample 2: read succeeds BEFORE search returns the same target
    const readBeforeSearchTracker = new PreActionReminderTurnTracker();
    readBeforeSearchTracker.observeToolUse({
      toolName: 'cat_cafe_read_memory',
      toolUseId: 'r-first',
      toolInput: { ref: { kind: 'file', path: refPath, startLine: 1 } },
    });
    readBeforeSearchTracker.observeToolResult({
      toolUseId: 'r-first',
      toolResultStatus: 'ok',
      content: '{"status":"ok","content":"already read before searching"}',
    });
    readBeforeSearchTracker.observeToolUse({
      toolName: 'cat_cafe_search_evidence',
      toolUseId: 's-after',
      toolInput: { query: 'real risk' },
    });
    readBeforeSearchTracker.observeToolResult({
      toolUseId: 's-after',
      toolResultStatus: 'ok',
      content: `readRef: {"kind":"file","path":"${refPath}","startLine":1}\n<recall-meta>{"resultStatus":"counted","resultCount":1}</recall-meta>`,
    });
    assert.equal(readBeforeSearchTracker.snapshot().recalledAndOpenedCount, 0);
    assert.deepEqual(readBeforeSearchTracker.snapshot().openedTargets, [refPath]);

    // Counterexample 3: empty 'unknown' read receipt must NOT count as successful open
    const emptyUnknownTracker = new PreActionReminderTurnTracker();
    emptyUnknownTracker.observeToolUse({
      toolName: 'cat_cafe_search_evidence',
      toolUseId: 's-unk',
      toolInput: { query: 'real risk' },
    });
    emptyUnknownTracker.observeToolResult({
      toolUseId: 's-unk',
      toolResultStatus: 'ok',
      content: `readRef: {"kind":"file","path":"${refPath}","startLine":1}\n<recall-meta>{"resultStatus":"counted","resultCount":1}</recall-meta>`,
    });
    emptyUnknownTracker.observeToolUse({
      toolName: 'cat_cafe_read_memory',
      toolUseId: 'r-unk',
      toolInput: { ref: { kind: 'file', path: refPath, startLine: 1 } },
    });
    emptyUnknownTracker.observeToolResult({
      toolUseId: 'r-unk',
      toolResultStatus: 'unknown',
      content: '',
    });
    assert.equal(emptyUnknownTracker.snapshot().recalledAndOpenedCount, 0);
    assert.deepEqual(emptyUnknownTracker.snapshot().openedTargets, []);

    // Counterexample 4: ID-less success receipt from another tool must NOT settle a pending read that has a toolUseId
    const unrelatedIdlessTracker = new PreActionReminderTurnTracker();
    unrelatedIdlessTracker.observeToolUse({
      toolName: 'cat_cafe_search_evidence',
      toolUseId: 's-idless',
      toolInput: { query: 'real risk' },
    });
    unrelatedIdlessTracker.observeToolResult({
      toolUseId: 's-idless',
      toolResultStatus: 'ok',
      content: `readRef: {"kind":"file","path":"${refPath}","startLine":1}\n<recall-meta>{"resultStatus":"counted","resultCount":1}</recall-meta>`,
    });
    unrelatedIdlessTracker.observeToolUse({
      toolName: 'cat_cafe_read_memory',
      toolUseId: 'r-waiting',
      toolInput: { ref: { kind: 'file', path: refPath, startLine: 1 } },
    });
    unrelatedIdlessTracker.observeToolUse({
      toolName: 'Bash',
      toolInput: { command: 'echo ok' },
    });
    unrelatedIdlessTracker.observeToolResult({
      toolResultStatus: 'ok',
      content: 'ok',
    });
    assert.equal(unrelatedIdlessTracker.snapshot().recalledAndOpenedCount, 0);
    assert.deepEqual(unrelatedIdlessTracker.snapshot().openedTargets, []);

    // Positive control: search returns target, then read succeeds
    const validTracker = new PreActionReminderTurnTracker();
    validTracker.observeToolUse({
      toolName: 'cat_cafe_search_evidence',
      toolUseId: 's-ok',
      toolInput: { query: 'real risk' },
    });
    validTracker.observeToolResult({
      toolUseId: 's-ok',
      toolResultStatus: 'ok',
      content: `readRef: {"kind":"file","path":"${refPath}","startLine":1}\n<recall-meta>{"resultStatus":"counted","resultCount":1}</recall-meta>`,
    });
    validTracker.observeToolUse({
      toolName: 'cat_cafe_read_memory',
      toolUseId: 'r-ok',
      toolInput: { ref: { kind: 'file', path: refPath, startLine: 1 } },
    });
    validTracker.observeToolResult({
      toolUseId: 'r-ok',
      toolResultStatus: 'ok',
      content: '{"status":"ok","content":"opened after search"}',
    });
    assert.equal(validTracker.snapshot().recalledAndOpenedCount, 1);
  });

  test('tracks non-preflight invoke carriers and JSON message-mode zero-hit searches', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'par-nonpreflight-'));
    const logPath = join(dir, 'pre-action-reminder.jsonl');
    try {
      registerTestCat('cat-kimi-nonpreflight', { clientId: 'kimi', defaultModel: 'kimi-code/k3.1-pro' });
      const prompts = [];
      const deps = {
        registry: {
          create: async () => ({ invocationId: 'inv-kimi-1', callbackToken: 't' }),
          verify: async () => ({ ok: false, reason: 'unknown_invocation' }),
        },
        sessionManager: {
          get: async () => undefined,
          getOrCreate: async () => ({}),
          store: async () => {},
          delete: async () => {},
          resolveWorkingDirectory: () => '/tmp/test',
        },
        contextEpochOwner: new ContextEpochOwner(new InMemoryContextEpochStore()),
        threadStore: null,
        apiUrl: 'http://127.0.0.1:3004',
        matterMemoryService: {
          async catalog() {
            return {
              items: [{ matterId: 'm-kimi', title: 'Kimi matter', revision: 1, entryCount: 1, updatedAt: 1 }],
            };
          },
        },
      };
      const params = {
        catId: 'cat-kimi-nonpreflight',
        service: {
          async *invoke(prompt) {
            prompts.push(prompt);
            yield {
              type: 'tool_use',
              catId: 'cat-kimi-nonpreflight',
              toolName: 'cat_cafe_search_evidence',
              toolUseId: 'k-1',
              toolInput: { query: '猫猫星球高概念', resultUnit: 'message' },
              timestamp: Date.now(),
            };
            yield {
              type: 'tool_result',
              catId: 'cat-kimi-nonpreflight',
              toolUseId: 'k-1',
              toolResultStatus: 'ok',
              content: JSON.stringify({ results: [] }),
              timestamp: Date.now(),
            };
            yield { type: 'text', catId: 'cat-kimi-nonpreflight', content: 'ok', timestamp: Date.now() };
            yield { type: 'done', catId: 'cat-kimi-nonpreflight', timestamp: Date.now() };
          },
        },
        prompt: '帮我查一下猫猫星球高概念',
        userId: 'owner',
        threadId: 'thread-kimi-np',
        isLastCat: true,
        ownerAuthProvenance: 'strict',
        invocationOrigin: 'interactive',
        preActionReminderOptions: {
          random: () => 0.9,
          logPath,
        },
      };
      for await (const _ of invokeSingleCat(deps, params)) {
      }
      assert.equal(prompts.length, 1);
      assert.ok(extractDirectory(prompts[0]).includes(FROZEN_REMINDER));
      const records = await readPreActionReminderObservations(logPath);
      assert.equal(records.length, 1);
      assert.equal(records[0].family, 'kimi');
      assert.equal(records[0].arm, 'treatment');
      assert.equal(records[0].sessionHadPriorReminder, false);
      assert.equal(records[0].searchEvidenceCount, 1);
      assert.deepEqual(records[0].zeroHitQueries, ['猫猫星球高概念']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
