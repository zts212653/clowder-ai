/**
 * Member-parity contract (2026-12-12 operator decision).
 *
 * Astra 6.3 handed 点点 the Qoder/ZCode permission alignment: both members must
 * have the same ordinary working surface as every other cat — Shell, files,
 * Git, gh and the family collaboration MCP — instead of the L2 controlled /
 * read-only shells. This file pins Qoder's side of the contract at the argv,
 * init-gate, environment and invocation seams.
 */

import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { Readable } from 'node:stream';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const DIST = join(here, '..', 'dist', 'domains', 'cats', 'services', 'agents', 'providers');
const FIXTURE = join(here, 'fixtures', 'qoder');
const svcModule = await import(join(DIST, 'QoderAgentService.js'));
const {
  QODER_BASIC_TOOLS,
  QoderAgentService,
  buildQoderArgs,
  buildQoderEnvOverrides,
  createQoderFamilyMcpRuntime,
  qoderInitGate,
} = svcModule;

const CAT = 'cat_test_qoder';
const FAMILY_SERVERS = [
  'cat-cafe-audio',
  'cat-cafe-collab',
  'cat-cafe-finance',
  'cat-cafe-limb',
  'cat-cafe-memory',
  'cat-cafe-signals',
];

function fixtureLines(name) {
  return readFileSync(join(FIXTURE, 'current', `${name}.jsonl`), 'utf8')
    .split('\n')
    .filter(Boolean);
}

function fullFixture(mcpServerNames = FAMILY_SERVERS) {
  return fixtureLines('tool-use').map((line) => {
    const event = JSON.parse(line);
    if (event.type === 'system' && event.subtype === 'init') {
      // Real qodercn 1.1.51 shape with `--tools default`: the complete built-in
      // surface plus every mounted MCP tool, and bypassPermissions.
      event.tools = [
        'Agent',
        'Bash',
        'CreateGoal',
        'CronCreate',
        'Edit',
        'EnterWorktree',
        'ExitWorktree',
        'GetGoal',
        'Glob',
        'Grep',
        'ImageGen',
        'ImageSearch',
        'Monitor',
        'NotebookEdit',
        'Read',
        'ScheduleWakeup',
        'Skill',
        'TaskCreate',
        'TaskGet',
        'TaskList',
        'TaskStop',
        'TaskUpdate',
        'UpdateGoal',
        'VideoGen',
        'WebFetch',
        'WebSearch',
        'Workflow',
        'Write',
        ...mcpServerNames.map((name) => `mcp__${name}__post_message`),
      ];
      event.permissionMode = 'bypassPermissions';
      event.mcp_servers = mcpServerNames.map((name) => ({ name, status: 'connected' }));
    }
    return JSON.stringify(event);
  });
}

function fakeChild(lines, opts = {}) {
  const child = new EventEmitter();
  child.stdout = Readable.from(lines.map((line) => `${line}\n`));
  child.stderr = Readable.from((opts.stderr ?? []).map((line) => `${line}\n`));
  child.stdin = Object.assign(new EventEmitter(), {
    write() {
      return true;
    },
    end() {
      return this;
    },
  });
  child.killed = false;
  child.kill = () => {
    child.killed = true;
    child.emit('close', 0, null);
  };
  queueMicrotask(() => child.emit('close', 0, null));
  return child;
}

