import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { link, mkdir, readFile, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { type TestContext, test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';
import { type CatConfig, catRegistry, createCatId } from '@cat-cafe/shared';
import { freezeL0Input } from '@cat-cafe/shared/l0-input';
import { hardenWin32PrivateDirectoryAcl } from '../../src/config/win32-fs-security.js';
import { buildClaudeCompactionLaunchPlan } from '../../src/domains/cats/services/agents/providers/claude-compaction-launch-plan.js';
import { captureMemberExecutionPreferences } from '../../src/domains/cats/services/agents/providers/member-execution-preferences.js';
import { claudeSessionTranscriptPath } from '../../src/domains/cats/services/session/import/claude-transcript-path.js';
import { resolveClaudeExecutable } from '../../src/domains/plugin/declared/agent-adapter-native/claude/agent-adapter-claude-executable.js';
import { claudeNativeWorkspaceSettings } from '../../src/domains/plugin/declared/agent-adapter-native/claude/agent-adapter-claude-native-acl.js';
import {
  type ClaudeNativeProfileRequest,
  claudeNativeLoginMethod,
  claudeNativeProfileArgs,
  prepareClaudeNativeProfileLease,
} from '../../src/domains/plugin/declared/agent-adapter-native/claude/agent-adapter-claude-native-profile.js';
import * as nativeProfileTransport from '../../src/domains/plugin/declared/agent-adapter-native/claude/agent-adapter-claude-native-profile-transport.js';
import { createClaudeSdkTransport } from '../../src/domains/plugin/declared/agent-adapter-native/claude/agent-adapter-claude-sdk-transport.js';
import { createAgentAdapterSessionProvider } from '../../src/domains/plugin/declared/agent-adapter-session-provider.js';
import {
  bindWindowsProviderHostScope,
  createWindowsProviderHostScope,
  type WindowsProviderHostScope,
  type WindowsProviderLaunch,
  windowsWorkingDirectory,
} from '../../src/utils/windows-provider-host.js';

import { officialAgentArchiveFixture } from '../helpers/official-agent-archive-fixture.js';
import { makePrivateAgentTestDirectory } from '../helpers/private-agent-test-directory.js';

const nativeUuid = '6bc154f6-d6ed-4ad9-9dbe-3a5fc96712ee';
const foreignUuid = '6bc154f6-d6ed-4ad9-9dbe-3a5fc96712ef';
const signal = new AbortController().signal;
const executable = process.env.CLOWDER_FIXTURE_PINNED_CLAUDE;
const bundle = process.env.CLOWDER_FIXTURE_PLUGIN_ENTRY;
const protocol = process.env.CLOWDER_FIXTURE_ALPHA7_STDIO;

test('manual compact preserves the original native ID and requires a matching boundary before returning success', async () => {
  const input = {
    sessionId: nativeUuid,
    invocationId: 'compact-turn',
    cwd: process.cwd(),
    model: 'opus',
    instructions: 'Role',
  };
  const boundary = {
    eventId: foreignUuid,
    runtimeSessionId: nativeUuid,
    evidenceRef: 'claude-compact-boundary:' + foreignUuid,
  };
  const lease = {
    async assertIdle() {},
    workerLaunch: {
      profileProof: 'a'.repeat(64),
      permissionMode: 'plan' as const,
      mcpEnabled: false,
      mcpServerNames: [],
    },
    openProcess: async () => assert.fail('The replay uses an already observed stream'),
    setOnFailure() {},
    forkNative: async () => assert.fail('Compact never forks a session'),
    ok: true as const,
  };
  for (const includeOwned of [false, true]) {
    const actions: string[] = [];
    const seen: (typeof boundary)[] = [];
    const running = nativeProfileTransport.runClaudeNativeCompaction(
      async (action, payload) => {
        actions.push(action);
        assert.equal(payload.sessionId, input.invocationId);
        if (action === 'openSession') {
          assert.deepEqual(payload.resume, { nativeSessionId: nativeUuid, onUnavailable: 'fail' });
          return { ok: true, binding: { state: 'bound', nativeSessionId: nativeUuid } };
        }
        if (action !== 'startTurn') return { ok: true };
        assert.equal(payload.prompt, '/compact');
        assert.equal(payload.manualCompactionOnly, true);
        return (async function* () {
          yield { type: 'compaction_observed', observation: { ...boundary, runtimeSessionId: foreignUuid } };
          if (includeOwned) yield { type: 'compaction_observed', observation: boundary };
          yield { type: 'done', outcome: 'completed' };
        })();
      },
      lease,
      input,
      signal,
      async (event) => {
        seen.push(event);
      },
    );
    if (includeOwned) assert.deepEqual(await running, boundary);
    else await assert.rejects(running, /no manual compaction boundary/);
    assert.deepEqual(seen, includeOwned ? [boundary] : []);
    assert.deepEqual(actions, ['openSession', 'startTurn', 'release']);
  }
});

const execution = {
  invocationId: 'fixed-private-invocation',
  executionId: 'fixed-private-execution',
  userId: 'private-owner',
  threadId: 'private-thread',
  catId: 'private-role',
};

test(
  'the configured Windows Claude executable reports a compatible stable version',
  { skip: process.platform !== 'win32' || !executable },
  async () => {
    const verified = await resolveClaudeExecutable(signal, executable);
    assert.ok(verified);
    const nativeVersion = execFileSync(verified.executable, ['--version'], { encoding: 'utf8', timeout: 5_000 }).trim();
    assert.equal(nativeVersion.split(' ')[0], verified.version);
    assert.equal(verified.supportsWindowsLocalProfile, verified.version !== '2.1.334');
    await assert.rejects(resolveClaudeExecutable(signal, process.execPath), /requires a stable Claude Code version/);
  },
);

function grant(path: string, rule: string) {
  execFileSync(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'icacls.exe'), [path, '/grant:r', rule], {
    windowsHide: true,
  });
}

async function fixture(t: TestContext, login: 'none' | 'stored' | 'user-settings' | 'mixed-settings' | 'ambient') {
  const root = makePrivateAgentTestDirectory('cnh-');
  const cwd = join(root, 'work'),
    state = join(root, 'state'),
    profile = join(root, 'profile');
  await Promise.all([mkdir(cwd), mkdir(state), mkdir(profile)]);
  hardenWin32PrivateDirectoryAcl(profile);
  const credentials = join(profile, '.credentials.json');
  const userSettings = join(profile, 'settings.json');
  if (login === 'stored') await writeFile(credentials, '{}');
  if (login !== 'stored' && login !== 'none')
    await writeFile(userSettings, JSON.stringify({ env: { CLAUDE_CODE_OAUTH_TOKEN: 'offline-fixture-only' } }));
  if (login === 'mixed-settings') {
    await mkdir(join(cwd, '.claude'));
    await writeFile(
      join(cwd, '.claude', 'settings.local.json'),
      JSON.stringify({ env: { CLAUDE_CODE_OAUTH_TOKEN: 'offline-workspace-fixture' } }),
    );
  }
  const previous = {
    CAT_CAFE_CONFIG_ROOT: process.env.CAT_CAFE_CONFIG_ROOT,
    CLAUDE_CONFIG_DIR: process.env.CLAUDE_CONFIG_DIR,
    CAT_CAFE_DATA_DIR: process.env.CAT_CAFE_DATA_DIR,
    ANTHROPIC_API_KEY: process.env.ANTHROPIC_API_KEY,
    CLAUDE_CODE_OAUTH_TOKEN: process.env.CLAUDE_CODE_OAUTH_TOKEN,
    USERPROFILE: process.env.USERPROFILE,
    HOME: process.env.HOME,
    APPDATA: process.env.APPDATA,
    LOCALAPPDATA: process.env.LOCALAPPDATA,
  };
  process.env.CLAUDE_CONFIG_DIR = profile;
  process.env.CAT_CAFE_DATA_DIR = state;
  for (const key of ['USERPROFILE', 'HOME', 'APPDATA', 'LOCALAPPDATA']) process.env[key] = root;
  process.env.ANTHROPIC_API_KEY = 'fixture-never-forward-1';
  process.env.CLAUDE_CODE_OAUTH_TOKEN = 'fixture-never-forward-2';
  t.after(async () => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  });
  const requests: WindowsProviderLaunch[] = [];
  const options: ClaudeNativeProfileRequest = {
    invocationId: execution.invocationId,
    durableSessionId: 'private-durable-session',
    owner: execution.userId,
    projectRoot: cwd,
    cwd,
    command: executable,
    model: 'opus',
    permissionMode: 'bypassPermissions',
    mcpConfigPath: join(root, 'frozen-mcp.json'),
    mcpServerNames: ['cat-cafe'],
    settingsPath: join(root, 'frozen-settings.json'),
    assertCurrent() {},
  };
  const fake = {
    execution,
    async take() {
      return {
        launch(plan: WindowsProviderLaunch) {
          requests.push(plan);
          if (plan.args.includes('auth')) {
            const sources = plan.args.find((arg) => arg.startsWith('--setting-sources='));
            const fromSettings =
              sources === '--setting-sources=user,project,local' ||
              sources === '--setting-sources=user' ||
              (login === 'mixed-settings' && sources === '--setting-sources=project,local') ||
              login === 'ambient';
            const authMethod = login === 'stored' ? 'claude.ai' : fromSettings ? 'oauth_token' : 'none';
            return spawn(
              process.execPath,
              [
                '-e',
                'console.log(process.argv[1]); process.exitCode = Number(process.argv[2])',
                JSON.stringify({
                  loggedIn: authMethod !== 'none',
                  authMethod,
                  apiProvider: 'firstParty',
                  configDirectory: profile,
                }),
                authMethod === 'none' ? '1' : '0',
              ],
              { stdio: 'pipe', windowsHide: true, env: {} },
            );
          }
          const childArgs = protocol ? [protocol, ...plan.args] : ['-e', ''];
          return spawn(process.execPath, childArgs, { stdio: 'pipe', windowsHide: true, env: {} });
        },
        async close() {
          return { verdict: 'absent' };
        },
      };
    },
  } as unknown as WindowsProviderHostScope;
  return { root, cwd, profile, state, credentials, userSettings, options, fake, requests };
}

