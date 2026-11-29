/**
 * F203 Phase C — Task 4: CodexAgentService injects L0 via per-call
 * `-c developer_instructions=...` (S4-verified, 砚砚 62b9255e2).
 *
 * The compiled L0 enters the OpenAI `developer` role (higher priority than the
 * user prompt, additive — not replacing Codex's own base instructions) via
 * per-invocation argv, NOT `~/.codex/config.toml` (which would race across
 * @codex / @gpt52 / @spark). fail-closed (generator contract): on compile
 * failure yield error + done + return (mirrors the CLI-not-found path), and
 * codex must not spawn.
 */

import './helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { mock, test } from 'node:test';
import { createCatId } from '@cat-cafe/shared';
import { freezeL0Input, L0_COMPILER_VERSION } from '@cat-cafe/shared/l0-input';

const { CodexAgentService } = await import('../dist/domains/cats/services/agents/providers/CodexAgentService.js');

async function collect(iterable) {
  const items = [];
  for await (const item of iterable) items.push(item);
  return items;
}

function createMockProcess() {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const emitter = new EventEmitter();
  const originalEmit = emitter.emit.bind(emitter);
  emitter.emit = (event, ...args) => {
    const emitted = originalEmit(event, ...args);
    if (event === 'exit') {
      process.nextTick(() => originalEmit('close', ...args));
    }
    return emitted;
  };
  let stdinData = '';
  const proc = {
    stdout,
    stderr,
    // F-incident 2026-05-29: stdin capture for "prompt 走 stdin 不进 argv" guard.
    stdin: {
      write: (chunk) => {
        stdinData += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
        return true;
      },
      end: () => {},
      on: () => proc.stdin,
      once: () => proc.stdin,
    },
    pid: 12345,
    exitCode: null,
    kill: mock.fn(() => true),
    on: (e, l) => {
      emitter.on(e, l);
      return proc;
    },
    once: (e, l) => {
      emitter.once(e, l);
      return proc;
    },
    get stdinData() {
      return stdinData;
    },
    _emitter: emitter,
  };
  return proc;
}

function emitOk(proc) {
  proc.stdout.write(`${JSON.stringify({ type: 'thread.started', thread_id: 'thr-1' })}\n`);
  proc.stdout.write(
    `${JSON.stringify({ type: 'item.completed', item: { id: 'm1', type: 'agent_message', text: 'ok' } })}\n`,
  );
  proc.stdout.write(`${JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 1, output_tokens: 1 } })}\n`);
  // Defer end + 'exit' past spawnCli's listener attach — invoke() awaits L0
  // compile before spawn, so a sync 'exit' would be lost (see emitCodexEvents).
  setImmediate(() => {
    proc.stdout.end();
    proc._emitter.emit('exit', 0, null);
  });
}

/** Records {catId} and returns a fixed L0 body (no outPath → stdout-mode). */
function fixedL0(body) {
  const fn = async ({ catId }) => {
    fn.calls.push({ catId });
    return body;
  };
  fn.calls = [];
  return fn;
}

// The service resolves its executable before it reaches the injected spawnFn.
// Keep this test suite portable to public CI, where Codex itself is not installed.
function createL0TestService(options) {
  return new CodexAgentService({ ...options, cliCommand: process.execPath });
}

function assertCompiledL0Preserved(args, expectedL0) {
  const developerInstructions = args.filter((arg) => arg.startsWith('developer_instructions='));
  assert.equal(
    developerInstructions.length,
    1,
    `argv must carry exactly one developer_instructions config; got: ${args.join(' ')}`,
  );
  assert.ok(
    developerInstructions[0].startsWith(`developer_instructions="${expectedL0}`),
    `developer_instructions must start with the compiled L0; got: ${developerInstructions[0]}`,
  );
  return developerInstructions[0];
}

