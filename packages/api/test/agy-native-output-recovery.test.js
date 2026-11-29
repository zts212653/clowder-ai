import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { catRegistry } from '@cat-cafe/shared';
import Database from 'better-sqlite3';
import { AgyNativeAgentService } from '../dist/domains/cats/services/agents/providers/agy-native/AgyNativeAgentService.js';
import { routeSerial } from '../dist/domains/cats/services/agents/routing/route-serial.js';
import { DraftStore } from '../dist/domains/cats/services/stores/ports/DraftStore.js';
import { MessageStore } from '../dist/domains/cats/services/stores/ports/MessageStore.js';
import { routingJourneyDeps } from './helpers/routing-journey-deps.js';

const session = '35cfb34f-52be-4157-bdce-2b2121048cf9';
const trajectory = '3a5e5ad7-1f55-4772-a6bf-f853799cc594';
const model = 'gemini-4-neon-high';
const step = (step_index, step_type, state, fields = {}) => ({
  event: 'step_update',
  step_update: { conversation_id: session, step_index, step_type, state, ...fields },
});
const result = (status, response, extra = {}) => ({
  event: 'result',
  result: { conversation_id: session, status, response, ...extra },
});

// Minimal slice of the AGY 1.5.14 SQLite schema and protobuf fields observed
// in the synthetic run. No saved private provider payloads.
function varint(value) {
  const bytes = [];
  while (value > 127) {
    bytes.push((value & 127) | 128);
    value >>>= 7;
  }
  return Buffer.from([...bytes, value]);
}

function field(tag, value) {
  if (typeof value === 'number') return Buffer.concat([varint(tag * 8), varint(value)]);
  const bytes = Buffer.from(value);
  return Buffer.concat([varint(tag * 8 + 2), varint(bytes.length), bytes]);
}
const message = (...fields) => Buffer.concat(fields);

function seedDatabase(path) {
  mkdirSync(dirname(path), { recursive: true });
  const db = new Database(path);
  db.exec(`CREATE TABLE trajectory_meta (trajectory_id TEXT, cascade_id TEXT);
    CREATE TABLE steps (idx INTEGER PRIMARY KEY, step_type INTEGER, status INTEGER,
      metadata BLOB, step_payload BLOB, error_details BLOB, step_format INTEGER DEFAULT 0)`);
  db.prepare('INSERT INTO trajectory_meta VALUES (?, ?)').run(trajectory, session);
  return db;
}

function writeStep(db, { step_index: index, type, status = 'DONE', content, error, terminal, name, thinking }) {
  const source = type === 'USER_INPUT' ? 4 : type === 'ERROR_MESSAGE' ? 5 : 2;
  const metadata = message(
    field(3, source),
    field(20, message(field(1, trajectory), field(2, index), field(4, session))),
    ...(name ? [field(4, field(2, name))] : []),
  );
  const payload =
    type === 'PLANNER_RESPONSE'
      ? field(20, message(field(1, content), ...(thinking ? [field(3, thinking)] : [])))
      : type === 'ERROR_MESSAGE'
        ? field(
            24,
            message(
              field(
                3,
                message(
                  field(2, error),
                  ...(terminal ? [field(1, 'Agent execution terminated due to error.'), field(7, 429)] : []),
                ),
              ),
              ...(terminal ? [field(5, 1)] : []),
            ),
          )
        : null;
  db.prepare('INSERT OR REPLACE INTO steps VALUES (?, ?, ?, ?, ?, ?, 0)').run(
    index,
    { USER_INPUT: 14, PLANNER_RESPONSE: 15, ERROR_MESSAGE: 17, GENERIC: 132 }[type],
    { PENDING: 1, RUNNING: 2, DONE: 3, ERROR: 7 }[status],
    metadata,
    payload,
    type === 'GENERIC' && error ? field(2, error) : null,
  );
}