test('native login admission ties the original CLI login to the exact physical configuration root', () => {
  const profile = 'C:\\safe\\profile';
  const good = { loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty', configDirectory: profile };
  assert.equal(claudeNativeLoginMethod(JSON.stringify(good), profile, 0), 'claude.ai');
  assert.equal(
    claudeNativeLoginMethod(JSON.stringify({ ...good, authMethod: 'oauth_token' }), profile, 0),
    'oauth_token',
  );
  assert.equal(
    claudeNativeLoginMethod(JSON.stringify({ ...good, authMethod: 'none', loggedIn: false }), profile, 1),
    'none',
  );
  assert.equal(claudeNativeLoginMethod(JSON.stringify(good), profile, 1), undefined);
  for (const row of [
    { ...good, authMethod: 'api_key' },
    { ...good, loggedIn: false },
    { ...good, apiProvider: 'Vertex' },
    { ...good, configDirectory: 'C:/other' },
  ]) {
    assert.equal(claudeNativeLoginMethod(JSON.stringify(row), profile, 0), undefined);
  }
});

test('native profile transport requires the verified Claude SDK archive', () => {
  const { admission, declaration } = officialAgentArchiveFixture('official.agent-claude-code', 'claude-sdk');
  const invoke = async () => assert.fail('Detection must not execute the worker');
  const resolve = createClaudeSdkTransport([], { owner: execution.userId, mcpServerPath: 'C:/unused/mcp.js' });
  assert.equal(resolve(admission, declaration, invoke)?.windowsProviderHosts, true);
  for (const provenance of [
    { kind: 'local-directory' as const },
    { kind: 'local-archive' as const, packageName: '@clowder-ai/agent-claude-code' },
    { ...admission.packageRecord.provenance, catalogId: 'untrusted.agent-claude-code' },
  ]) {
    assert.equal(
      resolve({ ...admission, packageRecord: { ...admission.packageRecord, provenance } }, declaration, invoke),
      undefined,
    );
  }
});

test(
  'ordinary native OAuth accepts only the original CLI user settings and rechecks it before launching',
  { skip: process.platform !== 'win32' || !executable, timeout: 60_000 },
  async (t) => {
    const h = await fixture(t, 'user-settings');
    const opened = await prepareClaudeNativeProfileLease(h.options, h.fake, signal);
    assert.ok(opened.ok);
    assert.deepEqual(
      h.requests.map((row) => row.args),
      [
        ['--setting-sources=user,project,local', 'auth', 'status'],
        ['--setting-sources=', 'auth', 'status'],
      ],
    );
    assert.ok(claudeNativeProfileArgs(h.options).includes('--setting-sources=user,project,local'));
    await writeFile(h.userSettings, '{"generation":2}');
    await assert.rejects(
      opened.openProcess({ hostSessionId: execution.invocationId, args: claudeNativeProfileArgs(h.options) }, signal),
      /login changed/,
    );
    assert.equal(h.requests.length, 2, 'changed user settings must prevent the SDK subprocess');
    await assert.rejects(
      prepareClaudeNativeProfileLease(
        { ...h.options, permissionMode: 'plan', mcpConfigPath: undefined, mcpServerNames: [] },
        h.fake,
        signal,
      ),
      /native CLI did not confirm a first-party subscription login/,
    );
    assert.equal(h.requests.length, 3, 'Plan must never run with OAuth sourced from disabled settings');
  },
);

test(
  'a nested workspace with repo settings still runs the native source comparisons',
  { skip: process.platform !== 'win32' || !executable, timeout: 60_000 },
  async (t) => {
    const h = await fixture(t, 'user-settings');
    const cwd = join(h.cwd, 'nested');
    await Promise.all([mkdir(cwd), mkdir(join(h.cwd, '.git')), mkdir(join(h.cwd, '.claude'))]);
    await writeFile(join(h.cwd, '.claude', 'settings.local.json'), '{}');
    const opened = await prepareClaudeNativeProfileLease({ ...h.options, cwd }, h.fake, signal);
    assert.ok(opened.ok);
    assert.deepEqual(
      h.requests.map((row) => row.args[0]),
      [
        '--setting-sources=user,project,local',
        '--setting-sources=',
        '--setting-sources=user',
        '--setting-sources=project,local',
      ],
    );
  },
);

test(
  'workspace settings appearing after two-probe admission prevent the SDK subprocess',
  { skip: process.platform !== 'win32' || !executable, timeout: 60_000 },
  async (t) => {
    const h = await fixture(t, 'user-settings');
    const cwd = join(h.cwd, 'nested');
    await Promise.all([mkdir(cwd), mkdir(join(h.cwd, '.git'))]);
    const opened = await prepareClaudeNativeProfileLease({ ...h.options, cwd }, h.fake, signal);
    assert.ok(opened.ok);
    await mkdir(join(h.cwd, '.claude'));
    await writeFile(join(h.cwd, '.claude', 'settings.local.json'), '{}');
    await assert.rejects(
      opened.openProcess({ hostSessionId: execution.invocationId, args: [] }, signal),
      /login changed/,
    );
    assert.equal(h.requests.length, 2);
  },
);

test(
  'linked worktrees still run the native source comparisons',
  { skip: process.platform !== 'win32' || !executable, timeout: 60_000 },
  async (t) => {
    const h = await fixture(t, 'user-settings');
    await writeFile(join(h.cwd, '.git'), 'gitdir: ../main/.git/worktrees/fixture\n');
    const opened = await prepareClaudeNativeProfileLease(h.options, h.fake, signal);
    assert.ok(opened.ok);
    assert.deepEqual(
      h.requests.map((row) => row.args[0]),
      [
        '--setting-sources=user,project,local',
        '--setting-sources=',
        '--setting-sources=user',
        '--setting-sources=project,local',
      ],
    );
  },
);

test(
  'native profile starts with Host-owned arguments and verifies the session coordinate',
  { skip: process.platform !== 'win32' || !executable, timeout: 60_000 },
  async (t) => {
    const h = await fixture(t, 'stored');
    const opened = await prepareClaudeNativeProfileLease(h.options, h.fake, signal);
    assert.ok(opened.ok);
    await assert.rejects(opened.openProcess({ hostSessionId: 'foreign', args: [] }, signal), /outside this lease/);
    const child = await opened.openProcess(
      { hostSessionId: execution.invocationId, args: ['--mcp-config', 'unapproved'] },
      signal,
    );
    await child.terminate();
    assert.deepEqual(
      h.requests.map((plan) => plan.args),
      [['--setting-sources=user,project,local', 'auth', 'status'], claudeNativeProfileArgs(h.options)],
    );
  },
);

for (const login of ['mixed-settings', 'ambient'] as const) {
  test(
    'settings OAuth never admits ' + login + ' credentials as original user settings',
    { skip: process.platform !== 'win32' || !executable, timeout: 60_000 },
    async (t) => {
      const h = await fixture(t, login);
      await assert.rejects(
        prepareClaudeNativeProfileLease(h.options, h.fake, signal),
        /native authentication does not belong to the original user settings/,
      );
      assert.ok(h.requests.every((plan) => plan.args.includes('auth')));
      assert.equal(h.requests.length, login === 'mixed-settings' ? 4 : 2);
    },
  );
}

test(
  'User-settings Host lease preserves Host-owned MCP, role instructions and native ownership',
  {
    skip: process.platform !== 'win32' || !executable || !bundle || !protocol,
    timeout: 90_000,
  },
  async (t) => {
    const h = await fixture(t, 'user-settings');
    const { default: plugin } = await import(pathToFileURL(bundle!).href);
    const { actions, stop } = await plugin.create().start();
    t.after(stop);
    const opened = await prepareClaudeNativeProfileLease(h.options, h.fake, signal);
    assert.ok(opened.ok);
    assert.equal(opened.workerLaunch.mcpEnabled, true);
    assert.deepEqual(opened.workerLaunch.mcpServerNames, ['cat-cafe']);
    assert.equal('profile' in opened.workerLaunch, false);
    await assert.rejects(
      opened.openProcess(
        {
          hostSessionId: 'another-invocation',
          args: claudeNativeProfileArgs(h.options),
        },
        signal,
      ),
      /outside this lease/,
    );
    assert.equal(h.requests.length, 2, 'only the two metadata probes were allowed');
    const context = { signal, nativeRuntime: { openProcess: opened.openProcess } };
    const open = {
      sessionId: execution.invocationId,
      cwd: h.cwd,
      instructions: 'Keep the frozen role.',
      model: 'opus',
      nativeProfileLaunch: opened.workerLaunch,
    };
    assert.equal((await actions['claude-sdk.openSession'](open, context)).ok, true);
    const events = await Array.fromAsync(
      actions['claude-sdk.startTurn'](
        {
          sessionId: execution.invocationId,
          invocationId: execution.invocationId,
          prompt: 'Synthetic greeting',
          nativeProfileProof: opened.workerLaunch.profileProof,
        },
        context,
      ),
    );
    const binding = events.find((event) => event.type === 'native_bound');
    assert.equal(binding.nativeSessionId, nativeUuid);
    await opened.bindNative(binding.nativeSessionId);
    assert.equal(events.at(-1).outcome, 'completed');
    assert.ok(events.some((event) => event.type === 'tool_call' && event.name === 'mcp__cat-cafe__read_fixture'));
    assert.deepEqual(
      h.requests.map((row) => row.args),
      [
        ['--setting-sources=user,project,local', 'auth', 'status'],
        ['--setting-sources=', 'auth', 'status'],
        claudeNativeProfileArgs(h.options),
      ],
    );
    for (const plan of h.requests) {
      assert.equal(plan.env.CLAUDE_CONFIG_DIR, h.profile);
      assert.equal(plan.env.ANTHROPIC_API_KEY, undefined);
      assert.equal(plan.env.CLAUDE_CODE_OAUTH_TOKEN, undefined);
    }
    const transcript = claudeSessionTranscriptPath(h.profile, h.cwd, nativeUuid);
    await mkdir(dirname(transcript), { recursive: true });
    await writeFile(transcript, '{}');
    const resolved = await prepareClaudeNativeProfileLease(
      { ...h.options, resumeNativeSessionId: nativeUuid },
      h.fake,
      signal,
    );
    assert.ok(resolved.ok, 'same native login generation admits the existing UUID');
    assert.equal(
      claudeNativeProfileArgs({ ...h.options, resumeNativeSessionId: nativeUuid }).includes('--resume=' + nativeUuid),
      true,
    );
    const foreign = await prepareClaudeNativeProfileLease(
      { ...h.options, resumeNativeSessionId: foreignUuid },
      h.fake,
      signal,
    );
    assert.deepEqual(foreign.ok === false && foreign.code, 'resume_unavailable');
    await writeFile(h.userSettings, '{"synthetic_generation_changed":true}');
    const moved = await prepareClaudeNativeProfileLease(
      { ...h.options, resumeNativeSessionId: nativeUuid },
      h.fake,
      signal,
    );
    assert.equal(moved.ok, false);
    let available = true;
    const closes = await prepareClaudeNativeProfileLease(
      {
        ...h.options,
        assertCurrent() {
          if (!available) throw Error('role closed');
        },
      },
      h.fake,
      signal,
    );
    assert.ok(closes.ok);
    available = false;
    await assert.rejects(
      closes.openProcess({ hostSessionId: execution.invocationId, args: claudeNativeProfileArgs(h.options) }, signal),
      /role closed/,
    );
    assert.equal(h.requests.filter((row) => !row.args.includes('auth')).length, 1);
  },
);

test(
  'real pinned Claude on a fresh private Windows profile stops after the owned auth Job',
  {
    skip: process.platform !== 'win32' || !executable,
    timeout: 60_000,
  },
  async (t) => {
    const h = await fixture(t, 'none');
    const scope = await createWindowsProviderHostScope({ execution, dataDir: h.state });
    try {
      await assert.rejects(
        prepareClaudeNativeProfileLease(h.options, scope, signal),
        /native CLI did not confirm a first-party subscription login/,
      );
      await assert.rejects(readFile(h.credentials), { code: 'ENOENT' });
    } finally {
      assert.equal(await scope.close(), true, 'every owned Windows Job must be observed closed');
      scope.clearEvidence();
    }
  },
);

test(
  'the exact native lease accepts existing local-group RX and launches with only user settings in a writable empty workspace',
  { skip: process.platform !== 'win32' || !executable || !protocol, timeout: 90_000 },
  async (t) => {
    const h = await fixture(t, 'user-settings');
    grant(h.profile, 'CodexSandboxUsers:(OI)(CI)(RX)');
    grant(h.cwd, '*S-1-5-11:(W)');
    const inspection = claudeNativeWorkspaceSettings(h.profile, h.cwd, true, signal);
    assert.equal(
      await Promise.race([inspection, delay(0, 'timer')]),
      'timer',
      'an in-flight native ACL query must yield to the API event loop',
    );
    assert.equal(await inspection, 'user');
    const abort = new AbortController();
    const aborted = claudeNativeWorkspaceSettings(h.profile, h.cwd, true, abort.signal);
    abort.abort();
    await assert.rejects(aborted, { name: 'AbortError' });
    const opened = await prepareClaudeNativeProfileLease(h.options, h.fake, signal);
    assert.ok(opened.ok);
    const child = await opened.openProcess(
      { hostSessionId: execution.invocationId, args: claudeNativeProfileArgs(h.options) },
      signal,
    );
    await child.endInput();
    await child.terminate();
    assert.deepEqual(
      h.requests.slice(0, -1).map((row) => row.args),
      [
        ['--setting-sources=user', 'auth', 'status'],
        ['--setting-sources=', 'auth', 'status'],
      ],
    );
    assert.deepEqual(
      h.requests.at(-1)?.args,
      claudeNativeProfileArgs(h.options).map((arg) =>
        arg === '--setting-sources=user,project,local' ? '--setting-sources=user' : arg,
      ),
    );
  },
);

test(
  'the pinned original Claude reserves its SDK Job in the selected cwd across auth and releases it on close',
  { skip: process.platform !== 'win32' || !executable, timeout: 120_000 },
  async (t) => {
    const h = await fixture(t, 'user-settings');
    const cwd = join(h.cwd, 'repo');
    await mkdir(cwd);
    grant(h.cwd, '*S-1-5-11:(DC)');
    assert.equal(await claudeNativeWorkspaceSettings(h.profile, cwd, false, signal), 'workspace_unsafe');
    assert.equal(await claudeNativeWorkspaceSettings(h.profile, cwd, true, signal), 'user_locked');
    await writeFile(h.userSettings, JSON.stringify({ env: { CLAUDE_CODE_OAUTH_TOKEN: 'offline-fixture-only' } }));
    const projectRoot = join(h.root, 'runtime-config');
    await mkdir(projectRoot);
    process.env.CAT_CAFE_CONFIG_ROOT = projectRoot;
    const options = { ...h.options, projectRoot, cwd };
    const scope = await createWindowsProviderHostScope({ execution, dataDir: h.state });
    try {
      await assert.rejects(
        prepareClaudeNativeProfileLease({ ...options, projectRoot: h.state }, scope, signal),
        /active account directory identity changed/,
      );
      const lease = await prepareClaudeNativeProfileLease(options, scope, signal);
      assert.ok(lease.ok);
      const locked = (path: string) =>
        assert.rejects(
          rename(path, path + '-renamed'),
          (error: NodeJS.ErrnoException) => error.code === 'EBUSY' || error.code === 'EPERM' || error.code === 'EACCES',
        );
      await locked(cwd);
      await locked(h.cwd);
      await writeFile(join(cwd, 'role.txt'), 'ordinary workspace edit');
      assert.equal(await readFile(join(cwd, 'role.txt'), 'utf8'), 'ordinary workspace edit');
      const stale = await scope.take();
      await assert.rejects(
        stale.holdWorkingDirectory({ ...windowsWorkingDirectory(cwd), file: '0' }, signal),
        /identity_changed/,
      );
      assert.throws(() => stale.launch({ command: process.execPath, args: ['--version'], cwd }), /unverified/);
      await mkdir(join(cwd, '.claude'));
      await writeFile(join(cwd, '.claude', 'settings.local.json'), '{}');
      await assert.rejects(
        lease.openProcess({ hostSessionId: execution.invocationId, args: claudeNativeProfileArgs(options) }, signal),
        /workspace settings/,
      );
    } finally {
      assert.equal(await scope.close(), true);
      scope.clearEvidence();
    }
    for (const path of [cwd, h.cwd]) {
      await rename(path, path + '-renamed');
      await rename(path + '-renamed', path);
    }
  },
);

test(
  'the native lease rejects writable profile entries and never starts when writable workspace settings appear',
  { skip: process.platform !== 'win32' || !executable, timeout: 90_000 },
  async (t) => {
    const h = await fixture(t, 'user-settings');
    grant(h.cwd, '*S-1-5-11:(W)');
    const opened = await prepareClaudeNativeProfileLease(h.options, h.fake, signal);
    assert.ok(opened.ok);
    await mkdir(join(h.cwd, '.claude'));
    await writeFile(join(h.cwd, '.claude', 'settings.local.json'), '{}');
    const authCalls = h.requests.length;
    await assert.rejects(
      opened.openProcess({ hostSessionId: execution.invocationId, args: claudeNativeProfileArgs(h.options) }, signal),
      /workspace settings/,
    );
    await assert.rejects(prepareClaudeNativeProfileLease(h.options, h.fake, signal), /workspace settings/);
    assert.equal(h.requests.length, authCalls);
    grant(h.profile, 'CodexSandboxUsers:(OI)(CI)(M)');
    await assert.rejects(prepareClaudeNativeProfileLease(h.options, h.fake, signal), /not private/);
    assert.equal(h.requests.length, authCalls);
  },
);

test(
  'the exact reading exception does not admit other readers, linked profile files, or mutable ancestors',
  { skip: process.platform !== 'win32' || !executable, timeout: 60_000 },
  async (t) => {
    const h = await fixture(t, 'user-settings');
    grant(h.profile, '*S-1-5-11:(OI)(CI)(RX)');
    await assert.rejects(prepareClaudeNativeProfileLease(h.options, h.fake, signal), /not private/);
    execFileSync(join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'icacls.exe'), [
      h.profile,
      '/remove:g',
      '*S-1-5-11',
    ]);
    const alias = join(h.root, 'linked-settings.json');
    await link(h.userSettings, alias);
    await assert.rejects(prepareClaudeNativeProfileLease(h.options, h.fake, signal), /not private/);
    await unlink(alias);
    const junction = join(h.root, 'workspace-junction');
    await symlink(h.cwd, junction, 'junction');
    await assert.rejects(
      prepareClaudeNativeProfileLease({ ...h.options, cwd: junction }, h.fake, signal),
      /workspace redirects/,
    );
    await unlink(junction);
    grant(h.root, '*S-1-5-11:(DC)');
    await assert.rejects(prepareClaudeNativeProfileLease(h.options, h.fake, signal), /not private/);
    grant(h.root, '*S-1-5-11:(WDAC)');
    await assert.rejects(prepareClaudeNativeProfileLease(h.options, h.fake, signal), /not private/);
    assert.equal(h.requests.length, 0);
  },
);

