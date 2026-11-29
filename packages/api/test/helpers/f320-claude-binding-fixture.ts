import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach } from 'node:test';
import { catRegistry } from '@cat-cafe/shared';
import Fastify, { type FastifyInstance } from 'fastify';
import { toAllCatConfigs } from '../../src/config/cat-config-loader.js';
import { resolveCatRuntimeAccount } from '../../src/config/cat-runtime-account.js';
import { readRuntimeCatCatalog } from '../../src/config/runtime-cat-catalog.js';
import { accountsRoutes } from '../../src/routes/accounts.js';
import { catsRoutes } from '../../src/routes/cats.js';
import { readMemberRequestRevision } from './member-request-revision.js';

export function useClaudeBindingFixture() {
  let root: string;
  let saved: NodeJS.ProcessEnv;
  let registry: ReturnType<typeof catRegistry.getAllConfigs>;
  let app: FastifyInstance;
  const headers = { 'x-cat-cafe-user': 'fixture' };
  const path = () => join(root, '.cat-cafe/cat-catalog.json');
  const raw = () => JSON.parse(readFileSync(path(), 'utf8'));
  const members = () => raw().breeds[0].variants as Array<Record<string, unknown>>;
  const member = (id: string) => {
    const value = members().find((v) => v.catId === id);
    assert.ok(value);
    return value;
  };
  function seed(selected = 'claude') {
    const variant = (id: string, accountRef: string, model: string, mode = 'follow') => ({
      id,
      catId: id,
      clientId: 'anthropic',
      accountRef,
      accountBindingMode: mode,
      defaultModel: model,
      mcpSupport: true,
      cli: { command: 'claude', outputFormat: 'json' },
      env: { CLAUDE_CODE_DISABLE_AUTO_MEMORY: '1' },
    });
    const ids = ['official', 'compatible-override', 'gateway-model', 'gateway-bare', 'sleepy'];
    const catalog = {
      version: 2,
      selectedAccountRefs: { anthropic: selected },
      breeds: [
        {
          id: 'ragdoll',
          catId: 'official',
          name: 'ragdoll',
          displayName: 'ragdoll',
          avatar: '/avatars/opus.png',
          color: { primary: '#123456', secondary: '#abcdef' },
          mentionPatterns: ['@official'],
          roleDescription: 'fixture',
          defaultVariantId: 'official',
          variants: [
            variant('official', selected, 'claude-sonnet-4-6'),
            variant('compatible-override', 'official-alt', 'claude-opus-4-6', 'override'),
            variant('gateway-model', 'gateway', 'other-vendor/claude-fable-5-2', 'override'),
            variant('gateway-bare', 'gateway', 'claude-sonnet-4-6', 'override'),
            variant('sleepy', 'gateway', 'other-vendor/claude-opus-5-5'),
          ],
        },
      ],
      roster: Object.fromEntries(
        ids.map((id) => [
          id,
          {
            family: 'ragdoll',
            roles: ['assistant'],
            lead: false,
            available: id !== 'sleepy',
            evaluation: 'fixture',
          },
        ]),
      ),
      reviewPolicy: {
        requireDifferentFamily: false,
        preferActiveInThread: false,
        preferLead: false,
        excludeUnavailable: true,
      },
    };
    writeFileSync(path(), JSON.stringify(catalog));
    writeFileSync(join(root, 'cat-template.json'), JSON.stringify(catalog));
    writeFileSync(
      join(root, '.cat-cafe/accounts.json'),
      JSON.stringify({
        claude: { authType: 'oauth', clientId: 'anthropic' },
        'official-alt': { authType: 'oauth', clientId: 'anthropic', claude: { kind: 'long_lived_token' } },
        gateway: {
          authType: 'api_key',
          clientId: 'anthropic',
          baseUrl: 'https://gateway.example.test',
          models: ['other-vendor/claude-fable-5-2'],
        },
      }),
    );
    writeFileSync(
      join(root, '.cat-cafe/credentials.json'),
      JSON.stringify({
        'official-alt': { accessToken: 'sk-ant-oat01-fixture-B' },
        gateway: { apiKey: 'fixture-gateway-key' },
      }),
    );
    // Start with an initialized installation, rather than measuring unrelated
    // first-run owner/bootstrap normalization during a rejected member edit.
    readRuntimeCatCatalog(root);
  }
  beforeEach(async () => {
    saved = { ...process.env };
    registry = catRegistry.getAllConfigs();
    root = realpathSync(mkdtempSync(join(tmpdir(), 'f320-compatible-')));
    mkdirSync(join(root, '.cat-cafe'));
    Object.assign(process.env, {
      HOME: root,
      CAT_CAFE_CONFIG_ROOT: root,
      CAT_CAFE_RUNTIME_ROOT: root,
      CAT_CAFE_WORKSPACE_ROOT: root,
      CAT_CAFE_GLOBAL_CONFIG_ROOT: root,
      CAT_CAFE_DATA_DIR: join(root, 'data'),
      CAT_TEMPLATE_PATH: join(root, 'cat-template.json'),
      CAT_CAFE_PROJECT_ALLOWED_ROOTS: root,
      AUDIT_LOG_DIR: join(root, 'audit'),
      CLAUDE_CODE_OAUTH_TOKEN: 'sk-ant-oat01-fixture-A',
    });
    delete process.env.ANTHROPIC_API_KEY;
    delete process.env.ANTHROPIC_BASE_URL;
    seed();
    app = Fastify();
    await app.register(accountsRoutes);
    await app.register(catsRoutes);
  });
  afterEach(async () => {
    await app.close();
    catRegistry.reset();
    for (const [id, config] of Object.entries(registry)) catRegistry.register(id, config);
    process.env = saved;
    rmSync(root, { recursive: true, force: true });
  });
  const binding = (action: string, extra = {}, ref = 'official-alt') =>
    app.inject({
      method: 'POST',
      url: `/api/accounts/${ref}/claude/binding/${action}`,
      headers,
      payload: { scope: 'local', includeOverrides: true, ...extra },
    });
  const patch = async (id: string, payload: object) => {
    const url = `/api/cats/${id}`;
    const expectedRevision = await readMemberRequestRevision(app, url, headers);
    return app.inject({ method: 'PATCH', url, headers, payload: { ...payload, expectedRevision } });
  };

  function legacySource(id = 'gateway-bare', installer = true, nativeTool = false) {
    const catalog = raw();
    const legacy = catalog.breeds[0].variants.find((v: { catId: string }) => v.catId === id);
    delete legacy.accountRef;
    legacy.defaultModel = 'claude-sonnet-4-6';
    if (nativeTool) legacy.configurationSource = 'native_tool';
    writeFileSync(path(), JSON.stringify(catalog));
    if (installer) {
      const accountPath = join(root, '.cat-cafe/accounts.json');
      const credentialPath = join(root, '.cat-cafe/credentials.json');
      const accounts = JSON.parse(readFileSync(accountPath, 'utf8'));
      const credentials = JSON.parse(readFileSync(credentialPath, 'utf8'));
      accounts['installer-anthropic'] = accounts.gateway;
      credentials['installer-anthropic'] = credentials.gateway;
      writeFileSync(accountPath, JSON.stringify(accounts));
      writeFileSync(credentialPath, JSON.stringify(credentials));
    }
  }
  const runtimeSource = (id: string) =>
    resolveCatRuntimeAccount(root, id, 'anthropic', toAllCatConfigs(readRuntimeCatCatalog(root))[id]);

  return { root: () => root, path, raw, member, seed, binding, patch, legacySource, runtimeSource };
}
