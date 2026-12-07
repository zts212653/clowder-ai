import './helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, test } from 'node:test';
import { catRegistry } from '@cat-cafe/shared';
import { invokeSingleCat } from '../src/domains/cats/services/agents/invocation/invoke-single-cat.ts';
import { createCodexAppServerTransport } from '../src/domains/plugin/declared/agent-adapter-native/codex/agent-adapter-codex-app-server-transport.ts';
import { officialAgentArchiveFixture } from './helpers/official-agent-archive-fixture.js';

let directory;
let oldAudit;
before(async () => {
  directory = await mkdtemp(join(tmpdir(), 'f317-child-binding-'));
  oldAudit = process.env.AUDIT_LOG_DIR;
  process.env.AUDIT_LOG_DIR = directory;
});
after(async () => {
  if (oldAudit === undefined) delete process.env.AUDIT_LOG_DIR;
  else process.env.AUDIT_LOG_DIR = oldAudit;
  await rm(directory, { recursive: true, force: true });
});

for (const live of [true, false]) {
  test(
    live ? 'Live calls do not create a freshness consumer' : 'ordinary A2A does not create a freshness consumer',
    async () => {
      let bound;
      let capabilityOptions;
      const capability = {
        provider: 'openai_codex',
        carrier: 'codex_app_server',
        deliverySemantics: 'exact_active_turn',
      };
      const port = {
        finished: Promise.resolve(),
        acceptsFreshness: () => true,
        isActiveCarrier: (query) =>
          query.invocationId === 'child' && query.threadId === 'home' && query.catId === 'codex',
      };
      const service = {
        freshnessCarrierCapability: (options) => {
          capabilityOptions = options;
          return capability;
        },
        async *invoke(_prompt, options) {
          assert.equal(
            options.activeInvocationFreshness,
            undefined,
            'ordinary tools and idle turns have no notice controller',
          );
          yield { type: 'done', catId: 'codex', timestamp: Date.now() };
        },
      };
      for await (const _message of invokeSingleCat(
        {
          registry: {
            create: async () => ({ invocationId: 'child', callbackToken: 'child-token' }),
            verify: async () => ({ ok: false }),
          },
          sessionManager: {
            get: async () => undefined,
            getOrCreate: async () => ({}),
            store: async () => {},
            delete: async () => {},
            resolveWorkingDirectory: () => directory,
          },
          threadStore: null,
          apiUrl: 'http://127.0.0.1:3512',
          providerNativeFreshnessFactory: async (input) => {
            bound = input;
            return null;
          },
        },
        {
          catId: 'codex',
          service,
          prompt: 'read-only synthetic fixture',
          userId: 'owner',
          threadId: 'home',
          parentInvocationId: 'parent',
          isLastCat: true,
          ...(live ? { liveCompanion: port } : {}),
        },
      )) {
      }
      assert.equal(bound, undefined, 'neither ordinary A2A nor Live may install a freshness consumer');
      if (live) assert.equal(capabilityOptions.liveCompanion, port);
    },
  );
}

test('Live admission belongs to the official App Server role', (t) => {
  const { admission, declaration } = officialAgentArchiveFixture('official.agent-codex', 'codex-app-server');
  const role = {
    clientId: 'openai',
    configurationSource: 'native_tool',
    agentProvider: 'plugin:official.agent-codex/codex-app-server',
  };
  t.mock.method(catRegistry, 'tryGet', (id) => {
    if (id === 'fixture-live') return { config: { ...role, carrier: 'app_server' } };
    if (id === 'fixture-cli') return { config: { ...role, carrier: 'cli' } };
  });
  const granted = { ...declaration, capabilities: { ...declaration.capabilities, liveCompanion: true } };
  const transport = createCodexAppServerTransport()(admission, granted, () => assert.fail('no Worker effect'));
  assert.ok(transport);
  assert.equal(transport.windowsProviderHosts, true);
  assert.equal(transport.sessionLifetime, 'turn');
  assert.equal(transport.liveCompanionFor('fixture-live'), true);
  assert.equal(transport.liveCompanionFor('fixture-cli'), undefined);
});
