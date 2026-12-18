// @ts-check

import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, it } from 'node:test';
import { assistantText, startAdapter } from './helpers/zcode-acp-test-harness.mjs';

const providers = await import(
  '../../dist/domains/cats/services/agents/providers/acp/zcode/zcode-acp-provider-paths.js'
);
const {
  diagnoseZcodeSpawnReady,
  hasZcodeProviderCredential,
  readZcodeEnvProviderId,
  resolveZcodeModelId,
  zcodeAccountCredentialsPath,
} = await import('../../dist/domains/cats/services/agents/providers/acp/zcode/zcode-acp-protocol.js');

function writeOAuthCredentials(home) {
  const dir = join(home, '.zcode', 'v2');
  mkdirSync(dir, { recursive: true });
  const path = join(dir, 'credentials.json');
  writeFileSync(path, JSON.stringify({ 'oauth:bigmodel:access_token': 'test-token' }));
  return path;
}

describe('ZCode account provider switch (ZCODE_PROVIDER_ID)', () => {
  it('defaults to the anthropic API-key provider and accepts account providers', () => {
    assert.equal(readZcodeEnvProviderId(undefined), 'anthropic');
    assert.equal(readZcodeEnvProviderId(''), 'anthropic');
    assert.equal(readZcodeEnvProviderId(' anthropic '), 'anthropic');
    assert.equal(readZcodeEnvProviderId('account:bigmodel-start-plan'), 'account:bigmodel-start-plan');
    assert.equal(readZcodeEnvProviderId('account:zai-start-plan'), 'account:zai-start-plan');
    assert.equal(
      readZcodeEnvProviderId('account:bigmodel-individual-coding-plan'),
      'account:bigmodel-individual-coding-plan',
    );
    assert.equal(readZcodeEnvProviderId('builtin:bigmodel-start-plan'), undefined);
    assert.equal(readZcodeEnvProviderId('account:evil-provider'), undefined);
  });

  it('normalizes catalog tokens to official GLM ids for account providers only', () => {
    assert.equal(resolveZcodeModelId('anthropic', 'glm-5.3'), 'glm-5.3');
    assert.equal(resolveZcodeModelId('account:bigmodel-start-plan', 'glm-5.3'), 'GLM-5.3');
    assert.equal(resolveZcodeModelId('account:bigmodel-start-plan', 'glm-5.3-flash'), 'GLM-5.3-Flash');
    assert.equal(resolveZcodeModelId('account:bigmodel-start-plan', 'custom-model'), 'custom-model');
    assert.equal(resolveZcodeModelId('account:bigmodel-start-plan', 'zai/glm-5.3'), undefined);
  });

  it('writes an account provider rule without API-key access when ZCODE_PROVIDER_ID is an account provider', () => {
    const home = mkdtempSync(join(tmpdir(), 'zcode-account-provider-'));
    try {
      const generated = providers.createZcodeProviderConfig(home, {
        ZCODE_MODEL: 'glm-5.3',
        ZCODE_PROVIDER_ID: 'account:bigmodel-start-plan',
      });
      const config = JSON.parse(readFileSync(generated.path, 'utf8')).config;
      assert.deepEqual(config.providerConfigRules.providerRules, [
        {
          providerId: 'account:bigmodel-start-plan',
          config: { personalModelIds: ['GLM-5.3'], modelOrder: ['GLM-5.3'] },
        },
      ]);
      assert.deepEqual(config.defaultModelSelection, {
        providerId: 'account:bigmodel-start-plan',
        modelId: 'GLM-5.3',
      });
      assert.equal(config.modelConfigRules.providerModelRules.length, 0);
      generated.dispose();
      assert.throws(
        () =>
          providers.createZcodeProviderConfig(home, {
            ZCODE_MODEL: 'glm-5.3',
            ZCODE_PROVIDER_ID: 'builtin:bigmodel-start-plan',
          }),
        /ZCODE_PROVIDER_ID/,
      );
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('requires OAuth credentials in the isolated home for account providers', () => {
    const home = mkdtempSync(join(tmpdir(), 'zcode-account-creds-'));
    try {
      const env = {
        ZCODE_MODEL: 'glm-5.3',
        ZCODE_PROVIDER_ID: 'account:bigmodel-start-plan',
        CAT_CAFE_ZCODE_HOME: home,
      };
      const missing = diagnoseZcodeSpawnReady(env);
      assert.equal(missing.ok, false);
      if (!missing.ok) assert.match(missing.error.message, /credentials\.json/);
      assert.equal(hasZcodeProviderCredential(env), false);

      const credentialsPath = writeOAuthCredentials(home);
      assert.equal(zcodeAccountCredentialsPath(env), credentialsPath);
      assert.equal(hasZcodeProviderCredential(env), true);
      const ready = diagnoseZcodeSpawnReady(env);
      assert.equal(ready.ok, true);
      if (ready.ok) assert.equal(ready.envModel, 'GLM-5.3');

      const invalid = diagnoseZcodeSpawnReady({ ...env, ZCODE_PROVIDER_ID: 'account:evil-provider' });
      assert.equal(invalid.ok, false);
      if (!invalid.ok) assert.match(invalid.error.message, /ZCODE_PROVIDER_ID/);
    } finally {
      rmSync(home, { recursive: true, force: true });
    }
  });

  it('selects the account provider model during -32031 recovery', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'zcode-account-adapter-'));
    writeOAuthCredentials(join(dir, 'isolated-home'));
    const acp = startAdapter(dir, {
      ZCODE_MODEL: 'GLM-5.3',
      ZCODE_PROVIDER_ID: 'account:bigmodel-start-plan',
    });
    try {
      const init = await acp.request('initialize', { protocolVersion: 1 });
      assert.equal(init.result.agentCapabilities.loadSession, true);
      const created = await acp.request('session/new', { cwd: dir, mcpServers: [] });
      const sessionId = created.result.sessionId;
      const prompted = await acp.request('session/prompt', {
        sessionId,
        prompt: [{ type: 'text', text: 'FAIL_MODEL_UNAVAILABLE then PONG' }],
      });
      assert.equal(prompted.error, undefined, JSON.stringify(prompted.error));
      assert.equal(prompted.result.stopReason, 'end_turn');
      assert.match(assistantText(acp.updates, sessionId), /PONG/);
      const setModel = acp.rpcLog().find((row) => row.method === 'session/setModel');
      assert.ok(setModel, 'adapter must attempt session/setModel recovery');
      assert.equal(setModel.model?.providerId, 'account:bigmodel-start-plan');
      assert.equal(setModel.model?.modelId, 'GLM-5.3');
      assert.equal(setModel.model?.options?.reasoningLevel, 'max');
    } finally {
      acp.child.kill('SIGTERM');
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
