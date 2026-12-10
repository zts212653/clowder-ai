import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { type CatConfig, createCatId } from '@cat-cafe/shared';
import { captureExecutionEnvironment } from '../../../src/domains/cats/services/agents/invocation/execution-environment.js';

test('Claude recent sessions use the selected CLI member and managed account roots', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'f322-claude-member-roots-'));
  const ambient = join(root, 'ambient');
  const memberDir = join(root, 'member');
  const accountDir = join(root, 'account');
  const prior = process.env.CLAUDE_CONFIG_DIR;
  process.env.CLAUDE_CONFIG_DIR = ambient;
  t.after(async () => {
    if (prior === undefined) delete process.env.CLAUDE_CONFIG_DIR;
    else process.env.CLAUDE_CONFIG_DIR = prior;
    await rm(root, { recursive: true, force: true });
  });
  const config = {
    id: createCatId('claude-fixture'),
    name: 'Claude',
    displayName: 'Claude',
    avatar: '',
    color: { primary: '', secondary: '' },
    mentionPatterns: [],
    configurationSource: 'native_tool',
    carrier: 'cli',
    clientId: 'anthropic',
    defaultModel: 'claude-sonnet-4-6',
    roleDescription: '',
    personality: '',
    mcpSupport: false,
    env: { CLAUDE_CONFIG_DIR: memberDir },
  } satisfies CatConfig;
  const memberRoot = captureExecutionEnvironment(config, null).CLAUDE_CONFIG_DIR;
  const account = {
    id: 'claude-managed-fixture',
    client: 'anthropic' as const,
    authType: 'api_key' as const,
    apiKey: 'synthetic-f322-test-key',
  };
  const managed = { ...config, accountRef: account.id, configurationSource: 'managed_account' as const };
  const accountRoot = captureExecutionEnvironment(managed, {
    ...account,
    envVars: { CLAUDE_CONFIG_DIR: accountDir },
  }).CLAUDE_CONFIG_DIR;
  assert.equal(memberRoot, memberDir);
  assert.equal(accountRoot, accountDir);
  assert.equal(captureExecutionEnvironment({ ...managed, env: {} }, account).CLAUDE_CONFIG_DIR, undefined);
  assert.equal(process.env.CLAUDE_CONFIG_DIR, ambient);
});
