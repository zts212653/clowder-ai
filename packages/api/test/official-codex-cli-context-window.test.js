import './helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { mkdir, readFile, realpath, writeFile } from 'node:fs/promises';
import { delimiter, join } from 'node:path';
import { test } from 'node:test';
import { catRegistry } from '@cat-cafe/shared';
import { invokeSingleCat } from '../dist/domains/cats/services/agents/invocation/invoke-single-cat.js';
import { RegisteredSessionAgentService } from '../dist/domains/cats/services/agents/session-contract/registered-session-agent-service.js';
import { ContextEpochOwner } from '../dist/domains/cats/services/session/context/ContextEpochOwner.js';
import { InMemoryContextEpochStore } from '../dist/domains/cats/services/stores/ports/ContextEpochStore.js';
import { SessionChainStore } from '../dist/domains/cats/services/stores/ports/SessionChainStore.js';
import {
  applyActiveSessionCapacityPin,
  resolveInvocationCapacitySnapshot,
} from '../dist/domains/cats/services/agents/invocation/invocation-capacity-snapshot.js';
import { createCodexSessionContextSnapshotResolver } from '../dist/domains/cats/services/agents/providers/codex-session-context-snapshot.js';
import { invalidateCliCommand, resolveCliCommand } from '../dist/utils/cli-resolve.js';
import { isolateAccountAuthEnvironment } from './helpers/account-auth-environment.js';
import { setupBundledOfficialAgentRuntime } from './helpers/bundled-official-agent-runtime.js';

const nativeId = '11111111-1111-4111-8111-111111111111';
const foreignId = '22222222-2222-4222-8222-222222222222';
const manual = 258_400;
const config = { provider: 'openai', model: 'gpt-5.6-sol' };
const ref = { pluginId: 'official.agent-codex', contributionId: 'codex' };