test('an implicit official SDK role reaches the native profile L0 gate without granting a process', async (t) => {
  const catId = createCatId('implicit-native-claude-sdk-fixture');
  const previous = catRegistry.getAllConfigs();
  t.after(() => {
    catRegistry.reset();
    for (const [id, saved] of Object.entries(previous)) catRegistry.register(id, saved);
  });
  const role = {
    id: catId,
    displayName: 'Fixture native Claude',
    color: '#aabbcc',
    clientId: 'anthropic',
    carrier: 'sdk',
    configurationSource: 'native_tool',
    defaultModel: 'opus',
    mcpSupport: false,
  } as CatConfig;
  const cwd = process.cwd();
  const mcpServerPath = join(cwd, '../mcp-server/dist/index.js');
  const transport = nativeProfileTransport.createClaudeNativeProfileTurnTransport(
    async () => assert.fail('no Worker action before successful authorisation'),
    { owner: execution.userId, mcpServerPath },
  );
  const job: WindowsProviderHostScope = {
    execution: { ...execution, catId },
    async take() {
      assert.fail('no native host before successful authorisation');
    },
    async close() {
      return true;
    },
    clearEvidence() {},
  };
  const open = (saved: CatConfig) =>
    bindWindowsProviderHostScope(async function* () {
      yield await transport.open({ sessionId: execution.invocationId, cwd }, signal, {
        action: 'openSession',
        roleId: catId,
        invocationId: execution.invocationId,
        cwd,
        toolExecutionPolicy: { mode: 'read_only', replayDeniedToolNames: [] },
        nativeLaunch: {
          catId,
          durableSessionId: 'fixture-durable-session',
          projectRoot: cwd,
          workingDirectory: cwd,
          executionPreferences: captureMemberExecutionPreferences(catId, saved),
          claudeNativeProfile: {},
          unsupportedFeatures: false,
        },
      });
    }, job).next();

  catRegistry.register(catId, role);
  await assert.rejects(open(role), /Frozen L0 input is required/);
  for (const agentProvider of [null, 'plugin:official.agent-claude-code/claude-code']) {
    role.agentProvider = agentProvider;
    await assert.rejects(open(role), /saved role or frozen execution coordinates are unavailable/);
  }
});