async function fixture({ tool = 'run_command', turn = 0, prelude, produce, onMessage, throughChat = false }) {
  const root = mkdtempSync(join(tmpdir(), 'agy-output-recovery-'));
  const profile = join(root, 'profile');
  const workspace = join(root, 'workspace');
  mkdirSync(workspace);
  let database;
  const controller = new AbortController();
  const messages = [];
  const wire = [];
  let unblocked = false;
  const append = (...rows) => {
    database.transaction(() => rows.forEach((row) => writeStep(database, row)))();
  };
  const service = new AgyNativeAgentService({
    catId: 'gemini-neon',
    command: '/usr/bin/true',
    l0CompilerFn: async () => '# Recovery fixture',
    rawArchive: { append: async (_id, raw) => wire.push(structuredClone(raw)) },
    profile: { enabled: true, autoApprove: true, model, homeRoot: profile },
  });
  const invoke = (prompt, options = {}) =>
    service.invoke(prompt, {
      ...options,
      invocationId: options.invocationId ?? 'output-recovery-fixture',
      workingDirectory: workspace,
      signal: controller.signal,
      spawnCliOverride: async function* (launch) {
        database = seedDatabase(join(launch.env.HOME, '.gemini', 'antigravity-cli', 'conversations', `${session}.db`));
        yield {
          event: 'init',
          conversation_id: session,
          init: {
            cwd: launch.cwd,
            agent: launch.args.includes('--agent') ? launch.args[launch.args.indexOf('--agent') + 1] : undefined,
            model,
            permission_mode: 'always-proceed',
            tools: [tool],
          },
        };
        yield step(turn, 'user_input', 'DONE');
        if (prelude) yield step(turn + 1, 'agent_response', 'DONE', { text_delta: prelude });
        yield step(turn + (prelude ? 2 : 1), 'tool', 'ACTIVE', { tool_name: tool });
        yield* produce({
          append,
          unblock: () => {
            unblocked = true;
          },
          signal: launch.signal,
        });
      },
    });
  const userId = 'fixture-owner';
  const threadId = 'recovery-thread';
  const drafts = new DraftStore();
  const store = new MessageStore();
  const allCats = catRegistry.getAllConfigs();
  try {
    let stream;
    if (throughChat) {
      catRegistry.reset();
      for (const [id, config] of Object.entries(allCats)) {
        catRegistry.register(
          id,
          id === 'gemini-neon'
            ? { ...config, mcpSupport: false, configurationSource: 'native_tool', accountRef: undefined }
            : config,
        );
      }
      if (!allCats['gemini-neon']) {
        catRegistry.register('gemini-neon', {
          ...allCats.gemini,
          mcpSupport: false,
          configurationSource: 'native_tool',
          accountRef: undefined,
          mentionPatterns: ['@gemini-neon'],
          available: true,
        });
      }
      const { deps } = routingJourneyDeps();
      stream = routeSerial(
        { ...deps, services: { 'gemini-neon': { invoke } }, messageStore: store, draftStore: drafts },
        ['gemini-neon'],
        'Synthetic user input',
        userId,
        threadId,
        { signal: controller.signal, thinkingMode: 'play' },
      );
    } else {
      stream = invoke('Synthetic user input');
    }
    const earlyDrafts = [];
    for await (const message of stream) {
      messages.push({ ...message, unblocked });
      if (!unblocked && message.type === 'text') earlyDrafts.push(...drafts.getByThread(userId, threadId));
      onMessage?.(message, controller);
    }
    return { messages, wire, earlyDrafts, persisted: store.getByThread(threadId) };
  } finally {
    if (throughChat) {
      catRegistry.reset();
      for (const [id, config] of Object.entries(allCats)) catRegistry.register(id, config);
    }
    controller.abort();
    database?.close();
    rmSync(root, { recursive: true, force: true });
  }
}

test('chat writes the recovered body into the original draft before unblocking and commits it once', async () => {
  const reply = 'Recovered in the original chat';
  const { earlyDrafts, persisted } = await fixture({
    throughChat: true,
    async *produce({ append, unblock }) {
      append(row(0, 'USER_INPUT'), row(2, 'PLANNER_RESPONSE', { content: reply }));
      await delay(1500);
      unblock();
      yield step(1, 'tool', 'DONE', { tool_name: 'run_command' });
      yield step(2, 'agent_response', 'DONE', { text_delta: reply + '\n' });
      yield result('SUCCESS', reply + '\n');
    },
  });
  assert.ok(earlyDrafts.some((draft) => draft.content.includes(reply)));
  const replies = persisted.filter((message) => message.content.includes(reply));
  assert.equal(replies.length, 1);
  assert.equal(replies[0].threadId, 'recovery-thread');
  assert.equal(replies[0].content.split(reply).length, 2);
});

