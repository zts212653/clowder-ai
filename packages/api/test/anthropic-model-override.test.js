/** #1086: the member selects the model, while the account selects credentials and the gateway. */

import './helpers/setup-cat-registry.js';
import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { before, describe, it } from 'node:test';
import { catRegistry } from '@cat-cafe/shared';

async function collect(iterable) {
  const msgs = [];
  for await (const msg of iterable) msgs.push(msg);
  return msgs;
}

let invokeSingleCat;

describe('anthropic protocol model override from cat defaultModel', () => {
  before(async () => {
    const tempDir = await mkdtemp(join(tmpdir(), 'anthro-model-audit-'));
    process.env.AUDIT_LOG_DIR = tempDir;
    const mod = await import('../dist/domains/cats/services/agents/invocation/invoke-single-cat.js');
    invokeSingleCat = mod.invokeSingleCat;
  });

  it('keeps the registered account proxy and token template without using account.models[0] as the model', async (t) => {
    const proxy = createServer((socket) => socket.end());
    proxy.listen(0, '127.0.0.1');
    await once(proxy, 'listening');
    t.after(() => new Promise((resolve) => proxy.close(resolve)));
    const port = proxy.address().port;
    const root = await mkdtemp(join(tmpdir(), 'anthro-model-override-'));
    const apiDir = join(root, 'packages', 'api');
    const catCafeDir = join(root, '.cat-cafe');
    const previousGlobalRoot = process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT;
    const previousHome = process.env.HOME;
    await mkdir(apiDir, { recursive: true });
    await mkdir(catCafeDir, { recursive: true });
    await writeFile(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - "packages/*"\n', 'utf-8');
    process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = root;
    process.env.HOME = root;
    const registrySnapshot = catRegistry.getAllConfigs();
    const originalConfig = catRegistry.tryGet('opus')?.config;
    assert.ok(originalConfig, 'opus config should exist in registry');
    const boundCatId = 'opus-clowder-1086-default-model';
    catRegistry.register(boundCatId, {
      ...originalConfig,
      id: boundCatId,
      mentionPatterns: [`@${boundCatId}`],
      accountRef: 'claude',
      defaultModel: 'claude-sonnet-5',
    });

    // Canonical stores: accounts.json + credentials.json (not legacy cat-catalog.json.accounts)
    await writeFile(join(catCafeDir, 'cat-catalog.json'), JSON.stringify({ version: 2, breeds: [] }, null, 2), 'utf-8');
    await writeFile(
      join(catCafeDir, 'accounts.json'),
      JSON.stringify(
        {
          claude: {
            authType: 'api_key',
            baseUrl: 'https://dd999-proxy.example/v1',
            displayName: 'dd999-proxy',
            models: ['claude-fable-5', 'claude-sonnet-5'],
            envVars: {
              // biome-ignore lint/suspicious/noTemplateCurlyInString: stored account input is expanded by resolveEnvMap.
              ANTHROPIC_AUTH_TOKEN: '${api_key}',
            },
          },
        },
        null,
        2,
      ),
      'utf-8',
    );
    await writeFile(
      join(catCafeDir, 'credentials.json'),
      JSON.stringify({ claude: { apiKey: 'sk-test-dd999' } }, null, 2),
      'utf-8',
    );

    const optionsSeen = [];
    const service = {
      async *invoke(_prompt, options) {
        optionsSeen.push(options ?? {});
        yield { type: 'done', catId: 'opus', timestamp: Date.now() };
      },
    };

    const deps = {
      registry: {
        create: () => ({ invocationId: 'inv-model-override', callbackToken: 'tok-model' }),
        verify: async () => ({ ok: false, reason: 'unknown_invocation' }),
      },
      sessionManager: {
        get: async () => undefined,
        getOrCreate: async () => ({}),
        store: async () => {},
        delete: async () => {},
        resolveWorkingDirectory: () => '/tmp/test',
      },
      threadStore: null,
      apiUrl: 'http://127.0.0.1:3004',
    };

    const previousCwd = process.cwd();
    const previousProxyEnabled = process.env.ANTHROPIC_PROXY_ENABLED;
    const previousProxyPort = process.env.ANTHROPIC_PROXY_PORT;
    try {
      process.env.ANTHROPIC_PROXY_ENABLED = '1';
      process.env.ANTHROPIC_PROXY_PORT = String(port);
      process.chdir(apiDir);
      const messages = await collect(
        invokeSingleCat(deps, {
          catId: boundCatId,
          service,
          prompt: 'test model override',
          userId: 'user-model-override',
          threadId: 'thread-model-override',
          isLastCat: true,
        }),
      );
      assert.ok(optionsSeen[0], JSON.stringify(messages));
      const proxyUpstreams = join(dirname(process.env.CAT_TEMPLATE_PATH), '.cat-cafe', 'proxy-upstreams.json');
      const upstreams = JSON.parse(await readFile(proxyUpstreams, 'utf8'));
      assert.equal(upstreams.claude, 'https://dd999-proxy.example/v1');
    } finally {
      process.chdir(previousCwd);
      if (previousProxyPort === undefined) delete process.env.ANTHROPIC_PROXY_PORT;
      else process.env.ANTHROPIC_PROXY_PORT = previousProxyPort;
      if (previousGlobalRoot === undefined) delete process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT;
      else process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = previousGlobalRoot;
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      if (previousProxyEnabled === undefined) delete process.env.ANTHROPIC_PROXY_ENABLED;
      else process.env.ANTHROPIC_PROXY_ENABLED = previousProxyEnabled;
      catRegistry.reset();
      for (const [id, config] of Object.entries(registrySnapshot)) {
        catRegistry.register(id, config);
      }
      await rm(root, { recursive: true, force: true });
    }

    const callbackEnv = optionsSeen[0]?.callbackEnv ?? {};
    assert.equal(callbackEnv.CAT_CAFE_ANTHROPIC_PROFILE_MODE, 'api_key');
    assert.equal(callbackEnv.CAT_CAFE_ANTHROPIC_API_KEY, 'sk-test-dd999');
    assert.equal(optionsSeen[0]?.accountEnv?.ANTHROPIC_AUTH_TOKEN, 'sk-test-dd999');
    assert.equal(optionsSeen[0]?.accountEnv?.ANTHROPIC_BASE_URL, `http://127.0.0.1:${port}/claude`);
    assert.equal(
      callbackEnv.CAT_CAFE_ANTHROPIC_MODEL_OVERRIDE,
      'claude-sonnet-5',
      'anthropic api_key accounts must not treat account.models[0] as the default model',
    );
  });

  for (const { destinationName, accountEnvVars, expectedBaseUrl } of [
    { destinationName: 'official', accountEnvVars: undefined, expectedBaseUrl: undefined },
    {
      destinationName: 'account template',
      accountEnvVars: {
        // biome-ignore lint/suspicious/noTemplateCurlyInString: stored account input is expanded by resolveEnvMap.
        ANTHROPIC_BASE_URL: 'https://template-gateway.invalid/${base_url}',
      },
      expectedBaseUrl: 'https://template-gateway.invalid/',
    },
  ])
    it(`uses the cat model for a key-only Anthropic account (${destinationName} destination)`, async () => {
      const root = await mkdtemp(join(tmpdir(), 'anthro-no-model-'));
      const apiDir = join(root, 'packages', 'api');
      const catCafeDir = join(root, '.cat-cafe');
      const previousGlobalRoot = process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT;
      const previousHome2 = process.env.HOME;
      await mkdir(apiDir, { recursive: true });
      await mkdir(catCafeDir, { recursive: true });
      await writeFile(join(root, 'pnpm-workspace.yaml'), 'packages:\n  - "packages/*"\n', 'utf-8');
      process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = root;
      process.env.HOME = root;

      // Canonical stores: accounts.json + credentials.json (no models array)
      await writeFile(
        join(catCafeDir, 'cat-catalog.json'),
        JSON.stringify({ version: 2, breeds: [] }, null, 2),
        'utf-8',
      );
      await writeFile(
        join(catCafeDir, 'accounts.json'),
        JSON.stringify(
          {
            claude: {
              authType: 'api_key',
              clientId: 'anthropic',
              displayName: 'direct-anthropic',
              envVars: accountEnvVars,
            },
          },
          null,
          2,
        ),
        'utf-8',
      );
      await writeFile(
        join(catCafeDir, 'credentials.json'),
        JSON.stringify({ claude: { apiKey: 'sk-ant-direct' } }, null, 2),
        'utf-8',
      );

      const optionsSeen = [];
      const service = {
        async *invoke(_prompt, options) {
          optionsSeen.push(options ?? {});
          yield { type: 'done', catId: 'opus', timestamp: Date.now() };
        },
      };

      const deps = {
        registry: {
          create: () => ({ invocationId: 'inv-no-model', callbackToken: 'tok-no-model' }),
          verify: async () => ({ ok: false, reason: 'unknown_invocation' }),
        },
        sessionManager: {
          get: async () => undefined,
          getOrCreate: async () => ({}),
          store: async () => {},
          delete: async () => {},
          resolveWorkingDirectory: () => '/tmp/test',
        },
        threadStore: null,
        apiUrl: 'http://127.0.0.1:3004',
      };

      const previousCwd = process.cwd();
      const previousProxyEnabled = process.env.ANTHROPIC_PROXY_ENABLED;
      const previousBaseUrl = process.env.ANTHROPIC_BASE_URL;
      const previousAuthToken = process.env.ANTHROPIC_AUTH_TOKEN;
      try {
        process.env.ANTHROPIC_PROXY_ENABLED = '0';
        process.env.ANTHROPIC_BASE_URL = 'https://ambient-gateway.invalid';
        process.env.ANTHROPIC_AUTH_TOKEN = 'fixture-bearer';
        process.chdir(apiDir);
        await collect(
          invokeSingleCat(deps, {
            catId: 'opus',
            service,
            prompt: 'test no model override',
            userId: 'user-no-model',
            threadId: 'thread-no-model',
            isLastCat: true,
          }),
        );
      } finally {
        process.chdir(previousCwd);
        if (previousGlobalRoot === undefined) delete process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT;
        else process.env.CAT_CAFE_GLOBAL_CONFIG_ROOT = previousGlobalRoot;
        if (previousHome2 === undefined) delete process.env.HOME;
        else process.env.HOME = previousHome2;
        if (previousProxyEnabled === undefined) delete process.env.ANTHROPIC_PROXY_ENABLED;
        else process.env.ANTHROPIC_PROXY_ENABLED = previousProxyEnabled;
        if (previousBaseUrl === undefined) delete process.env.ANTHROPIC_BASE_URL;
        else process.env.ANTHROPIC_BASE_URL = previousBaseUrl;
        if (previousAuthToken === undefined) delete process.env.ANTHROPIC_AUTH_TOKEN;
        else process.env.ANTHROPIC_AUTH_TOKEN = previousAuthToken;
        await rm(root, { recursive: true, force: true });
      }

      const [options] = optionsSeen;
      assert.equal(options?.accountEnv?.ANTHROPIC_BASE_URL, expectedBaseUrl);
      assert.equal(options?.accountEnv?.ANTHROPIC_AUTH_TOKEN, undefined);
      const callbackEnv = options?.callbackEnv ?? {};
      assert.equal(callbackEnv.CAT_CAFE_ANTHROPIC_API_KEY, 'sk-ant-direct');
      assert.equal(callbackEnv.CAT_CAFE_ANTHROPIC_PROFILE_MODE, 'api_key');
      assert.equal(
        callbackEnv.CAT_CAFE_ANTHROPIC_MODEL_OVERRIDE,
        'claude-opus-4-6',
        'the member model must not depend on account.models being populated',
      );
    });
});
