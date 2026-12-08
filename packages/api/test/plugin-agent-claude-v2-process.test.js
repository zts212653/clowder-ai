import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { claudeExecutionAccountSnapshot } from '../dist/config/claude-token-account.js';
import {
  authorizeClaudeV2Process,
  claudeV2CanaryRoleRef,
  createClaudeV2OpenProcess,
  isClaudeV2ReadWorkspaceSeparated,
} from '../dist/domains/plugin/declared/agent-adapter-native/claude/agent-adapter-claude-v2-process.js';

const cwd = process.cwd();
const model = 'claude-sonnet-4-5';
const previousNativeId = 'b4373500-d357-4030-8209-ab59480c741a';
const profile = {
  id: 'fixture-api-gateway',
  client: 'anthropic',
  authType: 'api_key',
  protocol: 'anthropic',
  models: [model],
  baseUrl: 'http://127.0.0.1:40300/v1',
  apiKey: 'synthetic-claude-gateway-key',
  envVars: { ANTHROPIC_AUTH_TOKEN: 'synthetic-ignored-role-overrides' },
};
const role = {
  agentProvider: claudeV2CanaryRoleRef,
  clientId: 'anthropic',
  carrier: 'sdk',
  configurationSource: 'managed_account',
  accountBindingMode: 'override',
  accountRef: profile.id,
  mcpSupport: false,
};
const current = { role, profile, available: true };
const scope = {
  catId: 'fixture-claude',
  invocationId: 'round-1',
  durableSessionId: 'persisted-host-session',
  projectRoot: cwd,
  cwd,
  executionAccount: claudeExecutionAccountSnapshot(profile),
  model,
  unsupportedFeatures: false,
};
const open = ['--output-format', 'stream-json', '--verbose', '--input-format', 'stream-json'];
const closed = ['--tools', '', '--setting-sources=', '--strict-mcp-config', '--permission-mode', 'plan'];
const first = { hostSessionId: scope.invocationId, args: [...open, '--model', model, ...closed] };
const resume = {
  hostSessionId: scope.invocationId,
  args: [...open, '--effort', 'high', '--model', model, `--resume=${previousNativeId}`, ...closed],
};

test('the exact SDK 0.3.285 first turn and resume get only the saved custom API key gateway', () => {
  const firstLaunch = authorizeClaudeV2Process(scope, first, current);
  const continued = authorizeClaudeV2Process(
    { ...scope, effort: 'high', resumeNativeSessionId: previousNativeId },
    resume,
    current,
  );
  assert.deepEqual(firstLaunch.args, first.args);
  assert.deepEqual(continued.args, resume.args);
  assert.deepEqual(firstLaunch.gatewayEnv, {
    ANTHROPIC_BASE_URL: 'http://127.0.0.1:40300',
    ANTHROPIC_API_KEY: profile.apiKey,
    NO_PROXY: '127.0.0.1,localhost,::1',
  });
  assert.deepEqual(continued.gatewayEnv, firstLaunch.gatewayEnv);
});

test('the same official SDK role works with an implicit, historical or canonical binding', () => {
  const expected = authorizeClaudeV2Process(scope, first, current);
  for (const agentProvider of [undefined, claudeV2CanaryRoleRef, 'plugin:official.agent-claude-code/claude-sdk']) {
    assert.deepEqual(
      authorizeClaudeV2Process(scope, first, { ...current, role: { ...role, agentProvider } }),
      expected,
    );
  }
});

test('a Console API key can use the official endpoint and a role following that same account', () => {
  const following = { ...role, accountBindingMode: 'follow' };
  for (const baseUrl of [undefined, 'https://api.anthropic.com', 'https://api.anthropic.com/v1/']) {
    const selected = { ...profile, baseUrl };
    const withConsole = { ...scope, executionAccount: claudeExecutionAccountSnapshot(selected) };
    const result = authorizeClaudeV2Process(withConsole, first, { ...current, role: following, profile: selected });
    assert.deepEqual(result.gatewayEnv, {
      ANTHROPIC_BASE_URL: 'https://api.anthropic.com',
      ANTHROPIC_API_KEY: selected.apiKey,
    });
    assert.throws(
      () =>
        authorizeClaudeV2Process(withConsole, first, {
          ...current,
          profile: selected,
          role: { ...following, accountRef: 'new-default' },
        }),
      /saved role/,
    );
  }
});

test('an unavailable, differently saved, or stale account/role has no launch grant', () => {
  for (const mismatchedRole of [
    { ...role, agentProvider: null },
    { ...role, agentProvider: 'plugin:official.agent-claude-code/claude-code' },
    { ...role, clientId: 'acp' },
    { ...role, carrier: 'cli' },
    { ...role, configurationSource: 'native_tool' },
    { ...role, accountBindingMode: undefined },
    { ...role, accountRef: 'another-account' },
    { ...role, mcpSupport: true },
  ]) {
    assert.throws(() => authorizeClaudeV2Process(scope, first, { ...current, role: mismatchedRole }), /saved role/);
  }
  assert.throws(() => authorizeClaudeV2Process(scope, first, { ...current, available: false }), /saved role/);
  assert.throws(
    () => authorizeClaudeV2Process(scope, first, { ...current, profile: { ...profile, apiKey: 'rotated' } }),
    /API key/,
  );
  for (const mismatchedProfile of [
    null,
    { ...profile, authType: 'oauth' },
    { ...profile, syntheticNative: true },
    { ...profile, baseUrl: 'https://api.anthropic.com:8443/v1' },
    { ...profile, baseUrl: 'https://api.anthropic.com/alternate' },
    { ...profile, baseUrl: 'http://outside.example/v1' },
    { ...profile, baseUrl: 'https://gateway.example/?redirect=outside' },
  ]) {
    const candidate =
      mismatchedProfile?.authType === 'api_key'
        ? { ...scope, executionAccount: claudeExecutionAccountSnapshot(mismatchedProfile) }
        : scope;
    assert.throws(
      () => authorizeClaudeV2Process(candidate, first, { ...current, profile: mismatchedProfile }),
      /API key/,
    );
  }
});