function row(step_index, type, fields = {}) {
  return { step_index, type, ...fields };
}

function body(messages) {
  return messages
    .filter((message) => message.type === 'text')
    .reduce((text, msg) => (msg.textMode === 'replace' ? msg.content : text + msg.content), '');
}

test('a completed reply overtakes the blocked native tool and is displayed once when stdout catches up', async () => {
  const first = 'Already generated while the task runs';
  const last = 'Follow-up after the task';
  const { messages, wire } = await fixture({
    async *produce({ append, unblock }) {
      append(row(0, 'USER_INPUT'), row(2, 'PLANNER_RESPONSE', { content: first }));
      await delay(1500);
      unblock();
      yield step(1, 'tool', 'DONE', { tool_name: 'run_command', output: 'task finished' });
      yield step(2, 'agent_response', 'DONE', { text_delta: first + '\n' });
      yield step(4, 'agent_response', 'DONE', { text_delta: last + '\n' });
      yield result('SUCCESS', first + '\n' + last + '\n');
    },
  });
  assert.match(body(messages.filter((message) => !message.unblocked)), /Already generated while the task runs/);
  assert.equal(body(messages), first + '\n' + last + '\n');
  assert.equal(
    messages.filter((message) => message.type === 'tool_result' && message.toolResultStatus === 'ok').length,
    1,
  );
  assert.equal(messages.at(-1).errorCode, undefined);
  assert.equal(
    wire.filter((event) => event.step_update?.step_index === 2).length,
    1,
    'raw archive only records stdout',
  );
});

test('on a resumed session an old reply cannot leak past the confirmed input, and Stop keeps the new reply', async () => {
  const { messages } = await fixture({
    tool: 'read_file',
    turn: 80,
    async *produce({ append, signal }) {
      append(
        row(60, 'PLANNER_RESPONSE', { content: 'Previous user turn' }),
        row(80, 'USER_INPUT'),
        row(81, 'GENERIC', { name: 'read_file', status: 'PENDING' }),
        row(82, 'GENERIC', { name: 'read_file' }),
        row(83, 'GENERIC', { name: 'read_file', status: 'ERROR', error: 'file does not exist' }),
        row(84, 'PLANNER_RESPONSE', { status: 'ERROR', content: 'Uncommitted output' }),
        row(85, 'PLANNER_RESPONSE', { content: 'Recovered after EOF', thinking: 'Never shown' }),
        row(86, 'USER_INPUT'),
        row(87, 'PLANNER_RESPONSE', { content: 'Future user turn' }),
      );
      await delay(1600, undefined, { signal }).catch(() => {});
      yield result('ERROR', '', { finished_reason: 'interrupted' });
    },
    onMessage(message, controller) {
      if (message.type === 'text') controller.abort('user_cancel');
    },
  });
  assert.equal(body(messages).trim(), 'Recovered after EOF');
  assert.equal(messages.at(-1).errorCode, 'AGY_CANCELLED');
  const confirmed = messages.filter((message) => message.type === 'tool_result' && message.toolResultStatus === 'ok');
  assert.deepEqual(
    confirmed.map((message) => message.toolUseId),
    [`${session}:82`],
  );
  const failed = messages.find((message) => message.toolUseId === `${session}:83` && message.type === 'tool_result');
  assert.equal(failed.toolResultStatus, 'error');
  assert.match(failed.content, /file does not exist/);
});

test('a confirmed 429 executor termination settles past a pending tool without a stdout result', async () => {
  const { messages, wire } = await fixture({
    async *produce({ append, unblock, signal }) {
      append(
        row(0, 'USER_INPUT'),
        row(1, 'GENERIC', { name: 'run_command', status: 'PENDING' }),
        row(2, 'ERROR_MESSAGE', { error: 'API error (attempt 1): Error 429' }),
      );
      await delay(800);
      append(
        row(3, 'ERROR_MESSAGE', {
          error: 'agent executor error: generating and executing: Error 429',
          terminal: true,
        }),
      );
      await delay(1800, undefined, { signal }).catch(() => {});
      unblock();
      if (!signal.aborted) yield result('ERROR', '', { error: 'Fixture deadline, no host recovery' });
    },
  });
  assert.ok(messages.some((message) => !message.unblocked && /429/.test(message.semanticEvent?.message ?? '')));
  assert.equal(
    wire.some((event) => event.event === 'result'),
    false,
  );
  assert.equal(messages.at(-1).errorCode, 'AGY_NATIVE_FAILED');
  assert.equal(messages.at(-1).metadata.cliDiagnostics.reasonCode, 'quota_exceeded');
  assert.equal(
    messages.some((message) => message.type === 'tool_result' && message.toolResultStatus === 'ok'),
    false,
  );
});