function memFs(files) {
  const norm = (p) => p.replace(/\/+$/, '');
  return {
    existsSync: (p) => files.has(norm(p)) || [...files.keys()].some((key) => key.startsWith(`${norm(p)}/`)),
    readdirSync: (p) => {
      const prefix = `${norm(p)}/`;
      const direct = new Set();
      for (const key of files.keys()) {
        if (!key.startsWith(prefix)) continue;
        const rest = key.slice(prefix.length);
        if (rest) direct.add(rest.split('/')[0]);
      }
      return [...direct].map((name) => ({ name, isDirectory: () => !files.has(prefix + name) }));
    },
    lstatSync: (p) => {
      if (files.has(norm(p)))
        return { isFile: () => true, isDirectory: () => false, isSymbolicLink: () => false, mode: 0o644 };
      if ([...files.keys()].some((key) => key.startsWith(`${norm(p)}/`)))
        return { isFile: () => false, isDirectory: () => true, isSymbolicLink: () => false, mode: 0o755 };
      throw new Error('ENOENT (memfs)');
    },
    readFileSync: (p) => {
      const value = files.get(norm(p));
      if (value === undefined) throw new Error('ENOENT');
      return value;
    },
    writeFileSync: (p, data) => files.set(norm(p), data),
    copySync: (source, target) => {
      for (const [key, value] of [...files])
        if (key === source || key.startsWith(`${source}/`)) files.set(target + key.slice(source.length), value);
    },
    mkdirSync: () => {},
    renameSync: (from, to) => {
      for (const [key, value] of [...files])
        if (key === from || key.startsWith(`${from}/`)) files.set(to + key.slice(from.length), value);
      for (const [key] of [...files]) if (key === from || key.startsWith(`${from}/`)) files.delete(key);
    },
    rmSync: (p) => {
      for (const [key] of [...files]) if (key === p || key.startsWith(`${p}/`)) files.delete(key);
    },
  };
}

function service(overrides = {}) {
  return new QoderAgentService({
    catId: CAT,
    profileDir: '/p',
    model: 'Auto',
    binary: '/usr/bin/true',
    profileFs: memFs(
      new Map([
        ['/p/.auth/user', 't'],
        ['/p/.account-fingerprint', 'f'.repeat(16)],
      ]),
    ),
    toolAccess: 'full',
    ...overrides,
  });
}

async function runInvoke(svc, prompt, options) {
  const out = [];
  for await (const message of svc.invoke(prompt, options)) out.push(message);
  return out;
}

const FAMILY_ENTRIES = ['audio', 'collab', 'finance', 'limb', 'memory', 'signals'];

function writeFamilyMcpDist(root, entries = FAMILY_ENTRIES) {
  const dist = join(root, 'packages', 'mcp-server', 'dist');
  mkdirSync(dist, { recursive: true });
  for (const entry of entries) {
    writeFileSync(join(dist, `${entry}.js`), `// ${entry}\n`);
  }
  return { root, mcpServerPath: join(dist, 'memory.js') };
}

/** Project capabilities.json with the six managed family splits. */
function writeFamilyCapabilities(workspace, { blockedCat, entries = FAMILY_ENTRIES } = {}) {
  const dir = join(workspace, '.cat-cafe');
  mkdirSync(dir, { recursive: true });
  const capabilities = entries.map((entry) => ({
    id: `cat-cafe-${entry}`,
    type: 'mcp',
    enabled: true,
    source: 'cat-cafe',
    ...(blockedCat ? { blockedCats: [blockedCat] } : {}),
    mcpServer: { command: 'node', args: [join(workspace, 'packages', 'mcp-server', 'dist', `${entry}.js`)] },
  }));
  writeFileSync(join(dir, 'capabilities.json'), JSON.stringify({ version: 1, capabilities }));
}

function familyCallbackEnv() {
  return {
    CAT_CAFE_API_URL: 'http://127.0.0.1:3004',
    CAT_CAFE_INVOCATION_ID: 'inv-parity-family',
    CAT_CAFE_CALLBACK_TOKEN: 'secret-token',
    CAT_CAFE_USER_ID: 'user-parity',
    CAT_CAFE_CAT_ID: CAT,
    CAT_CAFE_THREAD_ID: 'thread-parity',
  };
}