test('Task 4: codex argv carries -c developer_instructions=<compiled L0>', async () => {
  const proc = createMockProcess();
  const spawnFn = mock.fn(() => proc);
  const l0CompilerFn = fixedL0('DEV-L0-BODY');
  const service = createL0TestService({ spawnFn, catId: createCatId('codex'), l0CompilerFn });

  const promise = collect(service.invoke('hi'));
  emitOk(proc);
  await promise;

  assert.equal(l0CompilerFn.calls.length, 1);
  assert.equal(l0CompilerFn.calls[0].catId, 'codex');

  const args = spawnFn.mock.calls[0].arguments[1];
  assert.ok(args.includes('--config'), 'argv must include --config');
  const developerInstructions = assertCompiledL0Preserved(args, 'DEV-L0-BODY');
  assert.match(developerInstructions, /do not append the cat signature to commentary\/progress messages/);
  assert.match(developerInstructions, /registered.*namespace/i);
  assert.match(developerInstructions, /ALL_TOOLS/);
  assert.match(developerInstructions, /unsupported call/);
  assert.match(developerInstructions, /credential file|private HTTP headers/);
  assert.match(developerInstructions, /仅当本轮工具面提供 exec_command \/ write_stdin/);
  assert.match(developerInstructions, /write_stdin/);
  assert.match(developerInstructions, /仅当本轮工具面提供 cat_cafe_hold_ball/);
  assert.doesNotMatch(
    developerInstructions,
    /- exec_command session_id 存活|- 命令等待优先走/,
    'long-task directives must stay conditional on the turn tool surface',
  );
  assert.match(developerInstructions, /detached spawn/);
  assert.match(developerInstructions, /cat_cafe_hold_ball/);
});

test('the real Codex L0 child consumes the invocation snapshot and refuses a missing snapshot before spawn', async () => {
  const frozenL0Input = freezeL0Input({
    schemaVersion: 1,
    compilerVersion: L0_COMPILER_VERSION,
    catId: 'codex',
    projection: 'owner',
    template: '{{IDENTITY_BLOCK}}',
    sections: {},
    variables: { IDENTITY_BLOCK: 'captured developer identity' },
  });
  const proc = createMockProcess();
  const spawnFn = mock.fn(() => {
    setImmediate(() => emitOk(proc));
    return proc;
  });
  const service = createL0TestService({ spawnFn, catId: createCatId('codex') });
  const messages = await collect(service.invoke('hi', { frozenL0Input }));
  assert.equal(
    messages.some((message) => message.type === 'error'),
    false,
  );
  assert.equal(spawnFn.mock.calls.length, 1);
  assertCompiledL0Preserved(spawnFn.mock.calls[0].arguments[1], 'captured developer identity');
  const blockedSpawn = mock.fn();
  const missing = createL0TestService({ spawnFn: blockedSpawn, catId: createCatId('codex') });
  const rejected = await collect(missing.invoke('hi'));
  assert.match(rejected.find((message) => message.type === 'error')?.error ?? '', /Frozen L0 input is required/);
  assert.equal(blockedSpawn.mock.calls.length, 0);
});

test('P0 security: prompt 正文走 stdin 不进 argv（ps -o command= 跨进程泄露防护）', async () => {
  // 2026-05-29 incident (cross-thread-context-contamination): codex 把完整 prompt 当
  // argv 位置参数传，任何并发进程 `ps -o command=` / 读 /proc/<pid>/cmdline 都能看到
  // 跨 thread/猫/用户的完整对话历史。修复：prompt 必须走 stdin，argv 只留 '-' 壳。
  const proc = createMockProcess();
  const spawnFn = mock.fn(() => proc);
  const l0CompilerFn = fixedL0('L0');
  const service = createL0TestService({ spawnFn, catId: createCatId('codex'), l0CompilerFn });

  const SECRET = 'SECRET-披着专业外衣的不太光彩偏好-R8-PROMPT-BODY';
  const promise = collect(service.invoke(SECRET));
  emitOk(proc);
  await promise;

  const args = spawnFn.mock.calls[0].arguments[1];
  const leaked = args.find((a) => typeof a === 'string' && a.includes(SECRET));
  assert.ok(!leaked, `P0: prompt 正文不得进 argv（ps 可见）。泄露的 arg: ${leaked}`);
  assert.equal(proc.stdinData, SECRET, 'prompt 必须经 stdin 传入子进程');
  assert.ok(args.includes('-'), "argv 应含 '-' 让 codex 从 stdin 读 PROMPT");
});