test('a blocked retry reports the upstream 429 while the turn is still live, then preserves the real failure', async () => {
  const quota = 'API error (attempt 1): Error 429, Message: fixture quota, Status: RESOURCE_EXHAUSTED, Details: []';
  const { messages } = await fixture({
    async *produce({ append, unblock }) {
      append(row(0, 'USER_INPUT'), row(2, 'ERROR_MESSAGE', { error: quota }));
      await delay(1500);
      unblock();
      yield result('ERROR', '', { error: quota });
    },
  });
  assert.ok(messages.some((message) => !message.unblocked && /429/.test(message.semanticEvent?.message ?? '')));
  assert.equal(
    messages.some((message) => !message.unblocked && message.type === 'done'),
    false,
  );
  assert.equal(messages.at(-1).errorCode, 'AGY_NATIVE_FAILED');
});

test('rechecks pending text and secondary tools whose rows change without new indices', async () => {
  const { promise: scanned, resolve: observedFirstRead } = Promise.withResolvers();
  const { messages } = await fixture({
    async *produce({ append, unblock }) {
      append(
        row(0, 'USER_INPUT'),
        row(1, 'GENERIC', { name: 'run_command', status: 'PENDING' }),
        row(2, 'GENERIC', { name: 'run_command', status: 'RUNNING' }),
        row(3, 'GENERIC', { name: 'run_command', status: 'PENDING' }),
        row(4, 'PLANNER_RESPONSE', { content: 'First SQLite read' }),
        row(5, 'PLANNER_RESPONSE', { status: 'PENDING', content: 'Incomplete text' }),
        row(6, 'ERROR_MESSAGE', { status: 'PENDING', error: 'API error (attempt 1): Error 429' }),
      );
      await Promise.race([scanned, delay(2000)]);
      append(
        row(2, 'GENERIC', { name: 'run_command' }),
        row(3, 'GENERIC', { name: 'run_command', status: 'ERROR', error: 'second tool failed' }),
        row(5, 'PLANNER_RESPONSE', { content: 'Committed in place' }),
      );
      await delay(650);
      append(row(6, 'ERROR_MESSAGE', { error: 'API error (attempt 1): Error 429' }));
      await delay(1000);
      unblock();
      yield step(1, 'tool', 'DONE', { tool_name: 'run_command' });
      yield step(2, 'tool', 'DONE', { tool_name: 'run_command' });
      yield step(3, 'tool', 'ERROR', { tool_name: 'run_command' });
      yield result('ERROR', 'First SQLite read\nCommitted in place\n', { error: 'Error 429' });
    },
    onMessage(message) {
      if (message.type === 'text' && message.content === 'First SQLite read\n') observedFirstRead();
    },
  });
  assert.equal(body(messages.filter((message) => !message.unblocked)), 'First SQLite read\nCommitted in place\n');
  assert.deepEqual(
    messages
      .filter(
        (message) => message.type === 'tool_result' && [`${session}:2`, `${session}:3`].includes(message.toolUseId),
      )
      .map(({ toolUseId, toolResultStatus, unblocked }) => [toolUseId, toolResultStatus, unblocked]),
    [
      [`${session}:2`, 'ok', false],
      [`${session}:3`, 'error', false],
    ],
  );
  assert.ok(messages.some((message) => !message.unblocked && /429/.test(message.semanticEvent?.message ?? '')));
});