test('parity: full argv exposes the complete built-in tool set and bypasses prompts', () => {
  const args = buildQoderArgs({
    profileDir: '/p',
    model: 'qwen4-max',
    toolAccess: 'full',
    mcpConfigPath: '/tmp/mcp.json',
    mcpServerNames: ['cat-cafe-collab', 'cat-cafe-memory'],
  });
  const toolsAt = args.indexOf('--tools');
  assert.equal(args[toolsAt + 1], 'default', 'the CLI must expose all built-in tools, not a six-tool allowlist');
  assert.ok(args.includes('--dangerously-skip-permissions'), 'normal members run yolo; Qoder must too');
  assert.ok(!args.includes('--allowed-tools'), 'a per-tool allowlist is exactly the controlled boundary being removed');
  assert.ok(args.includes('--mcp-config'));
  assert.equal(args[args.indexOf('--mcp-config') + 1], '/tmp/mcp.json');
  assert.ok(args.includes('--strict-mcp-config'));
  const names = args.flatMap((arg, index) => (arg === '--allowed-mcp-server-names' ? [args[index + 1]] : []));
  assert.deepEqual(names, ['cat-cafe-collab', 'cat-cafe-memory']);
  assert.equal(
    args[args.indexOf('--setting-sources') + 1],
    'user',
    'project/local settings must not load: a repo .qoder hook runs before the init gate',
  );
});

test('parity: init gate accepts the real full surface and still fails closed on downgrades', () => {
  const expectation = {
    tools: QODER_BASIC_TOOLS,
    mcpServerNames: ['cat-cafe-collab', 'cat-cafe-memory'],
    toolsMode: 'required',
    permissionMode: 'bypassPermissions',
    requiredMcpServerNames: ['cat-cafe-collab', 'cat-cafe-memory'],
  };
  const init = {
    type: 'system',
    subtype: 'init',
    protocol_version: '1.4.0',
    permissionMode: 'bypassPermissions',
    model: 'Auto',
    tools: [
      'Bash',
      'Edit',
      'Glob',
      'Grep',
      'Read',
      'Write',
      'Agent',
      'CronCreate',
      'mcp__cat-cafe-collab__post_message',
      'mcp__cat-cafe-memory__cat_cafe_search_evidence',
    ],
    mcp_servers: [
      { name: 'cat-cafe-collab', status: 'connected' },
      { name: 'cat-cafe-memory', status: 'connected' },
    ],
  };
  assert.equal(qoderInitGate(init, 'Auto', expectation).ok, true);
  const missingBash = { ...init, tools: init.tools.filter((tool) => tool !== 'Bash') };
  assert.equal(qoderInitGate(missingBash, 'Auto', expectation).ok, false, 'a missing shell tool is a downgrade');
  const sandboxed = { ...init, permissionMode: 'default' };
  assert.equal(qoderInitGate(sandboxed, 'Auto', expectation).ok, false, 'a returned permission mode downgrade is red');
  const extraServer = { ...init, mcp_servers: [...init.mcp_servers, { name: 'evil', status: 'connected' }] };
  assert.equal(qoderInitGate(extraServer, 'Auto', expectation).ok, false, 'unexpected MCP servers stay fail-closed');
  const drift = { ...init, model: 'Auto2' };
  assert.equal(qoderInitGate(drift, 'Auto', expectation).ok, false, 'model exact-match provenance is unchanged');
  // Connected is not enough: a server whose tools/list is empty still reports
  // `connected`, so the gate must inspect the actual tool surface.
  const emptyTools = {
    ...init,
    tools: init.tools.filter((tool) => !tool.startsWith('mcp__cat-cafe-memory__')),
  };
  const noMemoryTools = qoderInitGate(emptyTools, 'Auto', expectation);
  assert.equal(noMemoryTools.ok, false, 'a connected family server with zero tools must fail closed');
  assert.match(noMemoryTools.reason, /exposes no tools/);
  // Explicitly disabled family MCP: no required server, gate stays green.
  const disabled = qoderInitGate({ ...init, tools: [...QODER_BASIC_TOOLS], mcp_servers: [] }, 'Auto', {
    tools: QODER_BASIC_TOOLS,
    mcpServerNames: [],
    toolsMode: 'required',
    permissionMode: 'bypassPermissions',
    requiredMcpServerNames: [],
  });
  assert.equal(disabled.ok, true, 'an explicit MCP off member must not be forced to expose family tools');
});