test('Task 4: per-call argv is cat-scoped (no shared config.toml race)', async () => {
  const mk = (catId) => {
    const proc = createMockProcess();
    const spawnFn = mock.fn(() => proc);
    const l0CompilerFn = fixedL0(`L0-FOR-${catId}`);
    const service = createL0TestService({ spawnFn, catId: createCatId(catId), l0CompilerFn });
    return { proc, spawnFn, l0CompilerFn, service };
  };
  const a = mk('codex');
  const b = mk('gpt52');

  const pa = collect(a.service.invoke('hi'));
  emitOk(a.proc);
  await pa;
  const pb = collect(b.service.invoke('hi'));
  emitOk(b.proc);
  await pb;

  assert.equal(a.l0CompilerFn.calls[0].catId, 'codex');
  assert.equal(b.l0CompilerFn.calls[0].catId, 'gpt52');
  assertCompiledL0Preserved(a.spawnFn.mock.calls[0].arguments[1], 'L0-FOR-codex');
  assertCompiledL0Preserved(b.spawnFn.mock.calls[0].arguments[1], 'L0-FOR-gpt52');
});

test('Task 4 fail-closed: L0 compile failure → error + done, codex not spawned', async () => {
  const proc = createMockProcess();
  const spawnFn = mock.fn(() => proc);
  const failing = async () => {
    throw new Error('L0 compile exited code=2 for codex: boom');
  };
  const service = createL0TestService({ spawnFn, catId: createCatId('codex'), l0CompilerFn: failing });

  const msgs = await collect(service.invoke('hi'));

  const err = msgs.find((m) => m.type === 'error');
  assert.ok(err, 'must yield an error message when L0 compile fails');
  assert.match(String(err.error), /L0 compile|boom/);
  assert.ok(
    msgs.some((m) => m.type === 'done'),
    'must yield done after error (routing completion contract)',
  );
  assert.equal(spawnFn.mock.calls.length, 0, 'codex must not spawn when L0 compile fails (fail-closed)');
});

// F203 Phase C — 砚砚 review P1 regression guard.
// userConfigArgs dedup() previously SKIPPED the system-injected
// `--config developer_instructions=<L0>` whenever userConfigKeys contained
// `developer_instructions` — meaning any cliConfigArgs entry like
// `--config developer_instructions="USER"` silently replaced the entire L0.
// That breaks fail-closed (L0 = identity/家规 invariant, not user-configurable).
// Fix: treat `developer_instructions` as a reserved system key and strip it
// from userConfigArgs before dedup; system L0 always wins.
test('Task 4 reserved key: cliConfigArgs CANNOT override system developer_instructions (L0)', async () => {
  const proc = createMockProcess();
  const spawnFn = mock.fn(() => proc);
  const l0CompilerFn = fixedL0('SYSTEM-L0-CONTENT');
  const service = createL0TestService({ spawnFn, catId: createCatId('codex'), l0CompilerFn });

  const promise = collect(
    service.invoke('hi', {
      // user tries to override the system L0 via cliConfigArgs
      cliConfigArgs: ['--config developer_instructions="USER-OVERRIDE"'],
    }),
  );
  emitOk(proc);
  await promise;

  const args = spawnFn.mock.calls[0].arguments[1];
  const developerInstructions = assertCompiledL0Preserved(args, 'SYSTEM-L0-CONTENT');
  assert.doesNotMatch(
    developerInstructions,
    /USER-OVERRIDE/,
    'user cliConfigArgs must NOT enter system developer_instructions (fail-closed reserved key)',
  );
});

// 云端 Codex P1-cloud-2 regression: stripReservedSystemConfigs originally
// only matched the long `--config` form, so `-c developer_instructions=…`
// (the documented short alias `-c, --config <key=value>`) bypassed the
// reserved-key guard and silently overrode the L0. Strip must cover both.
test('Task 4 reserved key: short-form `-c` cannot override system developer_instructions either', async () => {
  const proc = createMockProcess();
  const spawnFn = mock.fn(() => proc);
  const l0CompilerFn = fixedL0('SYSTEM-L0-CONTENT');
  const service = createL0TestService({ spawnFn, catId: createCatId('codex'), l0CompilerFn });

  const promise = collect(
    service.invoke('hi', {
      // Same attack via the `-c` short alias instead of `--config`.
      cliConfigArgs: ['-c developer_instructions="USER-OVERRIDE-SHORT"'],
    }),
  );
  emitOk(proc);
  await promise;

  const args = spawnFn.mock.calls[0].arguments[1];
  const developerInstructions = assertCompiledL0Preserved(args, 'SYSTEM-L0-CONTENT');
  assert.doesNotMatch(
    developerInstructions,
    /USER-OVERRIDE-SHORT/,
    '`-c` short-form override must not enter system developer_instructions',
  );
});