test('a fatal 429 at the exact batch limit settles without a new step or stdout result', async () => {
  const { messages, wire } = await fixture({
    async *produce({ append, signal }) {
      append(
        row(0, 'USER_INPUT'),
        row(1, 'GENERIC', { name: 'run_command', status: 'PENDING' }),
        ...Array.from({ length: 30 }, (_, index) => row(index + 2, 'PLANNER_RESPONSE', { content: '' })),
        row(32, 'ERROR_MESSAGE', { error: 'executor failed: Error 429', terminal: true }),
      );
      await delay(2300, undefined, { signal }).catch(() => {});
      if (!signal.aborted) yield result('ERROR', '', { error: 'Fixture deadline, no host recovery' });
    },
  });
  assert.equal(
    wire.some((event) => event.event === 'result'),
    false,
  );
  assert.equal(messages.at(-1).metadata.cliDiagnostics.reasonCode, 'quota_exceeded');
});

test('an already reported terminal 429 settles when a second tool stops running at the same index', async () => {
  const { promise: warned, resolve: observedFailure } = Promise.withResolvers();
  const { messages, wire } = await fixture({
    async *produce({ append, signal }) {
      append(
        row(0, 'USER_INPUT'),
        row(1, 'GENERIC', { name: 'run_command', status: 'PENDING' }),
        row(2, 'GENERIC', { name: 'run_command', status: 'RUNNING' }),
        row(3, 'ERROR_MESSAGE', { error: 'executor failed: Error 429', terminal: true }),
      );
      await Promise.race([warned, delay(2000, undefined, { signal }).catch(() => {})]);
      if (signal.aborted) return;
      append(row(2, 'GENERIC', { name: 'run_command' }));
      await delay(1600, undefined, { signal }).catch(() => {});
      if (!signal.aborted) yield result('ERROR', '', { error: 'Fixture deadline, no host recovery' });
    },
    onMessage(message) {
      if (/仍在等待工具回执/.test(message.semanticEvent?.message ?? '')) observedFailure();
    },
  });
  assert.ok(messages.some((message) => /仍在等待工具回执/.test(message.semanticEvent?.message ?? '')));
  assert.equal(
    wire.some((event) => event.event === 'result'),
    false,
  );
  assert.equal(messages.at(-1).metadata.cliDiagnostics.reasonCode, 'quota_exceeded');
  assert.ok(messages.some((message) => message.toolUseId === `${session}:2` && message.toolResultStatus === 'ok'));
});

test('a new stdout gap skips error rows from before normally delivered progress', async () => {
  const { messages } = await fixture({
    async *produce({ append, unblock }) {
      append(
        row(0, 'USER_INPUT'),
        row(1, 'GENERIC', { name: 'run_command' }),
        row(10, 'ERROR_MESSAGE', { error: 'API error (attempt 1): Error 429' }),
        row(200, 'PLANNER_RESPONSE', { content: 'Stdout continued' }),
        row(201, 'GENERIC', { name: 'run_command', status: 'PENDING' }),
        row(202, 'PLANNER_RESPONSE', { content: 'Reply behind the next tool' }),
      );
      yield step(1, 'tool', 'DONE', { tool_name: 'run_command' });
      yield step(200, 'agent_response', 'DONE', { text_delta: 'Stdout continued\n' });
      yield step(201, 'tool', 'ACTIVE', { tool_name: 'run_command' });
      await delay(1500);
      unblock();
      yield step(201, 'tool', 'DONE', { tool_name: 'run_command' });
      yield result('SUCCESS', 'Stdout continued\nReply behind the next tool\n');
    },
  });
  assert.match(body(messages.filter((message) => !message.unblocked)), /Reply behind the next tool/);
  assert.ok(messages.every((message) => !/429/.test(message.semanticEvent?.message ?? '')));
});

test('Stop keeps recovered text when the stale final response adds a trailing newline to the stdout prefix', async () => {
  const { messages, wire } = await fixture({
    prelude: 'PRELUDE',
    async *produce({ append, signal }) {
      append(row(0, 'USER_INPUT'), row(3, 'PLANNER_RESPONSE', { content: 'Recovered' }));
      await delay(1600, undefined, { signal }).catch(() => {});
      yield result('ERROR', 'PRELUDE\n', { finished_reason: 'interrupted' });
    },
    onMessage(message, controller) {
      if (message.type === 'text' && message.content.includes('Recovered')) controller.abort('user_cancel');
    },
  });
  assert.ok(wire.some((event) => event.result?.response === 'PRELUDE\n'));
  assert.equal(messages.at(-1).errorCode, 'AGY_CANCELLED');
  assert.equal(body(messages), 'PRELUDERecovered\n');
});