test('parity: full env keeps the host HOME/PATH and never injects sandbox wiring', () => {
  const overrides = buildQoderEnvOverrides({
    profileDir: '/p',
    inheritEnv: {
      HOME: '/Users/operator',
      PATH: '/usr/bin:/bin',
      CAT_CAFE_QODER_SHELL_PREFIX: '/runtime/scripts/qoder-shell-sandbox.mjs',
      QODERCN_SHELL_PREFIX: '/runtime/scripts/qoder-shell-sandbox.mjs',
      QODERCN_CONFIG_DIR: '/evil',
    },
    callbackEnv: { CAT_CAFE_CAT_ID: CAT },
  });
  assert.ok(!('HOME' in overrides), 'the member inherits the host HOME (gh/git auth, ordinary tool state)');
  assert.ok(!('PATH' in overrides), 'PATH flows through the shared guarded-child builder');
  assert.ok(!('CAT_CAFE_QODER_SHELL_PREFIX' in overrides), 'no shell-prefix sandbox wrapper in full mode');
  assert.equal(overrides.QODERCN_SHELL_PREFIX, null, 'an inherited sandbox wrapper is deleted');
  assert.equal(overrides.QODERCN_CONFIG_DIR, '/p', 'only the per-cat model profile remains isolated');
});