test('only the current session and its frozen workspace/model/effort/tool-free argv get a process', () => {
  for (const change of [
    { unsupportedFeatures: true },
    { cwd: 'relative-path' },
    { projectRoot: '' },
    { durableSessionId: '' },
    { model: '--dangerously-skip-permissions' },
    { resumeNativeSessionId: 'unsupported-native-id' },
    { effort: 'unsupported-effort' },
  ]) {
    assert.throws(() => authorizeClaudeV2Process({ ...scope, ...change }, first, current), /execution scope/);
  }
  for (const request of [
    { ...first, hostSessionId: 'another-round' },
    resume,
    { ...first, args: [...first.args, '--mcp-config', 'unexpected'] },
    { ...first, args: first.args.map((arg) => (arg === '' ? 'Bash' : arg)) },
    { ...first, args: first.args.map((arg) => (arg === model ? 'different-model' : arg)) },
    { ...first, args: first.args.map((arg) => (arg === '--setting-sources=' ? '--setting-sources=user' : arg)) },
    { ...first, args: first.args.map((arg) => (arg === 'plan' ? 'bypassPermissions' : arg)) },
  ]) {
    assert.throws(() => authorizeClaudeV2Process(scope, request, current), /SDK argv/);
  }
  assert.throws(
    () =>
      authorizeClaudeV2Process(
        { ...scope, effort: 'high', resumeNativeSessionId: previousNativeId },
        {
          ...resume,
          args: resume.args.map((arg) =>
            arg.startsWith('--resume=') ? '--resume=ad2b745a-666b-4938-923a-a75314547278' : arg,
          ),
        },
        current,
      ),
    /SDK argv/,
  );
});

test('native Read requires the current role to explicitly permit automatic execution', () => {
  const readOnly = { ...scope, nativeRead: true };
  const request = {
    ...first,
    args: [
      ...open,
      '--model',
      model,
      '--tools',
      'Read',
      '--setting-sources=',
      '--strict-mcp-config',
      '--permission-mode',
      'default',
    ],
  };
  const approved = { ...current, role: { ...role, executionApproval: 'auto' } };
  assert.deepEqual(authorizeClaudeV2Process(readOnly, request, approved).args, request.args);
  assert.throws(() => authorizeClaudeV2Process(readOnly, request, current), /automatic approval/);
  assert.throws(
    () => authorizeClaudeV2Process(readOnly, request, { ...current, role: { ...role, executionApproval: 'ask_user' } }),
    /automatic approval/,
  );
  assert.throws(() => authorizeClaudeV2Process(readOnly, first, approved), /SDK argv/);
  assert.throws(() => authorizeClaudeV2Process(scope, request, approved), /SDK argv/);
});

test('the process callback requires authority from the current invocation', () => {
  assert.throws(() => createClaudeV2OpenProcess(scope), /Invocation process authority is unavailable/);
});

test('native Read excludes workspaces overlapping Host accounts or runtime data', async () => {
  const root = await mkdtemp(join(tmpdir(), 'clowder-claude-read-boundary-'));
  const oldConfig = process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT;
  const oldData = process.env.CAT_CAFE_DATA_DIR;
  const projectRoot = join(root, 'project');
  const accountStore = join(projectRoot, '.cat-cafe');
  const workspace = join(projectRoot, 'workspace');
  const dataDir = join(root, 'data');
  try {
    await Promise.all([
      mkdir(accountStore, { recursive: true }),
      mkdir(workspace, { recursive: true }),
      mkdir(dataDir),
    ]);
    process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = projectRoot;
    process.env.CAT_CAFE_DATA_DIR = dataDir;
    assert.equal(await isClaudeV2ReadWorkspaceSeparated({ projectRoot, cwd: workspace }), true);
    assert.equal(await isClaudeV2ReadWorkspaceSeparated({ projectRoot, cwd: projectRoot }), false);
    assert.equal(await isClaudeV2ReadWorkspaceSeparated({ projectRoot, cwd: accountStore }), false);
    assert.equal(await isClaudeV2ReadWorkspaceSeparated({ projectRoot, cwd: dataDir }), false);
    assert.equal(
      await isClaudeV2ReadWorkspaceSeparated({ projectRoot, cwd: workspace }, [join(workspace, 'transcripts')]),
      false,
    );
  } finally {
    if (oldConfig === undefined) delete process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT;
    else process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = oldConfig;
    if (oldData === undefined) delete process.env.CAT_CAFE_DATA_DIR;
    else process.env.CAT_CAFE_DATA_DIR = oldData;
    await rm(root, { recursive: true, force: true });
  }
});