test(
  'ordinary Claude V2 admits the frozen compaction plan, member L0 and MCP',
  { skip: process.platform !== 'win32' || !executable || !bundle, timeout: 90_000 },
  async (t) => {
    const h = await fixture(t, 'user-settings');
    const { default: plugin } = await import(pathToFileURL(bundle!).href);
    const installed = await plugin.create().start();
    t.after(installed.stop);
    const catId = createCatId(execution.catId);
    const previous = catRegistry.getAllConfigs();
    t.after(() => {
      catRegistry.reset();
      for (const [id, saved] of Object.entries(previous)) catRegistry.register(id, saved);
    });
    const role = {
      id: catId,
      displayName: 'Fixture native Claude',
      color: '#aabbcc',
      clientId: 'anthropic',
      carrier: 'sdk',
      configurationSource: 'native_tool',
      defaultModel: 'opus',
      mcpSupport: true,
      cli: { command: executable },
    } as CatConfig;
    catRegistry.register(catId, role);
    const path = join(h.state, 'credentials.json');
    const mcpServerPath = join(process.cwd(), '../mcp-server/dist/index.js');
    const plan = buildClaudeCompactionLaunchPlan();
    assert.ok(plan.ready);
    const preparation = nativeProfileTransport.claudeNativeMemberPreparation?.(catId, mcpServerPath);
    const captured = await preparation?.nativePreparation.captureInvocationOptions?.({
      workingDirectory: h.cwd,
      mcpSupport: true,
    });
    const l0 = freezeL0Input({
      schemaVersion: 1,
      compilerVersion: 'member-l0/v1',
      catId,
      projection: 'owner',
      template: 'Frozen Claude role identity',
      sections: {},
      variables: {},
    });
    const paramsSeen: Record<string, unknown>[] = [];
    const transport = nativeProfileTransport.createClaudeNativeProfileTurnTransport(
      async (action, params, signal, nativeRuntime) => {
        paramsSeen.push(params);
        return installed.actions['claude-sdk.' + action](params, { signal, nativeRuntime });
      },
      { owner: execution.userId, mcpServerPath },
    );
    const provider = createAgentAdapterSessionProvider(
      {
        invoke: async (action, params, signal, context) => {
          if (action === 'describe') return installed.actions['claude-sdk.describe']();
          if (action === 'openSession') return transport.open(params, signal!, context);
          throw new Error('Unexpected action ' + action);
        },
        catId,
      },
      signal,
      { declaresInput: true },
    );
    const hostOptions = {
      invocationId: execution.invocationId,
      hostSessionId: h.options.durableSessionId,
      workingDirectory: h.cwd,
      executionAccountProjectRoot: h.cwd,
      executionPreferences: captureMemberExecutionPreferences(catId, role),
      frozenL0Input: l0,
      compactionLaunchPlan: plan,
      callbackEnv: { CAT_CAFE_CREDENTIAL_FILE: path, CAT_CAFE_CAT_ID: catId },
      ...captured,
    };
    const scoped = bindWindowsProviderHostScope(async function* () {
      yield await provider.openSession(
        {
          sessionId: execution.invocationId,
          cwd: h.cwd,
          model: 'opus',
          instructions: 'must be replaced by frozen L0',
          hostOptions,
        },
        signal,
      );
    }, h.fake);
    t.after(() => transport.release(execution.invocationId));
    const { value: opened } = await scoped.next();
    assert.deepEqual(opened, { ok: true, binding: { state: 'pending_first_input' } });
    assert.equal(preparation?.nativePreparation.injectsL0Natively?.(), true);
    assert.ok(captured?.frozenNativeMcpConfig);
    assert.deepEqual(
      await preparation?.nativePreparation.captureInvocationOptions?.({
        workingDirectory: h.cwd,
        mcpSupport: false,
      }),
      {},
    );
    assert.equal(paramsSeen.length, 1);
    assert.equal(paramsSeen[0]?.instructions, 'Frozen Claude role identity');
    assert.ok(!JSON.stringify(paramsSeen[0]).includes(plan.preCompactCommand));
    const launch = paramsSeen[0]?.nativeProfileLaunch as {
      mcpEnabled: boolean;
      permissionMode: string;
      settingsPath: string;
    };
    assert.equal(launch.mcpEnabled, true);
    assert.equal(launch.permissionMode, 'bypassPermissions');
    const settings = JSON.parse(await readFile(launch.settingsPath, 'utf8'));
    assert.equal(settings.hooks.PreCompact[0].hooks[0].command, plan.preCompactCommand);
    assert.equal(settings.hooks.SessionStart[0].hooks[0].command, plan.sessionStartCommand);
    assert.ok(settings.hooks.PreToolUse.some((entry: { matcher: string }) => entry.matcher === 'Bash'));
    assert.ok(settings.hooks.PostToolUse.some((entry: { matcher: string }) => entry.matcher === 'Bash'));
  },
);