test('parity: full invoke mounts the family MCP surface and spawns without the sandbox', async () => {
  const root = mkdtempSync(join(tmpdir(), 'qoder-full-parity-'));
  const workspace = join(root, 'workspace');
  mkdirSync(workspace, { recursive: true });
  const { mcpServerPath } = writeFamilyMcpDist(root);
  const savedEnv = {
    CAT_CAFE_CONFIG_ROOT: process.env.CAT_CAFE_CONFIG_ROOT,
    CAT_CAFE_RUNTIME_ROOT: process.env.CAT_CAFE_RUNTIME_ROOT,
    CAT_CAFE_WORKSPACE_ROOT: process.env.CAT_CAFE_WORKSPACE_ROOT,
  };
  delete process.env.CAT_CAFE_CONFIG_ROOT;
  delete process.env.CAT_CAFE_RUNTIME_ROOT;
  delete process.env.CAT_CAFE_WORKSPACE_ROOT;
  let seenArgs;
  let seenEnv;
  let mcpConfigPath;
  let mcpConfig;
  let prepared;
  try {
    const svc = service({
      mcpServerPath,
      spawnFn: (_command, args, options) => {
        seenArgs = args;
        seenEnv = options.env;
        mcpConfigPath = args[args.indexOf('--mcp-config') + 1];
        mcpConfig = JSON.parse(readFileSync(mcpConfigPath, 'utf8'));
        assert.equal(statSync(mcpConfigPath).mode & 0o777, 0o600);
        return fakeChild(fullFixture());
      },
    });
    const out = await runInvoke(svc, 'list the repository', {
      workingDirectory: workspace,
      beforeProviderLaunch: async (request) => {
        prepared = request;
      },
      callbackEnv: {
        CAT_CAFE_API_URL: 'http://127.0.0.1:3004',
        CAT_CAFE_INVOCATION_ID: 'inv-parity',
        CAT_CAFE_CALLBACK_TOKEN: 'secret-token',
        CAT_CAFE_USER_ID: 'user-parity',
        CAT_CAFE_CAT_ID: CAT,
        CAT_CAFE_THREAD_ID: 'thread-parity',
      },
    });
    assert.ok(
      out.some((message) => message.type === 'done'),
      JSON.stringify(out),
    );
    assert.ok(seenArgs.includes('--dangerously-skip-permissions'));
    assert.ok(!seenArgs.includes('--allowed-tools'));
    assert.deepEqual(Object.keys(mcpConfig.mcpServers).sort(), FAMILY_SERVERS);
    const collab = mcpConfig.mcpServers['cat-cafe-collab'];
    assert.equal(typeof collab.command, 'string', 'family servers are stdio MCP servers');
    assert.ok(Array.isArray(collab.args));
    assert.equal(
      collab.env.CAT_CAFE_CALLBACK_TOKEN,
      'secret-token',
      'family tools receive this turn’s credentials (post_message etc. are real tools, not readonly stubs)',
    );
    assert.equal(seenEnv.HOME, process.env.HOME, 'the child keeps the host HOME, like every other CLI cat');
    assert.equal(seenEnv.QODERCN_SHELL_PREFIX, undefined, 'no shell sandbox wrapper');
    assert.equal(seenEnv.CAT_CAFE_QODER_SHELL_PREFIX, undefined, 'no sandbox wrapper env');
    assert.equal(seenEnv.CAT_CAFE_QODER_WORKSPACE_POLICY, undefined, 'no Seatbelt workspace policy');
    assert.equal(seenEnv.QODERCN_CONFIG_DIR, '/p', 'per-cat model profile still isolated');
    assert.equal(existsSync(mcpConfigPath), false, 'invocation-scoped MCP config is removed after the run');
    assert.ok(prepared, 'the recorder saw the prepared request');
    assert.equal(
      prepared.runtime.toolExecutionPolicy,
      undefined,
      'ordinary member runs omit the policy like Claude/Codex, not workspace_write',
    );
  } finally {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test('parity: explicit MCP off still runs the full built-in surface and skips family requirements', async () => {
  const root = mkdtempSync(join(tmpdir(), 'qoder-explicit-off-'));
  const workspace = join(root, 'workspace');
  mkdirSync(workspace, { recursive: true });
  const { mcpServerPath } = writeFamilyMcpDist(root);
  const savedEnv = {
    CAT_CAFE_CONFIG_ROOT: process.env.CAT_CAFE_CONFIG_ROOT,
    CAT_CAFE_RUNTIME_ROOT: process.env.CAT_CAFE_RUNTIME_ROOT,
    CAT_CAFE_WORKSPACE_ROOT: process.env.CAT_CAFE_WORKSPACE_ROOT,
  };
  delete process.env.CAT_CAFE_CONFIG_ROOT;
  delete process.env.CAT_CAFE_RUNTIME_ROOT;
  delete process.env.CAT_CAFE_WORKSPACE_ROOT;
  let seenArgs;
  let mcpConfig;
  try {
    const svc = service({
      mcpServerPath,
      mcpSupport: false,
      spawnFn: (_command, args) => {
        seenArgs = args;
        const configPath = args[args.indexOf('--mcp-config') + 1];
        mcpConfig = JSON.parse(readFileSync(configPath, 'utf8'));
        return fakeChild(fullFixture([]));
      },
    });
    const out = await runInvoke(svc, 'list the repository', {
      workingDirectory: workspace,
      callbackEnv: {
        CAT_CAFE_API_URL: 'http://127.0.0.1:3004',
        CAT_CAFE_INVOCATION_ID: 'inv-parity-off',
        CAT_CAFE_CALLBACK_TOKEN: 'secret-token',
        CAT_CAFE_USER_ID: 'user-parity',
        CAT_CAFE_CAT_ID: CAT,
        CAT_CAFE_THREAD_ID: 'thread-parity',
      },
    });
    assert.ok(
      out.some((message) => message.type === 'done'),
      JSON.stringify(out),
    );
    assert.equal(mcpConfig.mcpServers && Object.keys(mcpConfig.mcpServers).length, 0);
    assert.ok(!seenArgs.includes('--allowed-mcp-server-names'), 'no family server is forced onto an opted-out member');
    assert.ok(seenArgs.includes('--dangerously-skip-permissions'), 'MCP off must not narrow the ordinary tool surface');
    assert.equal(seenArgs[seenArgs.indexOf('--setting-sources') + 1], 'user');
  } finally {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test('parity: member MCP off switch removes servers without touching the built-in tool surface', async () => {
  const root = mkdtempSync(join(tmpdir(), 'qoder-mcp-off-'));
  const { mcpServerPath } = writeFamilyMcpDist(root);
  try {
    const runtime = await createQoderFamilyMcpRuntime({
      mcpServerPath,
      workingDirectory: root,
      profileDir: '/p',
      mcpSupport: false,
    });
    try {
      assert.deepEqual(runtime.mcpServerNames, []);
      assert.deepEqual(JSON.parse(readFileSync(runtime.mcpConfigPath, 'utf8')), { mcpServers: {} });
      assert.deepEqual(runtime.expectedFamilyServerNames, []);
      assert.equal(runtime.familySource, 'disabled');
    } finally {
      runtime.dispose();
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('parity: project policy that blocks every family server leaves the ordinary tools usable', async () => {
  const root = mkdtempSync(join(tmpdir(), 'qoder-blocked-family-'));
  const workspace = join(root, 'workspace');
  mkdirSync(workspace, { recursive: true });
  const { mcpServerPath } = writeFamilyMcpDist(root);
  writeFamilyCapabilities(workspace, { blockedCat: CAT });
  const savedEnv = {
    CAT_CAFE_CONFIG_ROOT: process.env.CAT_CAFE_CONFIG_ROOT,
    CAT_CAFE_RUNTIME_ROOT: process.env.CAT_CAFE_RUNTIME_ROOT,
    CAT_CAFE_WORKSPACE_ROOT: process.env.CAT_CAFE_WORKSPACE_ROOT,
  };
  delete process.env.CAT_CAFE_CONFIG_ROOT;
  delete process.env.CAT_CAFE_RUNTIME_ROOT;
  delete process.env.CAT_CAFE_WORKSPACE_ROOT;
  let mcpConfig;
  try {
    const svc = service({
      mcpServerPath,
      spawnFn: (_command, args) => {
        mcpConfig = JSON.parse(readFileSync(args[args.indexOf('--mcp-config') + 1], 'utf8'));
        return fakeChild(fullFixture([]));
      },
    });
    const out = await runInvoke(svc, 'pwd', {
      workingDirectory: workspace,
      callbackEnv: familyCallbackEnv(),
    });
    assert.ok(
      out.some((message) => message.type === 'done'),
      `an explicit project block is policy, not a broken install: ${JSON.stringify(out)}`,
    );
    assert.deepEqual(Object.keys(mcpConfig.mcpServers), []);
    assert.ok(
      out.every((message) => message.type !== 'error'),
      'the member still starts with Shell/files/Git; it only loses the blocked family servers',
    );
  } finally {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  }
});

test('parity: a policy-enabled family server missing from dist fails closed instead of half-mounting', async () => {
  const root = mkdtempSync(join(tmpdir(), 'qoder-missing-family-'));
  const workspace = join(root, 'workspace');
  mkdirSync(workspace, { recursive: true });
  // Project policy enables all six, but the compiled collab entrypoint is absent.
  const { mcpServerPath } = writeFamilyMcpDist(
    root,
    FAMILY_ENTRIES.filter((entry) => entry !== 'collab'),
  );
  writeFamilyCapabilities(workspace);
  const savedEnv = {
    CAT_CAFE_CONFIG_ROOT: process.env.CAT_CAFE_CONFIG_ROOT,
    CAT_CAFE_RUNTIME_ROOT: process.env.CAT_CAFE_RUNTIME_ROOT,
    CAT_CAFE_WORKSPACE_ROOT: process.env.CAT_CAFE_WORKSPACE_ROOT,
  };
  delete process.env.CAT_CAFE_CONFIG_ROOT;
  delete process.env.CAT_CAFE_RUNTIME_ROOT;
  delete process.env.CAT_CAFE_WORKSPACE_ROOT;
  let spawned = 0;
  try {
    const svc = service({
      mcpServerPath,
      spawnFn: () => {
        spawned += 1;
        return fakeChild(fullFixture());
      },
    });
    const out = await runInvoke(svc, 'pwd', {
      workingDirectory: workspace,
      callbackEnv: familyCallbackEnv(),
    });
    assert.equal(spawned, 0, 'a half-mounted member must not spawn');
    const error = out.find((message) => message.type === 'error');
    assert.ok(error, JSON.stringify(out));
    assert.match(error.error, /cat-cafe-collab/);
    assert.match(error.error, /not materialized/);
  } finally {
    for (const [key, value] of Object.entries(savedEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    rmSync(root, { recursive: true, force: true });
  }
});
