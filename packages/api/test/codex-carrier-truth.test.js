import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';

const { resolveCatCarrier } = await import('../dist/config/cat-config-loader.js');
const { resolveRuntimeMemberSessionRef } = await import(
  '../dist/domains/plugin/declared/agent-adapter-official-clients.js'
);

describe('resolveCatCarrier', () => {
  it('keeps legacy reads at one boundary and always returns the canonical vocabulary', () => {
    assert.equal(resolveCatCarrier({ carrier: 'app_server', transport: 'cli' }), 'app_server');
    assert.equal(resolveCatCarrier({ transport: 'acp' }), 'acp');
    assert.equal(resolveCatCarrier({ clientId: 'openai', cli: { carrier: 'app_server' } }), 'app_server');
    assert.equal(resolveCatCarrier({ clientId: 'openai' }, 'app_server'), 'app_server');
    assert.equal(resolveCatCarrier({ clientId: 'openai' }, 'exec_json'), 'cli');
    assert.equal(resolveCatCarrier({ clientId: 'openai', acp: { command: 'opencode' } }, 'app_server'), 'acp');
    assert.equal(resolveCatCarrier({ clientId: 'anthropic', cli: { carrier: 'app_server' } }), 'cli');
    assert.equal(resolveCatCarrier({}), 'cli');
  });
});

describe('production assembly carrier wiring', () => {
  it('selects the official Codex contribution matching the canonical carrier', () => {
    const cli = { clientId: 'openai', carrier: 'cli', cli: { carrier: 'app_server' } };
    const appServer = { clientId: 'openai', carrier: 'app_server', transport: 'cli' };
    assert.deepEqual(resolveRuntimeMemberSessionRef(cli), {
      pluginId: 'official.agent-codex',
      contributionId: 'codex',
    });
    assert.deepEqual(resolveRuntimeMemberSessionRef(appServer), {
      pluginId: 'official.agent-codex',
      contributionId: 'codex-app-server',
    });
    const oldAppServer = 'plugin:local.agent-codex-app-server-candidate/codex-app-server';
    assert.deepEqual(
      resolveRuntimeMemberSessionRef({ ...appServer, agentProvider: oldAppServer }),
      resolveRuntimeMemberSessionRef(appServer),
    );
    assert.deepEqual(resolveRuntimeMemberSessionRef({ ...cli, agentProvider: oldAppServer }), {
      pluginId: '!invalid',
      contributionId: '!invalid',
    });
  });

  it('index.ts checks the resolved binding before selecting a startup service', () => {
    const source = readFileSync(new URL('../src/index.ts', import.meta.url), 'utf8');
    const registrySync = source.match(/const syncAgentRegistry = [\s\S]*?(?=\n {2}await syncAgentRegistry\()/)?.[0];
    assert.ok(registrySync, 'production agent registry wiring must be present');
    assert.match(registrySync, /const sessionRef = resolveRuntimeMemberSessionRef\(\s*config,/);
    assert.match(
      registrySync,
      /const unavailable = windowsPluginAgentBindingFailure\(true, config, acpConfig, sessionRef\);\s*if \(unavailable\) \{\s*agentRegistry\.markUnavailable\(id, unavailable\);\s*return;\s*\}\s*const service = await selectSessionAgentService[\s\S]*?\(\s*sessionRef,/,
    );
    assert.doesNotMatch(registrySync, /CAT_CAFE_CODEX_CARRIER|config\.cli\??\.carrier/);
  });
});