async function runWindowFixture(t, ambientCarrier) {
  t.after(isolateAccountAuthEnvironment());
  const original = catRegistry.getAllConfigs();
  catRegistry.reset();
  for (const [id, cat] of Object.entries(original)) {
    if (id !== 'codex') {
      catRegistry.register(id, cat);
      continue;
    }
    const { accountRef: _accountRef, ...nativeCat } = cat;
    catRegistry.register(id, {
      ...nativeCat,
      contextWindow: manual,
      configurationSource: 'native_tool',
      carrier: 'cli',
      defaultModel: config.model,
    });
  }
  t.after(() => {
    catRegistry.reset();
    for (const [id, cat] of Object.entries(original)) catRegistry.register(id, cat);
  });
  const { registry, projectRoot } = await setupBundledOfficialAgentRuntime(t, [ref.pluginId]);
  assert.equal(registry.has(ref), true);
  const home = join(projectRoot, 'codex-home');
  const sessions = join(home, 'sessions');
  await mkdir(sessions, { recursive: true });
  const cmd = join(projectRoot, process.platform === 'win32' ? 'codex.cmd' : 'codex');
  const fixture = process.platform === 'win32' ? join(projectRoot, 'fixture-codex.js') : cmd;
  const planPath = join(projectRoot, 'rollout-plan.json');
  const launchPath = join(projectRoot, 'launch.json');
  if (fixture !== cmd) await writeFile(cmd, '@node "%~dp0\\fixture-codex.js" %*\r\n');
  await writeFile(
    fixture,
    [
      ...(fixture === cmd ? ['#!/usr/bin/env node'] : []),
      "const { readFileSync, appendFileSync, existsSync, writeFileSync } = await import('node:fs');",
      "const { join } = await import('node:path');",
      `const plan = JSON.parse(readFileSync(${JSON.stringify(planPath)}, 'utf8'));`,
      `const thread = ${JSON.stringify(nativeId)};`,
      `if (process.env.CODEX_HOME !== ${JSON.stringify(home)}) throw Error('fixture must never use an external Codex HOME');`,
      `writeFileSync(${JSON.stringify(launchPath)}, JSON.stringify(process.argv.slice(2)));`,
      "const stdin = Buffer.concat(await Array.fromAsync(process.stdin)).toString('utf8');",
      "const send = (event) => process.stdout.write(JSON.stringify(event) + '\\n');",
      "send({ type: 'thread.started', thread_id: thread });",
      "send({ type: 'turn.started', ...(plan.stdoutTurnId ? { turn_id: plan.stdoutTurnId } : {}) });",
      "const row = (type, payload) => JSON.stringify({ timestamp: new Date().toISOString(), type, payload }) + '\\n';",
      'if (plan.report !== null) {',
      "  const path = join(process.env.CODEX_HOME, 'sessions', 'rollout-fixture-' + plan.rolloutSession + '.jsonl');",
      "  if (!existsSync(path)) writeFileSync(path, row('session_meta', { id: plan.rolloutSession }));",
      "  appendFileSync(path, row('turn_context', { turn_id: plan.turn }));",
      "  appendFileSync(path, row('event_msg', { type: 'user_message', message: plan.prompt ?? stdin }));",
      '  const info = { model_context_window: plan.report, last_token_usage: { input_tokens: 127000 } };',
      '  const rate_limits = plan.withQuota ? { primary: { used_percent: 20 } } : undefined;',
      "  appendFileSync(path, row('event_msg', { type: 'token_count', info, rate_limits }));",
      "  if (plan.secondTurn) appendFileSync(path, row('turn_context', { turn_id: 'extra-turn' }));",
      "  if (!plan.unclosed) appendFileSync(path, row('event_msg', { type: 'task_complete', turn_id: plan.turn }));",
      '}',
      "send({ type: 'item.completed', item: { id: 'message', type: 'agent_message', text: 'window fixture' } });",
      "send({ type: 'turn.completed', usage: { input_tokens: 550000, output_tokens: 50, context_window_size: 3333 } });",
    ].join('\n'),
    { mode: 0o700 },
  );
  const previous = {
    CODEX_HOME: process.env.CODEX_HOME,
    PATH: process.env.PATH,
    CAT_CAFE_CODEX_CARRIER: process.env.CAT_CAFE_CODEX_CARRIER,
  };
  process.env.CODEX_HOME = home;
  process.env.PATH = projectRoot + delimiter + (previous.PATH ?? '');
  process.env.CAT_CAFE_CODEX_CARRIER = ambientCarrier;
  invalidateCliCommand('codex');
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    invalidateCliCommand('codex');
  });
  assert.equal(await realpath(resolveCliCommand('codex')), await realpath(cmd));
  const service = new RegisteredSessionAgentService({
    catId: 'codex',
    ref,
    registry,
    metadata: config,
    resolveInstructions: async () => '1381 fixture identity',
  });
  t.after(() => service.releaseAll('fixture-close'));
  const store = new SessionChainStore();
  const threadId = 'test-context-pin';
  let turn = 0;
  let savedId;
  const deps = {
    registry: {
      create: () => ({ invocationId: `fixture-${++turn}`, callbackToken: `callback-${turn}` }),
      verify: async () => ({ ok: false, reason: 'unknown_invocation' }),
    },
    sessionManager: {
      get: async () => savedId,
      store: async (_userId, _catId, _threadId, id) => {
        savedId = id;
      },
      delete: async () => {
        savedId = undefined;
      },
      resolveWorkingDirectory: () => projectRoot,
    },
    threadStore: null,
    apiUrl: 'http://127.0.0.1:3004',
    sessionChainStore: store,
    contextEpochOwner: new ContextEpochOwner(new InMemoryContextEpochStore()),
  };
  const pin = (snapshot) =>
    applyActiveSessionCapacityPin({
      snapshot,
      catId: 'codex',
      threadId,
      userId: 'fixture',
      sessionChainStore: store,
    });
  const readSnapshot = createCodexSessionContextSnapshotResolver({ sessionsRoot: sessions });
  const rolloutPath = join(sessions, 'rollout-fixture-' + nativeId + '.jsonl');
  const cases = [
    { name: 'new verified session', report: 245480, withQuota: true, expected: 245480 },
    { name: 'no current token count', report: null },
    { name: 'another session', rolloutSession: foreignId, report: 10000 },
    { name: 'unrelated original prompt', report: 11000, prompt: 'foreign prompt' },
    { name: 'unclosed rollout span', report: 12000, unclosed: true },
    { name: 'second span makes the write ambiguous', report: 13000, secondTurn: true },
    { name: 'wrong native header', report: 14000, wrongHeader: true },
    { name: 'conflicting native turn id', report: 15000, stdoutTurnId: 'different-turn-id' },
    { name: 'current report beats older nonzero quota row', report: 145000, expected: 145000 },
    ...Array.from({ length: 4 }, (_, index) => ({
      name: `stable resume ${index + 9}`,
      report: 145000,
      expected: 145000,
    })),
  ];
  const results = [];
  let lastPin = manual;
  for (const [index, { name, expected, wrongHeader, ...plan }] of cases.entries()) {
    const id = `fixture-${index}`;
    const priorRollout = wrongHeader ? await readFile(rolloutPath, 'utf8') : undefined;
    if (priorRollout) await writeFile(rolloutPath, priorRollout.replace(nativeId, foreignId));
    await writeFile(planPath, JSON.stringify({ rolloutSession: nativeId, turn: id, ...plan }));
    const snapshot = await pin(resolveInvocationCapacitySnapshot({ catId: 'codex', service }));
    const messages = await Array.fromAsync(
      invokeSingleCat(deps, {
        catId: 'codex',
        service,
        userId: 'fixture',
        threadId,
        isLastCat: true,
        prompt: '1381 fixture',
        signal: t.signal,
        workingDirectory: projectRoot,
        capacitySnapshot: snapshot,
        rebuildPromptAfterSessionSeal: async () => '1381 fixture',
      }),
    );
    assert.equal(messages.at(-1)?.providerOutcome, 'completed', JSON.stringify(messages));
    const args = JSON.parse(await readFile(launchPath, 'utf8'));
    assert.deepEqual(
      args.filter((arg) => arg.startsWith('model_context_window=')),
      [`model_context_window=${manual}`],
    );
    if (index) assert.ok(args.includes(nativeId), 'resumed exactly the fixture-native id');
    if (priorRollout) await writeFile(rolloutPath, priorRollout);
    const usage = messages.at(-1)?.metadata?.usage;
    const active = store.getActive('codex', threadId, 'fixture');
    assert.equal(active?.cliSessionId, nativeId);
    lastPin = expected ?? lastPin;
    const result = {
      window: usage?.contextWindowSize,
      used: usage?.contextUsedTokens,
      pin: active.capacityPin?.windowTokens,
    };
    assert.deepEqual(result, { window: expected, used: expected ? 127000 : undefined, pin: lastPin }, name);
    results.push({ name, ...result });
  }
  t.diagnostic(JSON.stringify(results));
  assert.equal(
    (await readSnapshot(nativeId))?.contextWindowTokens,
    245480,
    'the generic quota-preferred reader would carry stale evidence',
  );
  assert.equal(
    (await readSnapshot(foreignId))?.contextWindowTokens,
    10000,
    'the wrong-session file carries real competing evidence',
  );
}

for (const ambientCarrier of ['app_server', 'exec_json']) {
  test(`official Codex CLI uses only current session usage across 12 resumes with ambient ${ambientCarrier}`, (t) =>
    runWindowFixture(t, ambientCarrier));
}
