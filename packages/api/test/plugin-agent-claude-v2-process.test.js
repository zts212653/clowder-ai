import assert from 'node:assert/strict';
import { test } from 'node:test';
import { claudeExecutionAccountSnapshot } from '../dist/config/claude-token-account.js';
import {
  authorizeClaudeV2Process,
  claudeV2CanaryRoleRef,
  createClaudeV2OpenProcess,
} from '../dist/domains/plugin/declared/agent-adapter-native/agent-adapter-claude-v2-process.js';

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

test('an unavailable, differently saved, or stale account/role has no launch grant', () => {
  for (const mismatchedRole of [
    { ...role, agentProvider: 'plugin:official.agent-claude-code/claude-code' },
    { ...role, clientId: 'acp' },
    { ...role, carrier: 'cli' },
    { ...role, configurationSource: 'native_tool' },
    { ...role, accountBindingMode: 'follow' },
    { ...role, accountRef: 'another-account' },
    { ...role, mcpSupport: true },
  ]) {
    assert.throws(() => authorizeClaudeV2Process(scope, first, { ...current, role: mismatchedRole }), /saved role/);
  }
  assert.throws(() => authorizeClaudeV2Process(scope, first, { ...current, available: false }), /saved role/);
  assert.throws(
    () => authorizeClaudeV2Process(scope, first, { ...current, profile: { ...profile, apiKey: 'rotated' } }),
    /gateway/,
  );
  for (const mismatchedProfile of [
    null,
    { ...profile, authType: 'oauth' },
    { ...profile, syntheticNative: true },
    { ...profile, baseUrl: 'https://api.anthropic.com/v1' },
    { ...profile, baseUrl: 'http://outside.example/v1' },
    { ...profile, baseUrl: 'https://gateway.example/?redirect=outside' },
  ]) {
    const candidate =
      mismatchedProfile?.authType === 'api_key'
        ? { ...scope, executionAccount: claudeExecutionAccountSnapshot(mismatchedProfile) }
        : scope;
    assert.throws(
      () => authorizeClaudeV2Process(candidate, first, { ...current, profile: mismatchedProfile }),
      /gateway/,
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

test('the process callback cannot be minted without the current invocation Windows Job', () => {
  assert.throws(() => createClaudeV2OpenProcess(scope), /Windows invocation Job/);
});