test('Task 4 reserved key: attached config spellings cannot override system developer_instructions', async () => {
  for (const rawOverride of [
    '--config=developer_instructions="USER-OVERRIDE-LONG-EQUALS"',
    '-c=developer_instructions="USER-OVERRIDE-SHORT-EQUALS"',
    '-cdeveloper_instructions="USER-OVERRIDE-SHORT-ATTACHED"',
  ]) {
    const proc = createMockProcess();
    const spawnFn = mock.fn(() => proc);
    const l0CompilerFn = fixedL0('SYSTEM-L0-CONTENT');
    const service = createL0TestService({ spawnFn, catId: createCatId('codex'), l0CompilerFn });

    const promise = collect(service.invoke('hi', { cliConfigArgs: [rawOverride] }));
    emitOk(proc);
    await promise;

    const args = spawnFn.mock.calls[0].arguments[1];
    const developerInstructions = assertCompiledL0Preserved(args, 'SYSTEM-L0-CONTENT');
    assert.doesNotMatch(developerInstructions, /USER-OVERRIDE/, `reserved override survived: ${rawOverride}`);
  }
});

class AsyncWireInbox {
  #values = [];
  #waiters = [];
  #closed = false;
  push(value) {
    const waiter = this.#waiters.shift();
    if (waiter) waiter.resolve({ value, done: false });
    else this.#values.push(value);
  }
  close() {
    this.#closed = true;
    for (const waiter of this.#waiters.splice(0)) waiter.resolve({ value: undefined, done: true });
  }
  [Symbol.asyncIterator]() {
    return {
      next: () => {
        const value = this.#values.shift();
        if (value !== undefined) return Promise.resolve({ value, done: false });
        if (this.#closed) return Promise.resolve({ value: undefined, done: true });
        return new Promise((resolve) => this.#waiters.push({ resolve }));
      },
    };
  }
}

class CapturingAppServerWire {
  constructor(threadId = 'thr-cap-1') {
    this.threadId = threadId;
    this.inbox = new AsyncWireInbox();
    this.writes = [];
  }
  read() {
    return this.inbox;
  }
  async write(message) {
    this.writes.push(message);
    if (message.method === 'initialize') {
      this.inbox.push({ id: message.id, result: { userAgent: 'fake-app-server' } });
    } else if (message.method === 'config/read') {
      this.inbox.push({ id: message.id, result: { config: { model_provider: 'openai', mcp_servers: {} } } });
    } else if (message.method === 'configRequirements/read') {
      this.inbox.push({ id: message.id, result: { requirements: null } });
    } else if (message.method === 'account/read') {
      this.inbox.push({ id: message.id, result: { account: { type: 'chatgpt' } } });
    } else if (message.method === 'thread/start' || message.method === 'thread/resume') {
      this.inbox.push({ id: message.id, result: { thread: { id: this.threadId, turns: [] } } });
    } else if (message.method === 'thread/turns/list') {
      this.inbox.push({ id: message.id, result: { data: [], nextCursor: null } });
    } else if (message.method === 'turn/start') {
      this.inbox.push({ id: message.id, result: { turn: { id: 'turn-1', status: 'inProgress', items: [] } } });
      setImmediate(() => {
        this.inbox.push({
          method: 'turn/completed',
          params: { threadId: message.params.threadId, turn: { id: 'turn-1', status: 'completed', items: [] } },
        });
      });
    }
  }
  rememberSession() {}
  async close() {
    this.inbox.close();
  }
}

test('Codex long-task guidance is included on ordinary app-server turns and omitted on read-only, live, and watcher-panel turns', async () => {
  // 1. Positive case: ordinary app-server turn keeps long-task guidance
  const ordinaryWire = new CapturingAppServerWire('thr-ordinary');
  const ordinaryService = createL0TestService({
    carrierMode: 'app_server',
    catId: createCatId('codex'),
    l0CompilerFn: fixedL0('ORDINARY-L0'),
  });
  await collect(
    ordinaryService.invoke('hi', {
      invocationId: 'inv-ordinary-app-server',
      agentCarrierSessionFactory: async () => ordinaryWire,
    }),
  );
  const ordinaryStart = ordinaryWire.writes.find((m) => m.method === 'thread/start');
  assert.ok(ordinaryStart, 'ordinary app-server turn must call thread/start');
  assert.match(
    ordinaryStart.params.developerInstructions,
    /Codex CLI 长任务纪律（仅在当前工具面确实提供对应工具时适用）/,
  );
  assert.match(ordinaryStart.params.developerInstructions, /仅当本轮工具面提供 exec_command \/ write_stdin/);
  assert.match(ordinaryStart.params.developerInstructions, /仅当本轮工具面提供 shell 命令执行工具时/);
  assert.match(ordinaryStart.params.developerInstructions, /仅当本轮工具面提供 cat_cafe_hold_ball 时/);

  // 2. Negative case: read_only exec turn disables MCP (mcp_servers={}) and omits long-task guidance
  const roProc = createMockProcess();
  const roSpawn = mock.fn(() => roProc);
  const roService = createL0TestService({
    spawnFn: roSpawn,
    catId: createCatId('codex'),
    l0CompilerFn: fixedL0('READONLY-L0'),
  });
  const roPromise = collect(
    roService.invoke('read only check', {
      toolExecutionPolicy: { mode: 'read_only', replayDeniedToolNames: [] },
    }),
  );
  emitOk(roProc);
  await roPromise;
  const roArgs = roSpawn.mock.calls[0].arguments[1];
  assert.ok(roArgs.includes('mcp_servers={}'), 'read_only turn must fence mcp_servers={}');
  const roDev = assertCompiledL0Preserved(roArgs, 'READONLY-L0');
  assert.doesNotMatch(roDev, /Codex CLI 长任务纪律|exec_command|cat_cafe_hold_ball/);

  // 3. Negative case: liveCompanion disables shell_tool/unified_exec and omits long-task guidance
  const liveWire = new CapturingAppServerWire('thr-live');
  let liveSessionOpts;
  let resolveLiveFinished;
  const liveFinished = new Promise((resolve) => {
    resolveLiveFinished = resolve;
  });
  const liveService = createL0TestService({
    carrierMode: 'app_server',
    catId: createCatId('codex'),
    l0CompilerFn: fixedL0('LIVE-L0'),
  });
  await collect(
    liveService.invoke('live hello', {
      invocationId: 'inv-live',
      callbackEnv: { CAT_CAFE_CAT_ID: 'codex', CAT_CAFE_USER_ID: 'owner' },
      liveCompanion: {
        finished: liveFinished,
        acceptsInput: () => false,
        ready: async () => {
          resolveLiveFinished();
        },
        observe: async () => {},
        configure: async () => ({ mcp_servers: {} }),
      },
      agentCarrierSessionFactory: async (sessionOpts) => {
        liveSessionOpts = sessionOpts;
        return liveWire;
      },
    }),
  );
  const liveStart = liveWire.writes.find((m) => m.method === 'thread/start');
  assert.ok(liveStart, 'live turn must call thread/start');
  assert.ok(liveSessionOpts.args.includes('shell_tool'), 'live launch must disable shell_tool');
  assert.ok(liveSessionOpts.args.includes('unified_exec'), 'live launch must disable unified_exec');
  assert.doesNotMatch(liveStart.params.developerInstructions, /Codex CLI 长任务纪律|exec_command|cat_cafe_hold_ball/);

  // 4. Negative case: watcher_panel is read-only/tool-fenced and omits long-task guidance
  const watcherWire = new CapturingAppServerWire('thr-watcher-panel');
  const watcherService = createL0TestService({
    carrierMode: 'app_server',
    catId: createCatId('codex'),
    l0CompilerFn: fixedL0('WATCHER-PANEL-L0'),
  });
  await collect(
    watcherService.invoke('watcher check', {
      invocationId: 'inv-watcher-panel',
      toolExecutionPolicy: {
        mode: 'watcher_panel',
        allowedToolNames: ['cat_cafe_read_memory'],
        allowedCallbackRoutes: ['GET /api/callbacks/memory'],
      },
      agentCarrierSessionFactory: async () => watcherWire,
    }),
  );
  const watcherStart = watcherWire.writes.find((m) => m.method === 'thread/start');
  assert.ok(watcherStart, 'watcher_panel turn must call thread/start');
  assert.doesNotMatch(
    watcherStart.params.developerInstructions,
    /Codex CLI 长任务纪律|exec_command|cat_cafe_hold_ball/,
  );
});

test('ordinary Codex exec turn respects explicit cliConfigArgs shell disables and disabled cat-cafe-collab MCP', async () => {
  // 1. Ordinary exec with shell_tool + unified_exec disabled AND cat-cafe-collab disabled in MCP plan
  const disabledAllProc = createMockProcess();
  const disabledAllSpawn = mock.fn(() => disabledAllProc);
  const disabledAllService = createL0TestService({
    spawnFn: disabledAllSpawn,
    catId: createCatId('codex'),
    l0CompilerFn: fixedL0('ORDINARY-DISABLED-ALL-L0'),
  });
  const disabledAllPromise = collect(
    disabledAllService.invoke('ordinary disabled check', {
      cliConfigArgs: ['--disable shell_tool', '--disable unified_exec'],
      callbackEnv: { CAT_CAFE_CAT_ID: 'codex', CAT_CAFE_USER_ID: 'owner' },
      frozenCodexMcpInput: {
        available: true,
        resolved: true,
        allowedWorkspaceDirs: '/tmp',
        servers: [
          {
            name: 'cat-cafe-collab',
            enabled: false,
            catCafe: true,
            transport: 'stdio',
            command: 'node',
            args: ['collab.js'],
          },
        ],
      },
    }),
  );
  emitOk(disabledAllProc);
  await disabledAllPromise;
  const disabledAllArgs = disabledAllSpawn.mock.calls[0].arguments[1];
  assert.ok(disabledAllArgs.includes('shell_tool'), 'argv must reflect disabled shell_tool');
  assert.ok(disabledAllArgs.includes('unified_exec'), 'argv must reflect disabled unified_exec');
  assert.ok(
    disabledAllArgs.includes('mcp_servers.cat-cafe-collab.enabled=false'),
    'argv must reflect disabled cat-cafe-collab MCP server',
  );
  const disabledAllDev = assertCompiledL0Preserved(disabledAllArgs, 'ORDINARY-DISABLED-ALL-L0');
  assert.doesNotMatch(
    disabledAllDev,
    /Codex CLI 长任务纪律|exec_command|write_stdin|cat_cafe_hold_ball/,
    'ordinary turn with disabled shell + collab must omit long-task and hold_ball instructions',
  );

  // 2. Ordinary exec with shell enabled but cat-cafe-collab disabled omits hold_ball directive
  const noCollabProc = createMockProcess();
  const noCollabSpawn = mock.fn(() => noCollabProc);
  const noCollabService = createL0TestService({
    spawnFn: noCollabSpawn,
    catId: createCatId('codex'),
    l0CompilerFn: fixedL0('ORDINARY-NO-COLLAB-L0'),
  });
  const noCollabPromise = collect(
    noCollabService.invoke('ordinary no collab check', {
      callbackEnv: { CAT_CAFE_CAT_ID: 'codex', CAT_CAFE_USER_ID: 'owner' },
      frozenCodexMcpInput: {
        available: true,
        resolved: true,
        allowedWorkspaceDirs: '/tmp',
        servers: [
          {
            name: 'cat-cafe-collab',
            enabled: false,
            catCafe: true,
            transport: 'stdio',
            command: 'node',
            args: ['collab.js'],
          },
        ],
      },
    }),
  );
  emitOk(noCollabProc);
  await noCollabPromise;
  const noCollabDev = assertCompiledL0Preserved(noCollabSpawn.mock.calls[0].arguments[1], 'ORDINARY-NO-COLLAB-L0');
  assert.match(
    noCollabDev,
    /仅当本轮工具面提供 exec_command \/ write_stdin/,
    'shell-enabled turn keeps conditional exec_command guidance',
  );
  assert.doesNotMatch(
    noCollabDev,
    /cat_cafe_hold_ball/,
    'turn with cat-cafe-collab disabled must not instruct calling cat_cafe_hold_ball',
  );
});
